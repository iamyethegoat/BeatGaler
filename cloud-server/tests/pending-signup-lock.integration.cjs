'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Client, Pool } = require('pg');
const { runnerDatabase, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { openAccounts } = require('./helpers/identity-postgres.cjs');

// Todos los casos del archivo comparten la base: cada uno usa su propio correo.
const signupInput = email => ({ email, usernameBase: 'lockfixture', password: 'lock-fixture-password', mailAllowed: true });

async function until(check, message) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

function fixture(observer, email) {
  const { url } = runnerDatabase();
  const pools = [];
  function service(intercept) {
    const pool = new Pool({ connectionString: url, ssl: false, max: 1, idleTimeoutMillis: 0 });
    pools.push(pool);
    const loans = [];
    const connect = pool.connect.bind(pool);
    pool.connect = callback => {
      if (callback) return connect(callback);
      return connect().then(client => {
        loans.push(client.processID);
        client.query = (arg, ...args) => intercept(typeof arg === 'string' ? arg : arg.text,
          () => Client.prototype.query.call(client, arg, ...args), client);
        return client;
      });
    };
    const options = { commandOptions: { timeoutMs: 10_000, lockTimeoutMs: 8000, statementTimeoutMs: 8500 } };
    return { loans, register: () => openAccounts(pool, options).accounts.register(signupInput(email)) };
  }
  const locks = async () => (await observer.query(`SELECT pid, granted FROM pg_locks
    WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid = 1 AND objsubid = 2 AND objid::bigint = (hashtext($1)::bigint & 4294967295)`,
  [`bg:email:${email}`])).rows;
  const backend = async pid => (await observer.query('SELECT state FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0];
  return { service, locks, backend, close: () => Promise.all(pools.map(pool => pool.end())) };
}

test('P9-B: cancelar al alta que espera deja intacto al dueño; COMMIT libera el cerrojo de correo', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const email = 'lock@signup.example.test';
    const lab = fixture(pool, email);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const holder = lab.service(async (sql, send, { processID: pid }) => {
      const value = await send();
      if (sql.includes('pg_advisory_xact_lock')) {
        entered.resolve(pid);
        await resume.promise;
      }
      return value;
    });
    const waiter = lab.service((_sql, send) => send());
    const first = holder.register();
    first.catch(entered.reject);
    try {
      const owner = await entered.promise;
      const second = assert.rejects(waiter.register(), { code: 'IDENTITY_TX_UNAVAILABLE' });
      second.catch(() => {});
      const waiting = await until(async () => (await lab.locks()).find(row => !row.granted), 'el rival no esperó');
      assert.equal((await pool.query('SELECT pg_cancel_backend($1) AS cancelled', [waiting.pid])).rows[0].cancelled, true);
      await second;
      assert.deepEqual(await lab.locks(), [{ pid: owner, granted: true }]);
      assert.equal((await pool.query('SELECT 1 FROM pending_signups WHERE email_normalized=$1', [email])).rowCount, 0);
      resume.resolve();
      assert.equal((await first).created, true);
      assert.deepEqual(await lab.locks(), []);
      assert.deepEqual(await lab.backend(owner), { state: 'idle' });
      assert.equal((await waiter.register()).signup_id, (await first).signup_id);
    } finally {
      resume.resolve();
      await first.catch(() => {});
      await lab.close();
    }
  });
});

for (const [n, mode] of ['rollback confirmado', 'rollback no enviado', 'acuse del cerrojo perdido'].entries()) {
  test(`P9-B: ${mode} libera el cerrojo y permite alta desde otra conexión`, async () => {
    await withAccountsPostgres(async ({ pool }) => {
      const email = `lock-fault-${n}@signup.example.test`;
      const lab = fixture(pool, email);
      let heldBeforeFault;
      const faulty = lab.service(async (sql, send, client) => {
        if (sql === 'ROLLBACK' && mode === 'rollback no enviado') throw new Error('fixture: rollback not sent');
        const result = await send();
        if (!sql.includes('pg_advisory_xact_lock')) return result;
        heldBeforeFault = await lab.locks();
        if (mode === 'acuse del cerrojo perdido') throw new Error('fixture: missing lock acknowledgement');
        // Error real de PostgreSQL en la transacción que tomó el cerrojo.
        await Client.prototype.query.call(client, 'SELECT 1/0');
        return result;
      });
      try {
        await assert.rejects(faulty.register(), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
        const pid = faulty.loans.at(-1);
        assert.deepEqual(heldBeforeFault, [{ pid, granted: true }]);
        if (mode === 'rollback confirmado') assert.deepEqual(await lab.backend(pid), { state: 'idle' });
        else await until(async () => !await lab.backend(pid), 'el cliente sucio volvió al pool');
        assert.deepEqual(await lab.locks(), []);
        assert.equal((await pool.query('SELECT 1 FROM pending_signups WHERE email_normalized=$1', [email])).rowCount, 0);
        assert.equal((await lab.service((_sql, send) => send()).register()).created, true);
      } finally {
        await lab.close();
      }
    });
  });
}
