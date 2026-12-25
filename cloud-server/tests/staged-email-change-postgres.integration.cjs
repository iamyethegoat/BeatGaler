'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { sha256String } = require('../auth-helpers');
const { applyMigrations } = require('../postgres-migrations');
const { createIdentityTransactions } = require('../identity-transaction');
const { createPostgresAccounts } = require('../identity-accounts');
const { createAccountEmailRoutes } = require('../account-email-routes');
const { startAccountMailWorker } = require('../account-mail-worker');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { listen, testGuards } = require('./helpers/account-http.cjs');

test('X77: HTTP staged change counts each refusal and never certifies the wrong address', { timeout: 30_000 }, async t => {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  t.after(() => pool.end());
  await applyMigrations(pool);
  const userId = 'usr_mail';
  const actor = { userId, sessionHash: sha256String('test-session') };
  // An email account: it has a password, so changing its email asks for nothing else.
  await pool.query("INSERT INTO users(id,username,username_source,email,password_hash,password_salt,password_hash_algorithm) VALUES($1,'mail#0001','beatgaler','old@example.test',repeat('a',64),repeat('b',32),'scrypt-v1')", [userId]);
  await pool.query("INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at) VALUES($1,$2,now(),now()+interval '1 hour')",
    [actor.sessionHash, userId]);
  const { accounts, sessions } = createPostgresAccounts({ pool, transactions: createIdentityTransactions({ pool }),
    keyring: { key: randomBytes(32), keyVersion: 1 }, signupPepper: randomBytes(32).toString('hex') });
  const server = await listen(createAccountEmailRoutes({
    ...testGuards({ resolveActor: async () => await sessions.resolve(actor.sessionHash) ? actor : null }),
    accounts, deliveryConfigured: true,
  }));
  t.after(server.close);

  async function start(email) {
    const { generation } = await accounts.inspectMfa(actor);
    const permit = await accounts.issueReauth({ actor, proof: { ...actor, kind: 'password',
      generation, recoveryHash: null, factorId: null } });
    const response = await server.request('/auth/email/change/start', { body: { email, reauthToken: permit.reauth_token } });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const delivery = await accounts.claimDelivery();
    assert.equal(delivery.kind, 'email_change_confirmation');
    assert.equal(await accounts.completeDelivery(delivery, { ok: true }), true);
    return delivery.secret.token;
  }
  const confirm = token => server.request('/auth/email/change/confirm', { body: { token } });
  const original = await start('new@example.test');
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await confirm('emc_incorrecto');
    assert.equal(response.status, 400);
    assert.equal(response.body.code, attempt < 5 ? 'EMAIL_CHANGE_INVALID' : 'EMAIL_CHANGE_LOCKED');
    const { rows } = await pool.query('SELECT attempt_count,state FROM auth_email_changes WHERE user_id=$1', [userId]);
    assert.deepEqual(rows, [{ attempt_count: attempt, state: attempt < 5 ? 'PENDING' : 'FAILED' }]);
  }
  const locked = await confirm(original);
  assert.equal(locked.status, 400);
  assert.equal(locked.body.code, 'EMAIL_CHANGE_INVALID');
  assert.equal((await accounts.profile(actor)).user.email, 'old@example.test');

  const corrected = await start('next@example.test');
  assert.equal((await confirm(original)).status, 400);
  const response = await confirm(corrected);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true, email: 'next@example.test', sessions_revoked: true, old_email_notified: false });
  assert.equal(await sessions.resolve(actor.sessionHash), null);
  const sent = [];
  const alerts = [];
  const worker = startAccountMailWorker({ accounts, clearExpiredSetups() {}, intervalMs: 10,
    send: async message => sent.push(message), alert: code => alerts.push(code) });
  t.after(worker.stop);
  for (let attempt = 0; attempt < 200 && !sent.length && !alerts.length; attempt += 1) await delay(10);
  await worker.stop();
  assert.deepEqual(alerts, []);
  assert.deepEqual(sent.map(({ id, ...rest }) => (assert.ok(id, 'worker passes the outbox id'), rest)),
    [{ kind: 'email_changed_notice', secret: { email: 'old@example.test' } }]);
  const proof = await pool.query('SELECT email_hash FROM user_email_verifications WHERE user_id=$1', [userId]);
  assert.deepEqual(proof.rows, [{ email_hash: sha256String('next@example.test') }],
    'H10: sending the old-address notice cannot recreate proof for the previous address');
  const outbox = await pool.query("SELECT state FROM auth_delivery_outbox WHERE user_id=$1 AND kind='email_changed_notice'", [userId]);
  assert.deepEqual(outbox.rows, [{ state: 'SENT' }]);
});
