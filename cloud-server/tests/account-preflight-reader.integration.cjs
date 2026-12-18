'use strict';

// Simulacro de predespliegue (2026-12-03): producción corre 0042 y el arranque nuevo ejecuta el preflight P7 ANTES de migrar.
// El lector leía account_tombstones (0043) y vault_creations (0046) y el Cloud nuevo no arrancaba sobre una base 0042.
// Ola 2: vault_creations ya no se lee (solo guardaba el historial del grupo de MASTER de cada cuenta).
const assert = require('node:assert/strict');
const test = require('node:test');
const { Pool } = require('pg');
const { applyMigrations, listMigrations } = require('../postgres-migrations');
const { readAccountPreflightSnapshot } = require('../account-preflight-reader');
const { analyzeAccountPreflight } = require('../identity-account-preflight');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');

test('P7 lee una base anterior a 0043 sin inventar tablas y falla cerrado si una migración aplicada perdió su tabla',
  { timeout: 120_000 }, async t => {
    const { url } = runnerDatabase();
    const pool = new Pool({ connectionString: url, ssl: false, max: 2, connectionTimeoutMillis: 5000 });
    t.after(() => pool.end());
    const upTo = version => listMigrations().filter(m => m.version <= version);

    await applyMigrations(pool, upTo('0042'));
    await pool.query(`INSERT INTO users(id, username, username_source, email, password_hash, password_hash_algorithm, password_salt)
      VALUES ('usr_p7', 'p7#0001', 'beatgaler', 'p7@example.test', 'h', 'scrypt-v1', 's')`);
    for (const table of ['account_tombstones']) {
      assert.equal((await pool.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0].t, null, `${table} no existe en 0042`);
    }
    const snapshot = await readAccountPreflightSnapshot(pool);
    assert.deepEqual(snapshot.tombstones, []);
    assert.equal(Object.hasOwn(snapshot, 'vaultCreations'), false);
    assert.equal(snapshot.users.length, 1);
    const result = analyzeAccountPreflight(snapshot);
    assert.equal(result.status, 'READY', JSON.stringify(result.blockers));
    assert.equal(result.counts.users, 1);

    // 0043 aplicada pero su tabla desaparecida: no se trata como vacía.
    await applyMigrations(pool, upTo('0043'));
    await pool.query('DROP TABLE account_tombstones');
    await assert.rejects(readAccountPreflightSnapshot(pool), { code: '42P01' });
  });
