'use strict';

// X140 con PostgreSQL real: los valores que rechaza postgres-storable.js son los que no se pueden guardar.
// Usa la base efímera verificada por run-cloud-tests.mjs.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { isStorableText } = require('../postgres-storable');


async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  try {
    await applyMigrations(pool);
    const save = id => pool.query('SELECT $1::jsonb AS payload', [JSON.stringify({ [id]: true })]);
    const code = promise => promise.then(() => null, error => error.code);

    for (const id of ['a\0', 'a\ud800', '\udc00a']) {
      assert.equal(isStorableText(id), false);
      assert.match(String(await code(save(id))), /^22(P02|P05)$/, JSON.stringify(id));
    }
    for (const id of ['install-1', 'ñ 😀 / % "\' \\ \n', '\u0001￿ ', '__proto__', 'x'.repeat(5000)]) {
      assert.equal(isStorableText(id), true);
      const { rows } = await save(id);
      assert.ok(Object.hasOwn(rows[0].payload, id));
    }
    console.log('postgres-storable: PASS');
  } finally {
    await pool?.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
