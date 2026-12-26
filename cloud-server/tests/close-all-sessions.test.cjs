'use strict';

// U4a · el cierre masivo de sesiones funciona sobre la autoridad PostgreSQL sola (sin el runtime ni el estado local de
// session-security): cuenta sin escribir y, con --execute, una sola transacción revoca capacidades y borra.
// La versión con PostgreSQL real: close-all-sessions-postgres.integration.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { closeAllSessions, REASON } = require('../scripts/close-all-sessions.cjs');

function poolDouble(hashes) {
  const log = [];
  const query = async (sql, values) => {
    log.push([sql.trim().split(/\s+/).slice(0, 2).join(' '), values]);
    return /^SELECT session_key_hash/.test(sql) ? { rows: hashes.map(session_key_hash => ({ session_key_hash })) } : { rows: [] };
  };
  return { log, query, connect: async () => ({ query, release: () => log.push(['release']) }) };
}

test('close-all-sessions counts without writing and closes in one PostgreSQL transaction, leaving the state dir untouched', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'close-sessions-unit-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const hashes = ['a'.repeat(64), 'b'.repeat(64)];

  const dry = poolDouble(hashes);
  assert.deepEqual(await closeAllSessions(dry, { dataDir, uid: null }),
    { DRY_RUN: true, STATE_FILE_FOUND: false, SESSIONS_FOUND: 2, LOCAL_ALREADY_REVOKED: 0, SESSIONS_CLOSED: 0 });
  assert.deepEqual(dry.log.map(([sql]) => sql), ['SELECT session_key_hash']);

  const run = poolDouble(hashes);
  assert.deepEqual(await closeAllSessions(run, { dataDir, execute: true, uid: null }),
    { DRY_RUN: false, STATE_FILE_FOUND: false, SESSIONS_FOUND: 2, LOCAL_ALREADY_REVOKED: 0, SESSIONS_CLOSED: 2 });
  assert.deepEqual(run.log, [
    ['SELECT session_key_hash', undefined],
    ['BEGIN', undefined],
    ['UPDATE direct_capabilities', [hashes, REASON]],
    ['DELETE FROM', [hashes]],
    ['COMMIT', undefined],
    ['release'],
  ]);
  assert.deepEqual(fs.readdirSync(dataDir), [], 'no local session state is written');
});
