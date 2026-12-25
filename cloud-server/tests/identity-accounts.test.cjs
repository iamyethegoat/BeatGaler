'use strict';

// PostgreSQL adapter of the account port (identity-accounts.js) with scripted SQL: contract codes, one budget
// of 3 attempts per command, seal target, the bridge between OAuth and the admission, with evidence read in SQL, the store shapes and the mail
// written through this adapter and claimed for delivery. The real SQL runs in
// identity-account-contract-postgres.integration.cjs.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHmac, randomBytes } = require('node:crypto');
const { sha256String } = require('../auth-helpers');
const { decryptSecretFromStorage } = require('../secret-envelope');
const { normalizeSecretKeyring } = require('../secret-keyring');
const { createPostgresAccounts } = require('../identity-accounts');
const { createAccountStore } = require('../identity-account-store');
const { inCommand } = require('../identity-command-context');
const { CONTRACT_CODES, contractError } = require('../identity-contract-error');
const { createOAuthFlow, createOAuthStart, readDeliveryEvidence, readFlowEvidence } = require('../identity-oauth-evidence');
const { createOAuthFlows } = require('../oauth-flows');

const HASH = 'c'.repeat(64);
const EPOCH = 'd'.repeat(32);
const KEYRING = { key: randomBytes(32), keyVersion: 1 };

function scripted(rules, commandId = 'cmd-1') {
  const log = [];
  const query = async (sql, values = []) => {
    log.push({ sql, values });
    const rule = rules.find(([pattern]) => pattern.test(sql));
    const result = rule ? await rule[1](values, sql) : undefined;
    return { rows: [], rowCount: 0, ...result };
  };
  return { tx: { commandId, query }, query, log, saw: pattern => log.some(entry => pattern.test(entry.sql)) };
}

// Runs each transaction once on the scripted client and records the executor options it received.
function transactionsOn(db, { fail = null } = {}) {
  const calls = [];
  return { calls, async run(work, options = {}) {
    calls.push(options);
    if (fail) throw Object.assign(new Error('x'), { code: fail });
    return work(db.tx);
  } };
}

const codeOf = async (error, elsewhere = async () => false, alert = () => {}) => {
  try {
    await contractError(error, elsewhere, alert);
  } catch (translated) {
    return translated;
  }
  assert.fail('contractError must throw');
};

test('module codes leave the port with the names of §10', async () => {
  const cases = [
    [{ code: 'IDENTITY_PROOF_INVALID' }, 'ACCOUNT_PROOF_STALE'],
    [{ code: 'EMAIL_VERIFICATION_REQUIRED' }, 'PASSWORD_VERIFIED_EMAIL_REQUIRED'],
    [{ code: 'SIGNUP_ACTIVATION_INVALID' }, 'SIGNUP_CONCESSION_LOST'],
    [{ code: 'IDENTITY_SET_CHANGED' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: '40P01' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: '57014' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: '42P01' }, 'SESSION_AUTHORITY_UNAVAILABLE'],
    [new Error('socket hang up'), 'SESSION_AUTHORITY_UNAVAILABLE'],
    [{ code: 'REAUTH_REQUIRED' }, 'REAUTH_REQUIRED'],
    [{ code: 'INSTALLATION_CONFLICT' }, 'INSTALLATION_CONFLICT'],
    [{ code: 'IDENTITY_ACCOUNT_RESTART' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: 'ECONNRESET' }, 'SESSION_AUTHORITY_UNAVAILABLE'],
    [{ code: 'ERR_INVALID_ARG_TYPE' }, 'SESSION_AUTHORITY_UNAVAILABLE'],
    [{ code: 'IDENTITY_DELIVERY_MISMATCH' }, 'SESSION_AUTHORITY_UNAVAILABLE'],
    [{ code: 'IDENTITY_TX_ABORTED' }, 'SESSION_AUTHORITY_UNAVAILABLE'],
    [{ code: 'SIGNUP_RESEND_COOLDOWN' }, 'SIGNUP_RESEND_COOLDOWN'],
    [{ code: 'MFA_INVALID' }, 'MFA_INVALID'],
    [{ code: 'X_HANDLE_NOT_RECLAIMABLE' }, 'X_HANDLE_NOT_RECLAIMABLE'],
    [{ code: 'INSTALLATION_AUTHORITY_UNAVAILABLE' }, 'INSTALLATION_AUTHORITY_UNAVAILABLE'],
  ];
  for (const [error, expected] of cases) assert.equal((await codeOf(error)).code, expected, String(error.code));
  assert.equal((await codeOf({ code: 'REAUTH_REQUIRED' }, async () => true)).code, 'REAUTH_SCOPE_DENIED');
  assert.equal((await codeOf({ code: 'REAUTH_REQUIRED' }, async () => { throw new Error('down'); })).code, 'REAUTH_REQUIRED');
  const conflict = await codeOf({ code: '23505', constraint: 'users_email_lower_key' });
  assert.deepEqual({ code: conflict.code, field: conflict.field }, { code: 'IDENTITY_CONFLICT', field: 'email' });
  assert.equal((await codeOf({ code: 'IDENTITY_TX_TIMEOUT', retryAfterMs: 50 })).retryAfterMs, 50);
  const wrapped = Object.assign(new Error('EMAIL_CHANGE_RESEND_COOLDOWN', { cause: Object.assign(
    new Error('EMAIL_CHANGE_RESEND_COOLDOWN'), { code: 'EMAIL_CHANGE_RESEND_COOLDOWN', retryAfterMs: 60_000 }) }),
  { code: 'EMAIL_CHANGE_RESEND_COOLDOWN' });
  assert.equal((await codeOf(wrapped)).retryAfterMs, 60_000, 'the hint survives the executor wrapper');
  assert.equal((await codeOf({ code: 'IDENTITY_PROOF_INVALID', detail: 'secret' })).detail, undefined);
  assert.ok(Object.isFrozen(CONTRACT_CODES));
  // An unexpected failure alerts with the SQLSTATE and the constraint name only, never values or messages.
  const alerts = [];
  await codeOf({ code: '23514', constraint: 'users_email_check', detail: 'Failing row contains (a@b)' }, undefined,
    event => alerts.push(event));
  await codeOf({ code: 'ECONNRESET', message: 'secret' }, undefined, event => alerts.push(event));
  await codeOf({ code: 'SESSION_INVALID' }, undefined, event => alerts.push(event));
  await codeOf({ code: 'INSTALLATION_AUTHORITY_UNAVAILABLE' }, undefined, event => alerts.push(event));
  // A COMMIT rejection arrives as IDENTITY_TX_ABORTED with the SQLSTATE beside it.
  await codeOf({ code: 'IDENTITY_TX_ABORTED', sqlState: '23503', constraint: 'fk_x' }, undefined, event => alerts.push(event));
  assert.deepEqual(alerts, [
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '23514', constraint: 'users_email_check' },
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: null, constraint: null },
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: null, constraint: null },
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '23503', constraint: 'fk_x' },
  ]);
});

test('reads leave through the same translation as commands', async () => {
  const down = { query: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } };
  const alerts = [];
  const { sessions, accounts } = createPostgresAccounts({ pool: down, transactions: transactionsOn(scripted([])),
    keyring: KEYRING, signupPepper: 'pepper', alert: event => alerts.push(event) });
  for (const call of [() => sessions.resolve(HASH), () => sessions.list('u1'), () => accounts.loginCandidate('a@b.test'),
    () => accounts.profile({ userId: 'u1', sessionHash: HASH }), () => accounts.signupGate('a@b.test')]) {
    await assert.rejects(call(), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  }
  assert.equal(alerts.length, 5);
});

test('one port command has one budget: at most 3 transactions, each without retries of its own (§3.2)', async () => {
  const db = scripted([]);
  const transactions = transactionsOn(db);
  const store = createAccountStore({ pool: {}, transactions, commandOptions: { timeoutMs: 4000 } });
  await inCommand({ timeoutMs: 4000 }, async () => {
    for (let i = 0; i < 3; i++) await store.run(async () => ({}));
    await assert.rejects(store.run(async () => ({})), { code: 'IDENTITY_TX_UNAVAILABLE' });
  });
  assert.equal(transactions.calls.length, 3);
  for (const options of transactions.calls) {
    assert.equal(options.maxAttempts, 1);
    assert.ok(options.timeoutMs >= 1 && options.timeoutMs <= 4000);
  }
  // Outside a port command (module tests), each run is still a single attempt.
  await store.run(async () => ({}));
  assert.equal(transactions.calls.at(-1).maxAttempts, 1);
});

test('a P3 command that keeps deadlocking ends after 3 transactions, not 9', async () => {
  const db = scripted([]);
  const transactions = transactionsOn(db, { fail: '40P01' });
  const { accounts } = createPostgresAccounts({ pool: scripted([]), transactions, keyring: KEYRING,
    signupPepper: 'pepper' });
  await assert.rejects(accounts.disconnectProvider({ provider: 'google', actor: { userId: 'u1', sessionHash: HASH } }),
    { code: 'IDENTITY_TX_UNAVAILABLE' });
  assert.equal(transactions.calls.length, 3);
  assert.ok(transactions.calls.every(options => options.maxAttempts === 1));
});

test('the command context names the sealed user when the module result does not', async () => {
  const seals = db => db.log.filter(entry => /SET identity_command_id/.test(entry.sql)).map(entry => entry.values);
  let db = scripted([[/SET identity_command_id/, () => ({ rowCount: 1 })]]);
  let store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await inCommand({ seal: true, user: 'usr_signup' }, () => store.run(async () => ({ ok: true })));
  assert.deepEqual(seals(db), [['usr_signup', 'cmd-1']]);
  db = scripted([[/SET identity_command_id/, () => ({ rowCount: 1 })]]);
  store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await inCommand({ seal: true, user: 'usr_signup' }, () => store.run(async () => ({ userId: 'usr_result' })));
  assert.deepEqual(seals(db), [['usr_result', 'cmd-1']], 'the result user wins');
  db = scripted([]);
  store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await inCommand({}, () => store.run(async () => ({ userId: 'usr_result' })));
  assert.deepEqual(seals(db), [], 'no seal unless the port asks');
});

function guardRows(epochs, user = null, delivery = null) {
  return scripted([
    [/pg_stat_clear_snapshot/, () => ({})],
    [/AS epoch/, () => ({ rows: epochs.map(epoch => ({ epoch })) })],
    [/FROM users u WHERE u.id = \$1/, () => ({ rows: user ? [user] : [] })],
    [/AS associated/, () => ({ rows: delivery ? [delivery] : [] })],
  ]);
}
const userRow = (g, extra = {}) => ({ id: 'u1', g, session: null, subject: 's', visible: true, provisional: false,
  bumped_here: false, ...extra });

// The real OAuth engine (oauth-flows) with an injected cookie proof and start authority.
async function realClaim(purpose = 'login', bound = {}) {
  const flows = createOAuthFlows({ proveCookie: () => true, readStart: async () => ({ epoch: EPOCH, snapshot: '10:20:' }) });
  const started = await flows.start({ provider: 'google', purpose, installationId: 'inst-1', ...bound });
  const claim = flows.claimCallback({ state: started.state, provider: 'google', proof: 'cookie' });
  assert.ok(claim);
  return { flows, claim, started };
}

test('the bridge admits only inside the beforeCommit of a completing command, with evidence read in SQL', async () => {
  const { flows, claim, started } = await realClaim();
  const oauth = createOAuthFlow({ flows, claim, user: () => ({ userId: 'u1', subject: 's' }) });
  assert.throws(() => oauth.flow.assertCurrent(), { code: 'OAUTH_FLOW_INVALID' }, 'no evidence read yet');
  // Another guard holder in PostgreSQL: rejected (the claim's epoch is never copied into the evidence).
  await oauth.refresh(guardRows(['e'.repeat(32)], userRow('4')).query);
  assert.equal(flows.verified(claim, { userId: 'u1', g: '4', providerSubject: 's' }, await oauth.refresh(
    guardRows([EPOCH], userRow('4')).query)), true);
  oauth.flow.assertCurrent();
  assert.throws(() => oauth.flow.assertDeliverable(), { code: 'OAUTH_FLOW_INVALID' }, 'delivery is reservePoll/consume');
  // The transaction reads G at the start; after its own bump (G+1 by this xid) the start evidence stands.
  await oauth.begin(guardRows([EPOCH], userRow('4')).query);
  oauth.complete();
  await oauth.settle(guardRows([EPOCH], userRow('5', { bumped_here: true })).query);
  oauth.flow.assertCurrent();
  assert.equal(flows.finish(claim, { ok: true, g: '5', sessionHash: HASH, sessionToken: 'tok' }), false,
    'not admitted outside the hook');
  oauth.during(() => oauth.flow.assertCurrent());
  assert.equal(flows.finish(claim, { ok: true, g: '5', sessionHash: HASH, sessionToken: 'tok' }), true);
  // FINAL delivery: reservePoll → consume with the session, its installation and the link read in SQL.
  const { ticket } = flows.reservePoll({ flowId: claim.flowId, installationId: 'inst-1', proof: 'cookie' });
  assert.equal(started.flowId, ticket.flowId);
  const evidence = await readDeliveryEvidence(guardRows([EPOCH], null, { id: 'u1', g: '5', session: HASH,
    installation: 'inst-1', associated: true }).query, ticket);
  assert.deepEqual(flows.consume(ticket, evidence), { status: 'final', ok: true, installationId: 'inst-1',
    sessionToken: 'tok' });
});

test('the bridge refuses a G moved by someone else and a provisional whose subject SQL did not prove', async () => {
  const { flows, claim } = await realClaim();
  const oauth = createOAuthFlow({ flows, claim, user: () => ({ userId: 'u1', subject: 's' }) });
  assert.equal(flows.verified(claim, { userId: 'u1', g: '4', providerSubject: 's' },
    await oauth.refresh(guardRows([EPOCH], userRow('4')).query)), true);
  await oauth.begin(guardRows([EPOCH], userRow('4')).query);
  oauth.complete();
  await oauth.settle(guardRows([EPOCH], userRow('5')).query);
  assert.throws(() => oauth.during(() => oauth.flow.assertCurrent()), { code: 'OAUTH_FLOW_INVALID' });
  assert.equal(flows.finish(claim, { ok: true, g: '5', sessionHash: HASH, sessionToken: 'tok' }), false);

  const second = await realClaim();
  const provisional = createOAuthFlow({ flows: second.flows, claim: second.claim,
    user: () => ({ userId: 'u1', subject: 's' }) });
  const unproved = await provisional.refresh(guardRows([EPOCH], userRow('1', { provisional: true, subject: null })).query);
  assert.equal(second.flows.verified(second.claim, { userId: 'u1', g: '1', providerSubject: 's', provisional: true },
    unproved), true);
  assert.throws(() => provisional.flow.assertCurrent(), { code: 'OAUTH_FLOW_INVALID' });
  assert.throws(() => createOAuthFlow({ flows, claim }), { code: 'OAUTH_FLOW_INVALID' }, 'user is required');

  // PostgreSQL shows another guard holder: the evidence carries that epoch, never the claim's, and OAuth drops the flow.
  const third = await realClaim();
  const moved = createOAuthFlow({ flows: third.flows, claim: third.claim, user: () => ({ userId: 'u1', subject: 's' }) });
  assert.equal((await moved.refresh(guardRows(['e'.repeat(32)], userRow('4')).query)).epoch, 'e'.repeat(32));
  assert.throws(() => moved.flow.assertCurrent(), { code: 'OAUTH_FLOW_INVALID' });
});

test('flow evidence: two guard holders or a missing user give nothing; the provisional subject goes to SQL', async () => {
  const claim = { provider: 'x', expected: null, snapshot: '10:20:' };
  const two = await readFlowEvidence(guardRows([EPOCH, 'e'.repeat(32)]).query, claim, { userId: 'u1' });
  assert.equal(two.epoch, null);
  const missing = await readFlowEvidence(guardRows([EPOCH]).query, claim, { userId: 'u1' });
  assert.deepEqual({ epoch: missing.epoch, userId: missing.userId, g: missing.g }, { epoch: EPOCH, userId: null, g: null });
  const db = guardRows([EPOCH], userRow('2', { subject: 'sub' }));
  const found = await readFlowEvidence(db.query, claim, { userId: 'u1', subject: 'sub' });
  assert.deepEqual(found, { epoch: EPOCH, userId: 'u1', g: '2', sessionHash: null, providerSubject: 'sub',
    snapshotVisible: true, provisional: false, bumpedHere: false });
  assert.match(db.log[0].sql, /pg_stat_clear_snapshot/, 'fresh statistics snapshot first');
  const read = db.log.find(entry => /FROM users u WHERE/.test(entry.sql));
  assert.match(read.sql, /u\.provisional_id = 'oauth:' \|\| \$2 \|\| ':' \|\| encode\(sha256\(convert_to\(\$5/);
  assert.equal(read.values[4], 'sub');
});

test('linking witnesses with the seal only; a login also with its new session (§2.3)', async () => {
  const witnessed = async sessionEvidence => {
    const db = scripted([[/SET identity_command_id/, () => ({ rowCount: 1 })]]);
    const after = scripted([[/FROM auth_sessions s JOIN users u/, () => ({ rowCount: 1 })],
      [/SELECT identity_command_id FROM users/, () => ({ rows: [{ identity_command_id: 'other' }] })]], 'cmd-2');
    const transactions = { async run(work, { witness }) {
      await work(db.tx);
      return witness.read(after.tx);
    } };
    const store = createAccountStore({ pool: {}, transactions });
    return inCommand({ seal: true, sessionEvidence }, () => store.run(async () => ({ userId: 'u1', sessionHash: HASH })));
  };
  assert.equal(await witnessed(false), 'other', 'the session existed before: only the seal decides');
  assert.equal(await witnessed(true), 'cmd-2');
});

test('a reservation never overwrites a live reservation of another token (§4.2)', async () => {
  const db = scripted([[/INSERT INTO account_installations/, () => ({ rowCount: 0 })]]);
  const store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await assert.rejects(store.reserveInstallation(db.tx, { installationId: 'inst-1', token: 't', until: 1 }),
    { code: 'INSTALLATION_CLAIM_BUSY' });
});

test('logout with an installation unlinks only the association it deleted', async () => {
  const logout = async ended => {
    const db = scripted([
      [/FOR NO KEY UPDATE/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })],
      [/SELECT 1 FROM auth_sessions s JOIN users u/, () => ({ rowCount: 1 })],
      [/DELETE FROM auth_sessions/, () => ({ rows: [{ installation_id: ended }], rowCount: 1 })],
      [/SET identity_command_id/, () => ({ rowCount: 1 })],
    ]);
    const { sessions } = createPostgresAccounts({ pool: scripted([]), transactions: transactionsOn(db), keyring: KEYRING,
      signupPepper: 'pepper' });
    assert.equal(await sessions.revoke({ actor: { userId: 'u1', sessionHash: HASH }, target: HASH,
      installationId: 'inst-1' }), 1);
    return db.saw(/UPDATE account_installations[\s\S]*user_id = NULL|DELETE FROM account_installations/);
  };
  assert.equal(await logout('inst-1'), true);
  assert.equal(await logout(null), true, 'a session without an installation');
  assert.equal(await logout('inst-2'), false, 'another association survives');
});

test('store shapes: both installation spellings, closed signup columns and milliseconds', async () => {
  const db = scripted([
    [/FROM account_installations WHERE installation_id = \$1$/, () => ({
      rows: [{ installation_id: 'inst-1', user_id: null, token: 'oauth:f', until: 1000 }] })],
    [/UPDATE pending_signups SET/, () => ({ rowCount: 1 })],
  ]);
  const store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  const row = await store.lockInstallation(db.tx, 'inst-1');
  assert.deepEqual(row, { installation_id: 'inst-1', user_id: null, userId: null, token: 'oauth:f', until: 1000 });
  assert.match(db.log[0].sql, /FOR NO KEY UPDATE/);
  await store.updateSignup(db.tx, 'psu_1', { status: 'CODE_SENT', last_sent_at: 1234 });
  const update = db.log.find(entry => /UPDATE pending_signups/.test(entry.sql));
  assert.match(update.sql, /last_sent_at = to_timestamp\(\$3::float8 \/ 1000\)/);
  assert.deepEqual(update.values, ['psu_1', 'CODE_SENT', 1234]);
  await assert.rejects(store.updateSignup(db.tx, 'psu_1', { 'status = 1; --': 'x' }), { code: 'IDENTITY_TX_ABORTED' });
  await assert.rejects(store.updateSignup(db.tx, 'psu_1', { created_at: 1 }), { code: 'IDENTITY_TX_ABORTED' });
  await assert.rejects(store.insertSession(db.tx, { userId: 'u1', sessionHash: 'raw-token' }),
    { code: 'IDENTITY_INPUT_INVALID' });
});

test('S1: every new session first closes the expired ones and those past the newest 499, with their capabilities', async () => {
  const db = scripted([[/INSERT INTO auth_sessions/, () => ({ rowCount: 1 })]]);
  const store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await store.insertSession(db.tx, { userId: 'u1', sessionHash: HASH, installationId: 'inst-1' });
  assert.equal(db.log.length, 2);
  const [prune, insert] = db.log;
  assert.match(prune.sql, /expires_at <= statement_timestamp\(\)[\s\S]*ORDER BY created_at DESC, session_key_hash DESC OFFSET \$2/);
  assert.match(prune.sql, /DELETE FROM auth_sessions s USING old[\s\S]*UPDATE direct_capabilities c SET status='REVOKED'[\s\S]*revoke_reason='session_limit'/);
  assert.deepEqual(prune.values, ['u1', 499]);
  assert.match(insert.sql, /^INSERT INTO auth_sessions/);
});

test('a reset mail written by P2-A through the adapter carries what P2-C needs to claim it', async () => {
  const user = { userId: 'u1', email: 'reset@example.test' };
  const outbox = [];
  const db = scripted([
    [/FOR NO KEY UPDATE/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })],
    [/INSERT INTO auth_delivery_outbox/, values => { outbox.push(values); return { rowCount: 1 }; }],
    [/DELETE FROM account_tokens WHERE user_id = \$1 AND kind = 'password_reset'/, () => ({ rowCount: 0 })],
    [/INSERT INTO account_tokens/, () => ({ rowCount: 1 })],
    [/INSERT INTO account_notices/, () => ({ rowCount: 1 })],
    [/SET identity_command_id/, () => ({ rowCount: 1 })],
    [/AS has_password/, () => ({ rows: [{ has_password: true, email_hash: null }], rowCount: 1 })],
  ]);
  const pool = scripted([[/AS "userId"/, () => ({ rows: [user] })], [/AS now/, () => ({ rows: [{ now: 1_000_000 }] })]]);
  const { accounts } = createPostgresAccounts({ pool, transactions: transactionsOn(db), keyring: KEYRING,
    signupPepper: 'pepper' });
  assert.deepEqual(await accounts.requestReset({ email: 'Reset@Example.test' }), { queued: true });
  assert.equal(outbox.length, 1);
  const [id, , signupId, userId, kind, subjectRef, destinationHash, , ciphertext, nonce, keyVersion] = outbox[0];
  assert.deepEqual([signupId, userId, kind, destinationHash], [null, 'u1', 'password_reset', sha256String(user.email)]);
  const keyring = normalizeSecretKeyring(KEYRING);
  const secret = JSON.parse(decryptSecretFromStorage({ ciphertext: Buffer.from(ciphertext, 'base64'),
    nonce: Buffer.from(nonce, 'base64'), keyVersion }, { resolveKey: keyring.resolveKey, aad: `auth-delivery:${id}` }));
  assert.equal(secret.email, user.email, 'P2-C and the worker read `email`');
  // A short code (NNN-NNN) whose subject is its keyed hash, bound to the account; never the code itself.
  assert.match(secret.token, /^[0-9]{3}-[0-9]{3}$/);
  assert.equal(subjectRef, createHmac('sha256', 'pepper').update(`password-reset-code\0u1\0${secret.token.replace('-', '')}`)
    .digest('hex'), 'the subject is the keyed code hash');
  assert.equal(outbox[0][11].getTime(), 1_000_000 + 15 * 60_000, 'expiry from the PostgreSQL clock');

  // The delivery claims that same row through the adapter's processor store.
  const expiresAt = new Date(Date.now() + 600_000);
  const row = { id, kind, user_id: 'u1', signup_id: null, subject_ref: subjectRef, expires_at: expiresAt, state: 'PENDING',
    attempt_count: 0, claim_id: null, claim_until: null, secret_ciphertext: ciphertext, secret_nonce: nonce,
    secret_key_version: keyVersion };
  const updates = [];
  const worker = scripted([
    [/FOR UPDATE SKIP LOCKED/, () => ({ rows: [row] })],
    [/AS now/, () => ({ rows: [{ now: Date.now() }] })],
    [/AS "accountEmail"/, () => ({ rows: [{ userId: 'u1', accountEmail: user.email, deleted: false, tokenRef: subjectRef,
      tokenExpiresAt: expiresAt, changeRef: null, changeExpiresAt: null, changeState: null, changeEmail: null }] })],
    [/UPDATE auth_delivery_outbox SET/, values => { updates.push(values); return { rowCount: 1 }; }],
  ]);
  const port = createPostgresAccounts({ pool: worker, transactions: transactionsOn(worker), keyring: KEYRING,
    signupPepper: 'pepper' });
  const claimed = await port.accounts.claimDelivery();
  assert.equal(claimed.kind, 'password_reset');
  assert.equal(claimed.secret.email, user.email);
  assert.equal(updates[0][1], 'SENDING', 'claimed, not CANCELLED');
});

test('cleanup deletes at most 100 expired tokens per call, skipping locked rows (§2.4)', async () => {
  const cleaned = scripted([[/DELETE FROM account_tokens/, () => ({ rowCount: 4 })]]);
  const port = createPostgresAccounts({ pool: cleaned, transactions: transactionsOn(cleaned), keyring: KEYRING,
    signupPepper: 'pepper' });
  assert.equal(await port.accounts.cleanup(), 4);
  assert.match(cleaned.log[0].sql, /LIMIT 100 FOR UPDATE SKIP LOCKED/);
});

test('a saved email-change rejection is witnessed by ev and the seal together (§2 rule 2)', async () => {
  const pending = { request_id: 'emc_1', old_email: 'old@example.test', new_email: 'new@example.test', token_hash: HASH,
    state: 'PENDING', session_key_hash: HASH, attempt_count: 0, expired: false };
  const witnessed = async sealHeld => {
    const pool = scripted([[/FROM auth_email_changes WHERE user_id = \$1$/, () => ({ rows: [pending] })],
      [/AS now/, () => ({ rows: [{ now: 1_000_000 }] })]]);
    const db = scripted([
      [/hashtext/, () => ({ rows: [{ hash: 7 }] })],
      [/SELECT id FROM users WHERE id = \$1 FOR/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })],
      [/FROM auth_email_changes WHERE user_id = \$1 FOR UPDATE/, () => ({ rows: [pending], rowCount: 1 })],
      [/FROM auth_sessions s JOIN users u/, () => ({ rows: [{ session_key_hash: HASH }], rowCount: 1 })],
      [/UPDATE auth_email_changes SET state/, () => ({ rowCount: 1 })],
      [/SET identity_command_id/, () => ({ rowCount: 1 })],
    ]);
    const after = scripted([[/identity_command_id = \$2/, () => ({ rowCount: sealHeld ? 1 : 0 })],
      [/FROM auth_email_changes WHERE user_id = \$1 AND request_id/, () => ({ rowCount: 1 })],
      [/SELECT identity_command_id FROM users/, () => ({ rows: [{ identity_command_id: 'other' }] })]], 'cmd-2');
    const transactions = { async run(work, { witness }) {
      await work(db.tx);
      return witness.read(after.tx);
    } };
    const { accounts } = createPostgresAccounts({ pool, transactions, keyring: KEYRING, signupPepper: 'pepper' });
    return accounts.confirmEmailChange({ actor: { userId: 'u1', sessionHash: HASH }, token: 'ecc_wrong' });
  };
  assert.equal(await witnessed(true), 'cmd-2');
  assert.equal(await witnessed(false), 'other', 'a matching row without this seal is another command');
});

test('P5 readStart gives the epoch and the exact autocommit snapshot', async () => {
  const pool = scripted([[/pg_current_snapshot/, () => ({ rows: [{ snapshot: '10:20:' }] })]]);
  assert.deepEqual(await createOAuthStart(pool, EPOCH)({ purpose: 'login' }), { epoch: EPOCH, snapshot: '10:20:' });
});

test('an installation failure keeps its SQLSTATE: 55P03 is a busy transaction, the rest alerts', async () => {
  const linkWith = async failing => {
    const db = scripted([
      [/FROM account_installations WHERE installation_id = \$1 FOR NO KEY UPDATE/, () => {
        throw Object.assign(new Error('x'), { code: failing, constraint: undefined });
      }],
      [/SELECT id FROM users WHERE id = \$1 FOR/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })],
      [/FROM auth_sessions s JOIN users u/, () => ({ rows: [{ session_key_hash: HASH }], rowCount: 1 })],
    ]);
    const alerts = [];
    const { sessions } = createPostgresAccounts({ pool: scripted([]), transactions: transactionsOn(db), keyring: KEYRING,
      signupPepper: 'pepper', alert: event => alerts.push(event) });
    const error = await sessions.link({ actor: { userId: 'u1', sessionHash: HASH }, installationId: 'inst-1' })
      .catch(caught => caught);
    return { code: error.code, alerts };
  };
  assert.deepEqual(await linkWith('55P03'), { code: 'IDENTITY_TX_UNAVAILABLE', alerts: [] });
  assert.deepEqual(await linkWith('42P01'), { code: 'SESSION_AUTHORITY_UNAVAILABLE',
    alerts: [{ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '42P01', constraint: null }] });
});

test('§5.1: a failed flow reaches the poll as final; a delivery that fails gives its ticket back', async () => {
  const failed = await realClaim();
  assert.equal(failed.flows.finish(failed.claim, { ok: false }), true);
  const untouched = { calls: [], async run() { throw new Error('no transaction for a failed flow'); } };
  const port = createPostgresAccounts({ pool: scripted([]), transactions: untouched, keyring: KEYRING,
    signupPepper: 'pepper', oauthFlows: failed.flows });
  const reserved = failed.flows.reservePoll({ flowId: failed.claim.flowId, installationId: 'inst-1', proof: 'cookie' });
  assert.equal(reserved.status, 'reserved');
  assert.deepEqual(await port.accounts.confirmProviderDelivery({ ticket: reserved.ticket })
    .catch(error => error.code), { status: 'final', ok: false }, 'final without a transaction');

  const { flows, claim } = await realClaim();
  const oauth = createOAuthFlow({ flows, claim, user: () => ({ userId: 'u1', subject: 's' }) });
  assert.ok(flows.verified(claim, { userId: 'u1', g: '4', providerSubject: 's' },
    await oauth.refresh(guardRows([EPOCH], userRow('4')).query)));
  await oauth.begin(guardRows([EPOCH], userRow('4')).query);
  oauth.complete();
  await oauth.settle(guardRows([EPOCH], userRow('4')).query);
  oauth.during(() => oauth.flow.assertCurrent());
  assert.ok(flows.finish(claim, { ok: true, g: '4', sessionHash: HASH, sessionToken: 'tok' }));
  const down = createPostgresAccounts({ pool: scripted([]), keyring: KEYRING, signupPepper: 'pepper', oauthFlows: flows,
    transactions: { async run() { throw Object.assign(new Error('x'), { code: '40P01' }); } } });
  const first = flows.reservePoll({ flowId: claim.flowId, installationId: 'inst-1', proof: 'cookie' });
  await assert.rejects(down.accounts.confirmProviderDelivery({ ticket: first.ticket }), { code: 'IDENTITY_TX_UNAVAILABLE' });
  assert.equal(flows.reservePoll({ flowId: claim.flowId, installationId: 'inst-1', proof: 'cookie' }).status, 'reserved',
    'the ticket was released');
});
