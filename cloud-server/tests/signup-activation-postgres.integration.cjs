'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { Pool } = require('pg');
const { stableUserId } = require('../identity-primitives');
const { createIdentityInstallations } = require('../identity-installations');
const { runnerDatabase, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { openAccounts, verifiedSignup } = require('./helpers/identity-postgres.cjs');
const { activation } = require('./signup-activation-postgres.worker.cjs');

const execute = promisify(execFile);
const stateOf = async (pool, input) => (await pool.query(
  'SELECT status, activation_id FROM pending_signups WHERE id=$1', [input.signupId])).rows[0];

// La concesión y la reserva de su instalación nacen con el mismo plazo (identity-signups.js, claimSignup): vencen juntas.
async function expireLease(pool, input) {
  const { rows: [{ signup, reservation }] } = await pool.query(`WITH s AS (
      UPDATE pending_signups SET activation_until=clock_timestamp()-interval '1 second' WHERE id=$1
      RETURNING installation_id, 'signup:' || id || ':' || activation_id AS token),
    i AS (UPDATE account_installations a SET reserved_until=clock_timestamp()-interval '1 second' FROM s
      WHERE a.installation_id=s.installation_id AND a.user_id IS NULL AND a.reserved_by=s.token RETURNING 1)
    SELECT (SELECT count(*)::int FROM s) AS signup, (SELECT count(*)::int FROM i) AS reservation`, [input.signupId]);
  assert.deepEqual({ signup, reservation }, { signup: 1, reservation: 1 });
}

async function assertDurable(pool, input, installationId) {
  const id = stableUserId(input.signupId);
  const { rows: [row] } = await pool.query(`SELECT
    (SELECT status FROM pending_signups WHERE id=$1) AS status,
    (SELECT user_id FROM account_installations WHERE installation_id=$3) AS owner,
    (SELECT count(*)::int FROM auth_sessions WHERE user_id=$2) AS sessions,
    (SELECT count(*)::int FROM vaults WHERE user_id=$2) AS vaults,
    (SELECT count(*)::int FROM user_email_verifications WHERE user_id=$2) AS verified,
    (SELECT count(*)::int FROM users WHERE id=$2 AND provisional_id IS NULL) AS accounts`,
  [input.signupId, id, installationId]);
  assert.deepEqual(row, { status: 'ACTIVE', owner: id, sessions: 1, vaults: 1, verified: 1, accounts: 1 });
}

const vaultRows = async (pool, id) => (await pool.query('SELECT telegram_chat_id FROM vaults WHERE user_id=$1', [id])).rows;

test('P4: si el proceso muere tras crear el vault, la concesión sigue y el siguiente adopta ese vault sin crear otro', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const { accounts } = openAccounts(pool);
    const installationId = 'install_activation_crash';
    const input = await verifiedSignup(accounts, 'activation-crash', installationId);
    const worker = path.join(__dirname, 'signup-activation-postgres.worker.cjs');
    const run = crash => execute(process.execPath, [
      ...['no-dotenv.cjs', 'catalog-net-guard.cjs', 'pg-port-guard.cjs'].flatMap(file => ['--require', path.join(__dirname, 'helpers', file)]),
      worker, JSON.stringify({ input, crash }),
    ], { timeout: 20_000 });
    await assert.rejects(run(true), { code: 82 });
    const before = await stateOf(pool, input);
    assert.equal(before.status, 'PROVISIONING');
    const id = stableUserId(input.signupId);
    assert.deepEqual(await vaultRows(pool, id), [{ telegram_chat_id: null }], 'el vault nace sin chat');
    let competing = 0;
    const paused = await activation(pool, { beforeCreate() { competing++; } })(input);
    assert.equal(competing, 0);
    assert.equal(paused.status, 'PROVISIONING');
    assert.deepEqual(await stateOf(pool, input), before, 'la concesión vigente no cambia tras el reintento');
    await expireLease(pool, input);
    assert.deepEqual(JSON.parse((await run(false)).stdout), { status: 'ACTIVE', userId: id, creates: 0 });
    await assertDurable(pool, input, installationId);
    assert.deepEqual(await vaultRows(pool, id), [{ telegram_chat_id: null }]);
  });
});

test('P4: otro dueño y una activación concurrente quedan cercados; una sola sesión después de un cierre confirmado', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const { url } = runnerDatabase();
    const rivalPool = new Pool({ connectionString: url, ssl: false, max: 2 });
    const { accounts } = openAccounts(pool);
    const installationId = 'install_activation_race';
    const input = await verifiedSignup(accounts, 'activation-race', installationId);
    const installations = createIdentityInstallations({ pool });
    const reservation = { installationId, token: 'oauth:rival' };
    let creates = 0;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const activate = activation(pool, {
      async beforeCreate() {
        creates++;
        entered.resolve();
        await release.promise;
      },
    });
    let first;
    try {
      assert.equal(await installations.reserve(reservation), 'reserved');
      await assert.rejects(activate(input), { code: 'INSTALLATION_CLAIM_BUSY' });
      assert.equal((await stateOf(pool, input)).status, 'VERIFIED');
      assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1', [stableUserId(input.signupId)])).rowCount, 0);
      assert.equal(creates, 0);
      assert.equal(await installations.release(reservation), true);
      first = activate(input);
      first.catch(entered.reject);
      await entered.promise;
      assert.equal((await activation(rivalPool, {
        beforeCreate() { assert.fail('la activación concurrente no puede crear el vault'); },
      })(input)).status, 'PROVISIONING');
      assert.equal(creates, 1);
      release.resolve();
      assert.equal((await first).status, 'ACTIVE');
      assert.equal((await activation(rivalPool)(input)).status, 'ACTIVE');
      await assertDurable(pool, input, installationId);
      const rejected = await verifiedSignup(accounts, 'activation-conflict', installationId);
      await assert.rejects(activation(rivalPool)(rejected), { code: 'INSTALLATION_CONFLICT' });
      assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1', [stableUserId(rejected.signupId)])).rowCount, 0);
    } finally {
      release.resolve();
      await first?.catch(() => {});
      await rivalPool.end();
    }
  });
});

test('P4: recupera después de crear el vault y después de confirmar ACTIVE sin crear otro vault ni otra sesión', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const { accounts } = openAccounts(pool);
    for (const [index, step] of ['afterCreate', 'afterFinish'].entries()) {
      const installation = `install_activation_step_${index}`;
      const input = await verifiedSignup(accounts, `activation-step-${index}`, installation);
      let creates = 0;
      const failure = new Error(`interrupción en ${step}`);
      let effect = false;
      const activate = activation(pool, {
        beforeCreate() { creates++; },
        [step]() { effect = true; throw failure; },
      });
      if (step === 'afterCreate') {
        assert.equal((await activate(input)).status, 'PROVISIONING');
        assert.equal((await stateOf(pool, input)).status, 'PROVISIONING');
        const id = stableUserId(input.signupId);
        assert.equal((await pool.query('SELECT 1 FROM auth_sessions WHERE user_id=$1', [id])).rowCount, 0);
        await expireLease(pool, input);
      } else {
        await assert.rejects(activate(input), error => error === failure);
        assert.equal((await stateOf(pool, input)).status, 'ACTIVE');
      }
      assert.equal(effect, true);
      let repeats = 0;
      const retried = await activation(pool, { beforeCreate() { repeats++; } })(input);
      assert.equal(retried.status, 'ACTIVE');
      assert.equal(repeats, 0);
      assert.equal(creates, 1);
      await assertDurable(pool, input, installation);
    }
  });
});
