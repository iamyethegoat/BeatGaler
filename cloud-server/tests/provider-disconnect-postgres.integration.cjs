'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sha256String } = require('../auth-helpers');
const { createIdentityTransactions } = require('../identity-transaction');
const { createPostgresAccounts } = require('../identity-accounts');
const { createAccountOAuthRoutes } = require('../account-oauth-routes');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { listen, testGuards } = require('./helpers/account-http.cjs');

function pausingPool(pool, before) {
  const reached = Promise.withResolvers();
  const open = Promise.withResolvers();
  let paused = false;
  return {
    reached: reached.promise, release: open.resolve,
    async connect() {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, property) {
          // The executor sends both strings ('BEGIN', 'COMMIT') and configs ({ text, values, queryMode }).
          if (property === 'query') return async (...args) => {
            const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
            if (!paused && typeof text === 'string' && before.test(text.trim())) {
              paused = true;
              reached.resolve((await target.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
              await open.promise;
            }
            return target.query(...args);
          };
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}

async function waitUntilBlocked(pool, blocked, blocker) {
  for (let i = 0; i < 200; i += 1) {
    const { rows: [row] } = await pool.query('SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked', [blocked, blocker]);
    if (row.blocked) return;
    await delay(10);
  }
  assert.fail('La operación no esperó el bloqueo de la sesión');
}

test('X132: HTTP disconnect and session revocation serialize in PostgreSQL', { timeout: 30_000 }, async t => {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 6 });
  t.after(() => pool.end());
  await applyMigrations(pool);
  const keyring = { key: randomBytes(32), keyVersion: 1 };
  const signupPepper = randomBytes(32).toString('hex');
  // Every unexpected error becomes SESSION_AUTHORITY_UNAVAILABLE plus an alert: none may happen here.
  const alerts = [];
  const port = source => createPostgresAccounts({ pool, keyring, signupPepper, alert: event => alerts.push(event),
    transactions: createIdentityTransactions({ pool: source }), commandOptions: { lockTimeoutMs: 3000 } });
  const authority = port(pool);
  async function seed(id) {
    const userId = `usr_${id}`;
    const token = `test-session-${id}`;
    const actor = { userId, sessionHash: sha256String(token) };
    await pool.query("INSERT INTO users(id,username,username_source) VALUES($1,$2,'x')", [userId, id]);
    await pool.query(`INSERT INTO provider_identities(id,user_id,provider,provider_subject,profile)
      VALUES($1,$2,'x',$3,'{}'::jsonb),($4,$2,'google',$5,'{}'::jsonb)`,
    [`prv_x_${id}`, userId, `x-${id}`, `prv_g_${id}`, `g-${id}`]);
    await pool.query("INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at) VALUES($1,$2,now(),now()+interval '1 hour')",
      [actor.sessionHash, userId]);
    const { generation } = await authority.accounts.inspectMfa(actor);
    const permit = await authority.accounts.issueReauth({ actor, proof: { ...actor, kind: 'password', generation,
      recoveryHash: null, factorId: null } });
    return { actor, token, permit: permit.reauth_token };
  }
  const state = async userId => ({
    ...(await pool.query('SELECT username,username_source FROM users WHERE id=$1', [userId])).rows[0],
    providers: (await pool.query('SELECT provider FROM provider_identities WHERE user_id=$1 ORDER BY provider', [userId]))
      .rows.map(row => row.provider),
  });
  async function disconnectOn(source, input) {
    const { accounts } = port(source);
    const server = await listen(createAccountOAuthRoutes({
      ...testGuards({ async resolveActor(req) {
        const sessionHash = sha256String(req.get('authorization') ?? '');
        const session = await authority.sessions.resolve(sessionHash);
        return session ? { userId: session.user_id, sessionHash } : null;
      } }),
      accounts, webOrigin: 'https://beatgaler.test',
    }));
    t.after(server.close);
    return { response: server.request('/auth/oauth/disconnect', {
      headers: { authorization: input.token }, body: { provider: 'x', reauthToken: input.permit },
    }) };
  }
  const lockUser = /^SELECT id FROM users WHERE id = \$1 FOR NO KEY UPDATE$/;

  const first = await seed('first');
  const committing = pausingPool(pool, /^COMMIT$/);
  const waiting = pausingPool(pool, lockUser);
  const firstRequest = await disconnectOn(committing, first);
  let revoking;
  try {
    const disconnectPid = await Promise.race([committing.reached,
      firstRequest.response.then(response => assert.fail(`Terminó antes de COMMIT: ${JSON.stringify({ body: response.body, alerts })}`))]);
    revoking = port(waiting).sessions.revoke({ actor: first.actor, target: first.actor.sessionHash });
    const revokePid = await waiting.reached;
    waiting.release();
    await waitUntilBlocked(pool, revokePid, disconnectPid);
  } finally {
    waiting.release();
    committing.release();
    await Promise.allSettled([firstRequest.response, revoking]);
  }
  assert.deepEqual(alerts, []);
  assert.equal((await firstRequest.response).status, 200);
  assert.equal(await revoking, 1);
  const after = await state(first.actor.userId);
  assert.match(after.username, /^first#\d{4}$/);
  assert.deepEqual([after.username_source, after.providers], ['beatgaler', ['google']]);

  const second = await seed('second');
  const before = await state(second.actor.userId);
  const closing = pausingPool(pool, /^COMMIT$/);
  const waitingDisconnect = pausingPool(pool, lockUser);
  const closingSecond = port(closing).sessions.revoke({ actor: second.actor, target: second.actor.sessionHash });
  let secondRequest;
  try {
    const revokePid = await closing.reached;
    secondRequest = await disconnectOn(waitingDisconnect, second);
    const disconnectPid = await Promise.race([waitingDisconnect.reached,
      secondRequest.response.then(response => assert.fail(`No llegó al bloqueo: ${JSON.stringify({ body: response.body, alerts })}`))]);
    waitingDisconnect.release();
    await waitUntilBlocked(pool, disconnectPid, revokePid);
  } finally {
    waitingDisconnect.release();
    closing.release();
    await Promise.allSettled([secondRequest?.response, closingSecond]);
  }
  assert.equal(await closingSecond, 1);
  assert.equal((await secondRequest.response).status, 401);
  assert.deepEqual(await state(second.actor.userId), before);
  assert.deepEqual(alerts, []);
});
