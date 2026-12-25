'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { applyMigrations } = require('../postgres-migrations');
const { createIdentityTransactions } = require('../identity-transaction');
const { createPostgresAccounts } = require('../identity-accounts');
const { createAccountEntryRoutes } = require('../account-entry-routes');
const { createSessionAuthority } = require('../session-authority');
const { createSessionSecurityRuntime } = require('../session-security');
const { createAuthAbuseControls } = require('../auth-abuse-controls');
const { createDurableAuthAbuseControls } = require('../auth-durable-abuse-controls');
const { decryptSecretFromStorage } = require('../secret-envelope');
const { verifyPasswordCredential } = require('../password-kdf');
const { emailKey, lockIdentityKeys } = require('../identity-keys');
const { sha256String } = require('../auth-helpers');

const original = 'original-password';
const other = 'different-password';
const keyring = { key: randomBytes(32), keyVersion: 1 };
const derivePassword = async (password, salt) => sha256String(password + ':' + salt).repeat(2);
const signupCookie = data => data.cookies.find(cookie => cookie.startsWith('__Host-beatgaler_signup='))?.split(';')[0];
const code = expected => error => error?.code === expected;

async function fixture(t, { derive = derivePassword, signupDerive = derivePassword, commandOptions } = {}) {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 3, connectionTimeoutMillis: 3000 });
  t.after(() => pool.end());
  await applyMigrations(pool);
  const transactions = createIdentityTransactions({ pool });
  const port = createPostgresAccounts({ pool, transactions, keyring, signupPepper: 'test-only-signup-pepper',
    derivePassword: signupDerive, commandOptions });
  const sessions = createSessionAuthority(port.sessions, { accounts: port.accounts });
  const security = createSessionSecurityRuntime({ sessions });
  const admissions = [];
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(security.cors);
  app.use(createAccountEntryRoutes({ sessions, security, registrationOpen: () => true, deliveryConfigured: true,
    durable: createDurableAuthAbuseControls({ pool, env: { BEATGALER_AUTH_SEND_TARGET_MAX: '3' } }),
    memory: createAuthAbuseControls({ env: {}, sleep: async () => {} }),
    ensureVault: async input => {
      admissions.push(input);
      return input.admission.kind === 'account' ? { telegram_chat_id: -1000000387 } : null;
    },
    async provePassword(candidate, password) {
      const ok = await verifyPasswordCredential(password, { passwordHash: candidate.hash, passwordSalt: candidate.salt,
        passwordHashAlgorithm: candidate.algorithm }, derivePassword);
      if (!ok) throw Object.assign(new Error('wrong credential'), { code: 'IDENTITY_CREDENTIALS_INVALID' });
      return { kind: 'password', userId: candidate.userId, generation: candidate.generation };
    },
    derivePassword: derive,
    resolveUserPlan: async () => 'test',
  }));
  app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Test route failure.' }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  let ip = 1;
  async function post(path, body, cookie = undefined, extraHeaders = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-beatgaler-client': 'web',
        'x-forwarded-for': '192.0.2.' + ip++, ...(cookie ? { cookie } : {}), ...extraHeaders },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json(), cookies: response.headers.getSetCookie() };
  }
  const rows = async (sql, values) => (await pool.query(sql, values)).rows;
  const signup = async id => (await rows('SELECT * FROM pending_signups WHERE id = $1', [id]))[0];
  const outbox = id => rows('SELECT * FROM auth_delivery_outbox WHERE signup_id = $1 ORDER BY created_at,id', [id]);
  function openMail(row) {
    return JSON.parse(decryptSecretFromStorage({
      ciphertext: Buffer.from(row.secret_ciphertext, 'base64'), nonce: Buffer.from(row.secret_nonce, 'base64'),
      keyVersion: row.secret_key_version,
    }, { resolveKey: () => keyring.key, aad: 'auth-delivery:' + row.id }));
  }
  async function seedUser(label, secret = null) {
    const userId = 'usr_' + randomUUID();
    const email = label + '-' + randomUUID() + '@example.test';
    const salt = secret == null ? null : randomBytes(16).toString('hex');
    await pool.query(`INSERT INTO users(id, username, username_source, email, password_hash, password_salt, password_hash_algorithm)
      VALUES($1,$2,'beatgaler',$3,$4,$5,$6)`, [userId, label + '#0731',
      email, salt == null ? null : await derivePassword(secret, salt), salt, salt == null ? null : 'scrypt-v1']);
    await pool.query('INSERT INTO user_email_verifications(user_id,email_hash,verified_at) VALUES($1,$2,now())',
      [userId, sha256String(email)]);
    return { userId, email };
  }
  return { pool, rows, signup, outbox, openMail, post, accounts: port.accounts, sessions, admissions, seedUser };
}

test('corte N5: misma clave recupera, otra clave preserva filas con y sin cuota, y el límite de códigos sobrevive a cada reto', async t => {
  const f = await fixture(t);
  const email = 'cut-' + randomUUID() + '@example.test';
  const body = { email, username_base: 'cut_member', password: original };
  const register = (patch = {}) => f.post('/auth/register', { ...body, ...patch });
  const first = await register();
  assert.equal(first.status, 202);
  const id = first.body.signup_id;
  assert.ok(id && signupCookie(first));
  const before = await f.signup(id);
  const mail = await f.outbox(id);
  assert.equal(mail.length, 1);

  async function assertOpaque(result) {
    assert.equal(result.status, 202);
    assert.deepEqual(result.body, { ok: true, signup_pending: true, status: 'CHECK_EMAIL',
      message: 'If this address can be used, verification instructions will be sent.' });
    assert.deepEqual(result.cookies, []);
    assert.deepEqual(await f.outbox(id), mail);
  }
  const firstRecovery = await register();
  assert.equal(firstRecovery.status, 202);
  assert.equal(firstRecovery.body.signup_id, id);
  assert.notEqual(signupCookie(firstRecovery), signupCookie(first));
  const firstRestoredRow = await f.signup(id);
  const challengeState = ({ continuation_hash, updated_at, ...fields }) => fields;
  assert.deepEqual(challengeState(firstRestoredRow), challengeState(before));
  assert.deepEqual(await f.outbox(id), mail);
  await assertOpaque(await register({ password: other }));
  assert.deepEqual(await f.signup(id), firstRestoredRow);
  await assertOpaque(await register({ password: other }));
  assert.deepEqual(await f.signup(id), firstRestoredRow);

  const recovered = await register();
  assert.equal(recovered.status, 202);
  assert.equal(recovered.body.signup_id, id);
  const cookie = signupCookie(recovered);
  assert.ok(cookie && cookie !== signupCookie(firstRecovery));
  const after = await f.signup(id);
  assert.notEqual(after.continuation_hash, before.continuation_hash);
  assert.deepEqual(challengeState(after), challengeState(before));
  assert.deepEqual(await f.outbox(id), mail);
  assert.equal((await f.post('/auth/signup/status', {}, signupCookie(first))).status, 400);
  assert.equal((await f.post('/auth/signup/status', {}, signupCookie(firstRecovery))).status, 400);

  let latest = mail[0];
  for (let round = 0; round < 5; round += 1) {
    const valid = f.openMail(latest).manual_code;
    const wrong = valid === '000000' ? '111111' : '000000';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await f.post('/auth/signup/verify', { code: wrong }, cookie);
      assert.equal(response.status, attempt === 4 ? 429 : 400);
    }
    const resent = await f.post('/auth/signup/resend', {}, cookie);
    assert.equal(resent.status, 202);
    latest = (await f.outbox(id)).at(-1);
  }
  const correct = f.openMail(latest).manual_code;
  const locked = await f.post('/auth/signup/verify', { code: correct }, cookie);
  assert.equal(locked.status, 429);
  assert.equal(locked.body.code, 'SIGNUP_CHALLENGE_LOCKED');
  const usage = await f.rows("SELECT request_count FROM auth_rate_limit_buckets WHERE scope = 'signup-code-failures:email' AND key_hash = $1",
    [sha256String(email)]);
  assert.deepEqual(usage, [{ request_count: 25 }]);
  await f.pool.query("UPDATE auth_rate_limit_buckets SET window_started_at = clock_timestamp() - interval '61 minutes' WHERE scope = 'signup-code-failures:email' AND key_hash = $1",
    [sha256String(email)]);
  const verified = await f.post('/auth/signup/verify', { code: correct }, cookie);
  assert.equal(verified.status, 202);
  assert.equal(verified.body.status, 'PROVISIONING');
  assert.deepEqual(f.admissions[0].admission.kind, 'signup');
  assert.equal(f.admissions[0].admission.signupId, id);
  const proven = await f.signup(id);
  const provenMail = await f.outbox(id);
  const late = await register({ password: other });
  assert.equal(late.status, 202);
  assert.equal(late.body.signup_id, undefined);
  assert.deepEqual(late.cookies, []);
  assert.deepEqual(await f.signup(id), proven);
  assert.deepEqual(await f.outbox(id), provenMail);
});

test('FASE2 #10: la KDF de alta no consume el presupuesto de escritura del comando', async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const f = await fixture(t, { commandOptions: { timeoutMs: 500 }, signupDerive: async (secret, salt) => {
    entered.resolve();
    await resume.promise;
    return derivePassword(secret, salt);
  } });
  const email = 'slow-kdf-' + randomUUID() + '@example.test';
  const request = f.post('/auth/register', { email, username_base: 'slow_member', password: original });
  await Promise.race([entered.promise, request.then(() => assert.fail('el alta no alcanzó la KDF'))]);
  try {
    await delay(650);
    assert.deepEqual(await f.rows('SELECT id FROM pending_signups WHERE email_normalized=$1', [email]), []);
  } finally { resume.resolve(); }
  const result = await request;
  assert.equal(result.status, 202);
  assert.ok(result.body.signup_id);
  assert.equal((await f.outbox(result.body.signup_id)).length, 1);
});

test('dos procesos leen la revocación desde PostgreSQL sin reiniciar', async t => {
  const f = await fixture(t);
  const member = await f.seedUser('cross_process', original);
  const candidate = await f.accounts.loginCandidate(member.email);
  const presented = await f.sessions.issue({ userId: member.userId,
    proof: { kind: 'password', userId: member.userId, generation: candidate.generation } });
  const worker = fork(require.resolve('./account-entry-postgres.worker.cjs'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => worker.kill());
  const ready = once(worker, 'message', { signal: AbortSignal.timeout(5000) });
  worker.send({ url: runnerDatabase().url, key: keyring.key.toString('base64') });
  const [{ port }] = await ready;
  assert.ok(port);
  const readRemote = token => fetch('http://127.0.0.1:' + port + '/auth/account', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: '{}', signal: AbortSignal.timeout(3000),
  });
  const live = await readRemote(presented);
  assert.equal(live.status, 200);
  assert.equal((await live.json()).user.id, member.userId);
  const ended = await f.post('/auth/logout', {}, undefined, { authorization: 'Bearer ' + presented });
  assert.equal(ended.status, 200);
  const rejected = await readRemote(presented);
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).code, 'SESSION_INVALID');
});

test('claim y finish exigen prueba de buzón además del ID, la continuación y el estado', async t => {
  const f = await fixture(t);
  const email = 'proof-' + randomUUID() + '@example.test';
  const registration = await f.accounts.register({ email, usernameBase: 'proof_member', password: original, mailAllowed: true });
  const input = { signupId: registration.signup_id, continuation: registration.continuation };
  for (const status of ['VERIFIED', 'RETRYABLE']) {
    await f.pool.query('UPDATE pending_signups SET status=$2 WHERE id=$1', [input.signupId, status]);
    await assert.rejects(f.accounts.claimSignup(input), code('SIGNUP_NOT_VERIFIED'));
    const row = await f.signup(input.signupId);
    assert.equal(row.status, status);
    assert.equal(row.verified_at, null);
    assert.equal(row.activation_id, null);
  }
  assert.equal((await f.rows('SELECT id FROM users WHERE provisional_id=$1', ['signup:' + input.signupId])).length, 0);
  await assert.rejects(f.accounts.finishSignup({ signupId: input.signupId, activationId: randomUUID(),
    sessionHash: '2'.repeat(64), sessionExpiresAt: Date.now() + 60000 }), code('SIGNUP_CONCESSION_LOST'));
});

test('X137: el registro espera la clave natural de email que está usando otro escritor', async t => {
  const f = await fixture(t);
  const account = await f.seedUser('winner', original);
  const email = 'contended-' + randomUUID() + '@example.test';
  const holder = await f.pool.connect();
  let registration;
  try {
    await holder.query('BEGIN');
    await lockIdentityKeys(holder, [emailKey(email)]);
    await holder.query('UPDATE users SET email=$2 WHERE id=$1', [account.userId, email.toUpperCase()]);
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
    registration = f.accounts.register({ email, usernameBase: 'awaiting_member', password: original, mailAllowed: true });
    const cutoff = Date.now() + 900;
    for (;;) {
      const [{ waiting }] = await f.rows('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting', [pid]);
      if (waiting) break;
      assert.ok(Date.now() < cutoff, 'el registro no esperó la clave de email');
      await delay(10);
    }
    await holder.query('COMMIT');
    assert.equal((await registration).created, false);
    assert.deepEqual(await f.rows('SELECT id FROM pending_signups WHERE email_normalized=$1', [email]), []);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
    await registration?.catch(() => {});
  }
});

test('H9: la reapertura conserva el ID y bloquea el trabajo y la continuación de la concesión anterior', async t => {
  const f = await fixture(t);
  const body = { email: 'reopen-' + randomUUID() + '@example.test', username_base: 'reopen_member', password: original };
  const first = await f.post('/auth/register', body);
  const id = first.body.signup_id;
  const oldCookie = signupCookie(first);
  const oldContinuation = decodeURIComponent(oldCookie.split('=')[1]).split('.')[1];
  const previousCode = f.openMail((await f.outbox(id))[0]).manual_code;
  assert.equal((await f.post('/auth/signup/verify', { code: previousCode }, oldCookie)).status, 202);
  const old = f.admissions[0].admission;
  await f.pool.query("UPDATE pending_signups SET expires_at = clock_timestamp() - interval '1 minute', activation_until = clock_timestamp() - interval '2 minutes' WHERE id = $1", [id]);

  const reopened = await f.post('/auth/register', { ...body, password: other });
  assert.equal(reopened.status, 202);
  assert.equal(reopened.body.signup_id, id);
  const fresh = await f.signup(id);
  assert.equal(fresh.verified_at, null);
  assert.equal(fresh.activation_id, null);
  assert.equal(fresh.challenge_failures, 0);
  assert.equal((await f.post('/auth/signup/verify', { code: previousCode }, oldCookie)).status, 400);
  await assert.rejects(f.accounts.claimSignup({ signupId: id, continuation: oldContinuation }), code('SIGNUP_CONTINUATION_INVALID'));
  await assert.rejects(f.accounts.finishSignup({ signupId: id, activationId: old.activationId,
    sessionHash: '1'.repeat(64), sessionExpiresAt: Date.now() + 60000 }), code('SIGNUP_CONCESSION_LOST'));
  assert.deepEqual(await f.signup(id), fresh);
});

test('H8: terminar el alta y confirmar el cambio de email disputan la misma dirección', async t => {
  const f = await fixture(t);
  const holder = await f.seedUser('holder', original);
  const candidate = await f.accounts.loginCandidate(holder.email);
  const proof = { kind: 'password', userId: holder.userId, generation: candidate.generation };
  const sessionToken = await f.sessions.issue({ userId: holder.userId, proof });
  const actor = { userId: holder.userId, sessionHash: sha256String(sessionToken) };
  // Emitir la sesión sella al usuario; el permiso se pide con la generación vigente (como la suite común del puerto).
  const { generation } = await f.accounts.loginCandidate(holder.email);
  const permit = await f.accounts.issueReauth({ actor, proof: { ...proof, generation, sessionHash: actor.sessionHash,
    factorId: null, recoveryHash: null } }); // sin segundo factor ni código de recuperación (forma del puerto)
  const target = 'race-' + randomUUID() + '@example.test';
  await f.accounts.startEmailChange({ actor: { ...actor, permitHash: sha256String(permit.reauth_token) }, newEmail: target });
  const emailChange = (await f.rows("SELECT * FROM auth_delivery_outbox WHERE user_id=$1 AND kind='email_change_confirmation'",
    [holder.userId]))[0];
  const registered = await f.post('/auth/register', { email: target, username_base: 'race_member', password: original });
  assert.equal(registered.status, 202);
  const id = registered.body.signup_id;
  const challenge = f.openMail((await f.outbox(id))[0]);
  assert.equal((await f.post('/auth/signup/verify', { code: challenge.manual_code }, signupCookie(registered))).status, 202);
  const { userId, admission } = f.admissions.at(-1);
  await f.pool.query('INSERT INTO vaults(id,user_id,telegram_chat_id,title) VALUES($1,$2,$3,$4)',
    ['vlt_' + randomUUID(), userId, '-1000000337', 'Signup fixture']);
  const signupSession = sha256String(randomUUID());
  const [signup, change] = await Promise.allSettled([
    f.accounts.finishSignup({ signupId: id, activationId: admission.activationId, sessionHash: signupSession,
      sessionExpiresAt: Date.now() + 60000 }),
    f.accounts.confirmEmailChange({ actor, token: f.openMail(emailChange).token }),
  ]);
  assert.equal([signup, change].filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await f.rows('SELECT id FROM users WHERE lower(email)=$1', [target])).length, 1);
  if (signup.status === 'fulfilled') {
    assert.equal(change.reason.code, 'EMAIL_CHANGE_CONFLICT');
    assert.equal((await f.sessions.resolve(signupSession)).user_id, userId);
  } else {
    assert.equal((await f.signup(id)).status, 'CANCELLED');
    assert.equal(await f.sessions.resolve(signupSession), null);
    assert.equal((await f.rows('SELECT provisional_id FROM users WHERE id=$1', [userId]))[0].provisional_id, 'signup:' + id);
  }
});

test('H1/H2/H6/H7: el reset fija la primera clave y reemplaza las anteriores sin aceptar un cambio detenido', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const resetEntered = Promise.withResolvers();
  const resetRelease = Promise.withResolvers();
  const f = await fixture(t, { derive: async (password, salt) => {
    if (password === 'paused-change') { entered.resolve(); await release.promise; }
    if (password === 'first-reset') { resetEntered.resolve(); await resetRelease.promise; }
    return derivePassword(password, salt);
  } });
  const member = await f.seedUser('member');
  await f.pool.query(`INSERT INTO provider_identities(id,user_id,provider,provider_subject,profile)
    VALUES($1,$2,'google',$3,'{}'::jsonb)`, ['prv_' + randomUUID(), member.userId, 'google-' + randomUUID()]);
  const another = await f.seedUser('another', original);
  const login = (account, password) => f.post('/auth/login', {
    email: account.email, password, beatgalerUserId: 'install-' + account.userId,
  });
  async function resetToken(account) {
    const rows = await f.rows("SELECT * FROM auth_delivery_outbox WHERE user_id=$1 AND kind='password_reset' ORDER BY created_at DESC", [account.userId]);
    return { email: account.email, code: f.openMail(rows[0]).token };
  }
  async function request(account) {
    const result = await f.post('/auth/password/reset/request', { email: account.email });
    assert.equal(result.status, 202);
    return resetToken(account);
  }
  const complete = (reset, newPassword) => f.post('/auth/password/reset/complete',
    { email: reset.email, code: reset.code, newPassword });
  const firstReset = complete(await request(member), 'first-reset');
  await Promise.race([resetEntered.promise, firstReset.then(() => assert.fail('reset did not reach KDF'))]);
  try { assert.equal((await login(another, original)).status, 200); }
  finally { resetRelease.resolve(); }
  assert.equal((await firstReset).status, 200);
  const issued = await login(member, 'first-reset');
  assert.equal(issued.status, 200);
  const cookie = issued.cookies.map(item => item.split(';')[0]).join('; ');
  const pending = f.post('/auth/password/change', { currentPassword: 'first-reset', newPassword: 'paused-change' },
    cookie, { 'x-beatgaler-csrf': issued.body.csrf_token });
  await Promise.race([entered.promise, pending.then(() => assert.fail('change did not reach KDF'))]);
  try {
    assert.equal((await login(another, original)).status, 200);
    const token = await request(member);
    assert.equal((await complete(token, 'second-reset')).status, 200);
    assert.equal((await complete(token, 'third-reset')).status, 400);
  } finally { release.resolve(); }
  assert.equal((await pending).status, 401);
  assert.equal((await login(member, 'first-reset')).status, 401);
  assert.equal((await login(member, 'paused-change')).status, 401);
  assert.equal((await login(member, 'second-reset')).status, 200);
});

test('§15: cada interrupción del ledger se reabre solo con evidencia concordante', async t => {
  const f = await fixture(t);
  let task = 0;
  for (const step of ['user', 'vault', 'installation']) {
    for (const matches of [true, false]) {
      task += 1;
      const installationId = 'ledger-' + randomUUID();
      const body = { email: 'ledger-' + randomUUID() + '@example.test', username_base: 'ledger_member',
        password: original, installationId };
      const opened = await f.post('/auth/register', body);
      assert.equal(opened.status, 202);
      const id = opened.body.signup_id;
      const mail = f.openMail((await f.outbox(id))[0]);
      const verified = await f.post('/auth/signup/verify', { code: mail.manual_code }, signupCookie(opened));
      assert.equal(verified.status, 202);
      const { userId } = f.admissions.at(-1);
      const reference = { user_id: userId };
      if (step === 'vault') {
        const chatId = String(-1000000340 - task);
        await f.pool.query('INSERT INTO vaults(id,user_id,telegram_chat_id,title) VALUES($1,$2,$3,$4)',
          ['vlt_' + randomUUID(), userId, chatId, 'Ledger fixture']);
        reference.telegram_chat_id = chatId;
      }
      if (step === 'installation') {
        await f.pool.query('UPDATE account_installations SET user_id=$2, reserved_by=NULL, reserved_until=NULL, linked_at=now() WHERE installation_id=$1',
          [installationId, userId]);
        reference.installation_id = installationId;
      }
      if (!matches) reference.user_id = 'unrelated-user';
      await f.pool.query(`INSERT INTO auth_provisioning_ledger
        (signup_id,step,state,idempotency_key,external_ref,attempt_count,started_at)
        VALUES($1,$2,'RUNNING',$3,$4,1,now())`, [id, step, 'signup:' + id + ':' + step, reference]);
      await f.pool.query("UPDATE pending_signups SET expires_at=clock_timestamp()-interval '1 minute', activation_until=clock_timestamp()-interval '2 minutes' WHERE id=$1", [id]);
      const before = await f.signup(id);
      const outbox = await f.outbox(id);
      const ledger = await f.rows('SELECT * FROM auth_provisioning_ledger WHERE signup_id=$1', [id]);
      const result = await f.post('/auth/register', { ...body, password: other });
      assert.equal(result.status, 202);
      assert.deepEqual(await f.rows('SELECT * FROM auth_provisioning_ledger WHERE signup_id=$1', [id]), ledger);
      if (matches) {
        assert.equal(result.body.signup_id, id);
        assert.ok(signupCookie(result));
      } else {
        assert.equal(result.body.signup_id, undefined);
        assert.deepEqual(result.cookies, []);
        assert.deepEqual(await f.signup(id), before);
        assert.deepEqual(await f.outbox(id), outbox);
      }
    }
  }
});
