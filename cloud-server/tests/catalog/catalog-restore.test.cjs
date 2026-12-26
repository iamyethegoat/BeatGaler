'use strict';
// Dictamen de una base restaurada, sin base de datos: qué hallazgos impiden cerrar la corrida.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalogRestore } = require('../../catalog/restore.js');

test('finalizeRestore bloquea cada hallazgo crítico y reconcilia los informativos', async () => {
  const cases = {
    BYTES_MISMATCH: 'BLOCKED',
    BYTES_MISSING: 'BLOCKED',
    PROVIDER_UNREACHABLE: 'BLOCKED',
    UNRECOVERABLE: 'BLOCKED',
    PRESENT_CONFIRMED: 'RECONCILED',
    DELETED_CONFIRMED: 'RECONCILED',
    BYTES_RESTORED: 'RECONCILED',
    JOURNAL_NOT_IN_SQL: 'RECONCILED',
  };
  for (const [kind, status] of Object.entries(cases)) {
    const finding = { user_id: 'u1', object_id: 'obj1', kind };
    const runs = new Map([['restore-1', 'HELD'], ['otro-restore', 'HELD']]);
    const pool = {
      async query(sql, [id, kinds] = []) {
        // restauración sin historial ni borrados en curso: esos controles no añaden hallazgos
        if (sql.includes('FROM catalog_history_files') || sql.includes("status='DELETING'")) return { rows: [] };
        if (sql.includes('FROM catalog_restore_findings')) {
          return { rows: id === 'restore-1' && kinds.includes(kind) ? [finding] : [] };
        }
        const update = /^UPDATE catalog_restore_runs SET status = '(BLOCKED|RECONCILED)'/.exec(sql);
        assert.ok(update && runs.has(id), sql);
        runs.set(id, update[1]);
        return { rows: [], rowCount: 1 };
      },
    };
    const result = await createCatalogRestore({ pool }).finalizeRestore({ restoreId: 'restore-1' });
    assert.deepEqual(result, {
      restoreId: 'restore-1', status, blocking: status === 'BLOCKED' ? [finding] : [],
    }, kind);
    assert.equal(runs.get('restore-1'), status, kind);
    assert.equal(runs.get('otro-restore'), 'HELD', kind);
  }
});
