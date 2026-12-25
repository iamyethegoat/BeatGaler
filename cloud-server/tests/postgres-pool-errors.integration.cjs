'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Client, Pool } = require('pg');
const { createPostgresPool } = require('../postgres-runtime-config');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');

function waitForEvent(emitter, event) {
  // No instalar un oyente de error que pueda ocultar la regresión.
  return new Promise((resolve, reject) => {
    function received(value) {
      clearTimeout(timer);
      resolve(value);
    }
    const timer = setTimeout(() => {
      emitter.removeListener(event, received);
      reject(new Error(`No llegó el evento ${event}`));
    }, 7000);
    emitter.once(event, received);
  });
}

async function waitForActiveQuery(observer, pid) {
  const deadline = Date.now() + 5000;
  do {
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND wait_event = 'PgSleep'",
      [pid],
    );
    if (rows.length === 1) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('La consulta no llegó a ejecutarse antes del corte');
}

for (const scenario of ['inactivo', 'prestado', 'consulta activa', 'transacción abierta']) {
  test(`el pool se recupera tras terminar un backend con cliente en estado ${scenario}`, async () => {
    const { url } = runnerDatabase();
    const pool = createPostgresPool(Pool, {
      BEATGALER_POSTGRES_SSL_MODE: 'disable',
      BEATGALER_POSTGRES_POOL_MAX: '1',
      DATABASE_URL: url,
    });
    const observer = new Client({ connectionString: url, ssl: false, connectionTimeoutMillis: 5000 });
    try {
      await observer.connect();
      const client = await pool.connect();
      let borrowed = true;
      try {
        const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
        let rejected;
        if (scenario === 'transacción abierta') {
          await client.query('BEGIN');
        }
        if (scenario === 'consulta activa') {
          rejected = assert.rejects(client.query('SELECT pg_sleep(12)'), { code: '57P01' });
          // La consulta puede rechazar mientras se espera la respuesta del observador.
          rejected.catch(() => {});
          await waitForActiveQuery(observer, pid);
        }
        if (scenario === 'inactivo') {
          client.release();
          borrowed = false;
        }

        const removed = waitForEvent(pool, 'remove');
        removed.catch(() => {});
        const ended = waitForEvent(client, 'end');
        const terminate = observer.query('SELECT pg_terminate_backend($1) AS terminated', [pid]);
        const [{ rows: [{ terminated }] }] = await Promise.all([terminate, ended, rejected]);
        assert.equal(terminated, true);
        if (borrowed) {
          client.release();
          borrowed = false;
        }
        assert.equal(await removed, client);
        const { rows: [next] } = await pool.query('SELECT pg_backend_pid() AS pid, 1 AS ok');
        assert.equal(next.ok, 1);
        assert.notEqual(next.pid, pid);
      } finally {
        if (borrowed) client.release(true);
      }
    } finally {
      await Promise.all([observer.end(), pool.end()]);
    }
  });
}
