'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { createCatalogCommands } = require('../catalog/commands');
const { createCatalogDirect } = require('../catalog/direct');
const { createCatalogOperations } = require('../catalog/operations');
const { createCatalogPurge } = require('../catalog/purge');
const { createCatalogQueries } = require('../catalog/queries');
const { plainSql } = require('./helpers/plain-sql.cjs');

const uuid = '00000000-0000-4000-8000-000000000001';
const request = { userId: 'u', era: uuid, epoch: '2', operationId: `top-${uuid}` };
const revision = '34';
const partKey = 'FILES:0:0';
const longKey = `FILES:${'segment.'.repeat(6)}0`;
const purgeId = `op-purge-${uuid}`;
const library = { authority: 'POSTGRES', migration_state: 'IDLE', generation_id: 'gen', active_generation_id: 'gen',
  authority_era: uuid, authority_epoch: '2', revision, restore_hold: false, cleanup_enabled: false };

function fake(responses, { failAt, existingJobs = [] } = {}) {
  const trace = [];
  const jobs = new Set(existingJobs);
  let pending;
  const insert = (sql, [jobId], target) => {
    if (target.has(jobId) && !sql.endsWith('ON CONFLICT (job_id) DO NOTHING')) {
      throw Object.assign(new Error('duplicate job'), { code: '23505' });
    }
    target.add(jobId);
    return { rows: [] };
  };
  const client = {
    async query(text, params) {
      const sql = plainSql(text);
      trace.push(['client', sql, params ?? null]);
      if (sql === 'BEGIN') { pending = new Set(jobs); return; }
      if (sql === 'COMMIT') { for (const job of pending) jobs.add(job); pending = undefined; return; }
      if (sql === 'ROLLBACK') { pending = undefined; return; }
      if (sql.startsWith('INSERT INTO catalog_jobs')) return insert(sql, params, pending);
      if (failAt && sql.includes(failAt)) throw new Error('forced rollback after enqueue');
      if (sql.includes('control_plane_flush_quarantine')) return { rows: [] };
      if (sql.includes('FROM catalog_libraries') && sql.includes('WHERE l.user_id')) return { rows: [library] };
      const match = responses.find(([pattern]) => sql.includes(pattern));
      return { rows: match?.[1] ?? [], rowCount: 0 };
    },
    release() { trace.push(['release']); },
  };
  return {
    trace, jobs, randomUUID: () => uuid, env: {},
    resolveAccess: async () => ({ maxBeats: null }),
    pool: {
      async connect() { trace.push(['connect']); return client; },
      async query(text, params) {
        const sql = plainSql(text);
        trace.push(['pool', sql, params ?? null]);
        if (sql.startsWith('INSERT INTO catalog_jobs')) return insert(sql, params, jobs);
        const match = responses.find(([pattern]) => sql.includes(pattern));
        assert.ok(match, 'unexpected autocommit query');
        return { rows: match[1] };
      },
    },
    authority: {
      async availability() { trace.push(['availability']); },
      async requireLibraryForMutation(connection, headers) {
        assert.equal(connection, client);
        trace.push(['lock', headers]);
        return library;
      },
    },
  };
}

const transfer = { operation_id: request.operationId, status: 'TRANSFERRING', intent_json: '{}' };
const transferRow = ['FROM catalog_transfer_operations o WHERE', [transfer]];
const partRows = ['FROM catalog_operation_parts', [{ part_key: partKey, dispatch_state: 'DISPATCHED', declared_size: '42' }]];
const purgeRow = ['FROM catalog_purges WHERE user_id = $1 AND purge_id = $2', [{ purge_id: purgeId }]];
const querySet = (db) => createCatalogQueries(db).createQuerySet({ ...request, consumer: { id: 'consumer', kind: 'BUILD' } });
const cases = [
  ['bulk', [['SELECT count(*)::text AS n', [{ n: '3' }]], ['FROM catalog_operations o WHERE', [{}]]],
    (db) => createCatalogCommands(db).createOperation({ ...request, idempotencyKey: 'sample-key', kind: 'TAG_RENAME', rename: { from: 'old', to: 'new' } })],
  ['bulk resume', [['FROM catalog_operations o WHERE', [{ status: 'CONFLICT' }]]],
    (db) => createCatalogCommands(db).resumeOperation({ ...request, revision })],
  ['transfer verify', [transferRow, partRows],
    (db) => createCatalogOperations(db).putReceipt({ ...request, partKey, receipt: { messageId: 3, size: 42 } })],
  ['transfer commit', [transferRow, partRows],
    (db) => createCatalogOperations(db).commitOperation(request)],
  ['transfer reconcile', [transferRow,
    ['SELECT p.part_key, p.dispatch_state FROM catalog_operation_parts', [{ part_key: partKey, dispatch_state: 'DISPATCHED' }, { part_key: longKey, dispatch_state: 'RECEIPT' }]], partRows],
    (db) => createCatalogOperations(db).cancelOperation(request)],
  ['direct reconcile', [['FROM catalog_operation_parts', [{ op_status: 'TRANSFERRING', dispatch_state: 'DISPATCHED' }]],
    ['SELECT attempt, status, outcome', [{}]]],
    async (db) => assert.rejects(createCatalogDirect({ ...db,
      operations: { markDispatched: assert.fail, putReceipt: assert.fail, bindSenderInTx: assert.fail }, drawers: { leaseForTicket: assert.fail },
    }).issueSendTicket({ ...request, webSessionHash: 'a'.repeat(64), sessionId: `ds-${uuid}`, partKey }), { code: 'PART_UNCERTAIN' })],
  ['purge request', [['coalesce(max(export_position)', [{ p: -1 }]], ['SELECT restore_hold', [library]], purgeRow],
    (db) => createCatalogPurge(db).requestPurge({ ...request, idempotencyKey: 'sample-key' })],
  ['purge cleanup', [['SELECT restore_hold', [library]], ['SELECT DISTINCT purge_id', [{ purge_id: purgeId }]]],
    (db) => createCatalogPurge(db).resumeCleanup(request)],
  ['purge already running', [["status = 'ENUMERATING' FOR UPDATE", [{ purge_id: purgeId }]]],
    async (db) => assert.rejects(createCatalogPurge(db).requestPurge({ ...request, idempotencyKey: 'sample-key' }),
      { code: 'PURGE_IN_PROGRESS', detail: { operation_id: purgeId, resumed: true } })],
  ['query set', [['FROM catalog_query_sets s WHERE', [{}]]], querySet],
  ['worker', [], (db) => createCatalogOperations(db).enqueueJob({ ...request, kind: 'TRANSFER_COMMIT', payload: { z: true, a: 42 } })],
];

// Baseline from git show 2aa481f for job INSERTs, and 4279a2e for complete traces (including M4.3b).
// Ola 1b: one INSERT text. Direct and purge bound the same kind they used to inline ('TRANSFER_RECONCILE', 'PURGE') as $3,
// and the worker form only lost the compact placeholder spacing; connections, order and the rest of every trace are unchanged.
// Ola 2 S3: transfer verify/commit/reconcile only add p.plain_size to the part read, and verify joins transport_bots for the bound bot's user id.
// Ola 2 S2: the direct ticket's part read also adds p.plain_size (the ticket returns the plain size); the session lease is checked after PART_UNCERTAIN.
const deduplicatedSql = "INSERT INTO catalog_jobs(job_id, user_id, kind, operation_id, payload_json) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (job_id) DO NOTHING";
const directSql = deduplicatedSql;
const purgeSql = deduplicatedSql;
const workerSql = "INSERT INTO catalog_jobs(job_id, user_id, kind, operation_id, payload_json) VALUES ($1, $2, $3, $4, $5)";
// Ola 6 S9: las trazas de transfer verify/commit/reconcile cambian solo porque la lectura de la operación siempre dice si es delegada (OP_SQL).
const baseline = {
  'bulk': [
    [
      ['client', deduplicatedSql,
        [ "job-op-op-00000000-0000-4000-8000-000000000001", "u", "OPERATION_STEP", "op-00000000-0000-4000-8000-000000000001", "{\"operationId\":\"op-00000000-0000-4000-8000-000000000001\"}" ]],
    ],
    '43f4bcb41556ab9a4a870a58e0c317f5a02db623595f928912ee55a7b29ef726',
  ],
  'bulk resume': [
    [
      ['client', deduplicatedSql,
        [ "job-op-top-00000000-0000-4000-8000-000000000001-resume-34", "u", "OPERATION_STEP", "top-00000000-0000-4000-8000-000000000001", "{\"operationId\":\"top-00000000-0000-4000-8000-000000000001\",\"resumedAt\":\"34\"}" ]],
    ],
    'd70baffd0963b7d8a6ecd2353c8da3efd18c2a1ca6aacc4cc4331b7b7ebbddee',
  ],
  'transfer verify': [
    [
      ['client', deduplicatedSql,
        [ "job-verify-top-00000000-0000-4000-8000-000000000001-FILES_0_0", "u", "TRANSFER_VERIFY", "top-00000000-0000-4000-8000-000000000001", "{\"partKey\":\"FILES:0:0\"}" ]],
    ],
    '7b1d822c7c0b63b89a7b2aacc45f84ae481f72ad1b88f07e7124461c31dab411',
  ],
  'transfer commit': [
    [
      ['client', deduplicatedSql,
        [ "job-commit-top-00000000-0000-4000-8000-000000000001", "u", "TRANSFER_COMMIT", "top-00000000-0000-4000-8000-000000000001", "{\"reason\":\"CLIENT_COMMIT\"}" ]],
    ],
    '1cd258c3e814676dfe9b766dca44e3a29ffe1e0402b1b6f9aad0e94c63bd3d87',
  ],
  'transfer reconcile': [
    [
      ['client', deduplicatedSql,
        [ "job-reconcile-top-00000000-0000-4000-8000-000000000001-FILES_0_0", "u", "TRANSFER_RECONCILE", "top-00000000-0000-4000-8000-000000000001", "{\"partKey\":\"FILES:0:0\"}" ]],
      ['client', deduplicatedSql,
        [ "job-reconcile-top-00000000-0000-4000-8000-00000-69754a4732b8489e", "u", "TRANSFER_RECONCILE", "top-00000000-0000-4000-8000-000000000001", "{\"partKey\":\"FILES:segment.segment.segment.segment.segment.segment.0\"}" ]],
    ],
    'b5e572f79e2c7398039dc231c103de73d7b2b47fb87ee504642c17aa1630b71c',
  ],
  'direct reconcile': [
    [
      ['client', directSql,
        [ "job-reconcile-top-00000000-0000-4000-8000-000000000001-FILES_0_0", "u", "TRANSFER_RECONCILE", "top-00000000-0000-4000-8000-000000000001", "{\"partKey\":\"FILES:0:0\"}" ]],
    ],
    '8525cd9893b6ac129e329d704e6df941f0312a0f4e82f88536b1c747499239c2',
  ],
  'purge request': [
    [
      ['client', purgeSql,
        [ "job-purge-op-purge-00000000-0000-4000-8000-000000000001", "u", "PURGE", "op-purge-00000000-0000-4000-8000-000000000001", "{\"purgeId\":\"op-purge-00000000-0000-4000-8000-000000000001\"}" ]],
    ],
    'ce0aa4707596dc2780ac962e9101c2c1cd082117663290761e1bba76c62f4bca',
  ],
  'purge cleanup': [
    [
      ['client', purgeSql,
        [ "job-pclean-00000000-0000-4000-8000-000000000001", "u", "PURGE", "op-purge-00000000-0000-4000-8000-000000000001", "{\"purgeId\":\"op-purge-00000000-0000-4000-8000-000000000001\"}" ]],
    ],
    'f1f755b1647503bb4edf7ca38c4cb47d0e84ac2fff8a18e2ab718e786bc00968',
  ],
  'purge already running': [
    [
      ['client', purgeSql,
        [ "job-pclean-00000000-0000-4000-8000-000000000001", "u", "PURGE", "op-purge-00000000-0000-4000-8000-000000000001", "{\"purgeId\":\"op-purge-00000000-0000-4000-8000-000000000001\"}" ]],
    ],
    '3f7a7c8c33ea16b099d9cc6d068c3a0d580c1b184a36cd2037f9b57cb87a4a07',
  ],
  'query set': [
    [
      ['client', deduplicatedSql,
        [ "job-qs-qs-00000000-0000-4000-8000-000000000001", "u", "QUERY_SET_BUILD", null, "{\"setId\":\"qs-00000000-0000-4000-8000-000000000001\"}" ]],
    ],
    'baadff122f5daf13e220e0903acf703860405d3f9c64481f8018f89f963b72bf',
  ],
  'worker': [
    [
      ['pool', workerSql,
        [ "job-00000000-0000-4000-8000-000000000001", "u", "TRANSFER_COMMIT", "top-00000000-0000-4000-8000-000000000001", "{\"a\":42,\"z\":true}" ]],
    ],
    'ad3dd65e3addbd4d2ad55552e33a5d26215dcdc126d0646b826c26598c74b300',
  ],
};

for (const [name, responses, act] of cases) {
  test(`SQL, params and transaction order: ${name}`, async () => {
    const db = fake(responses);
    await act(db);
    const [expectedJobs, expectedTrace] = baseline[name];
    const inserts = db.trace.filter(([, sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO catalog_jobs'));
    assert.deepEqual(inserts, expectedJobs);
    assert.deepEqual([...db.jobs], expectedJobs.map(([, , params]) => params[0]));
    assert.equal(createHash('sha256').update(JSON.stringify(db.trace)).digest('hex'), expectedTrace);
  });
}

test('job is discarded when the query-set lease write rolls back the caller', async () => {
  const db = fake([], { failAt: 'INSERT INTO catalog_query_set_leases' });
  await assert.rejects(querySet(db), { code: 'CATALOG_UNAVAILABLE' });
  assert.ok(db.trace.some(([, sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO catalog_jobs')));
  assert.deepEqual(db.trace.slice(-2), [['client', 'ROLLBACK', null], ['release']]);
  assert.equal(db.jobs.size, 0);
});

test('query-set build tolerates an existing job_id without discarding the lease write', async (t) => {
  t.mock.method(console, 'error', () => {});
  const jobId = 'job-qs-qs-00000000-0000-4000-8000-000000000001';
  const db = fake([['FROM catalog_query_sets s WHERE', [{}]]], { existingJobs: [jobId] });
  assert.equal((await querySet(db)).created, true);
  assert.ok(db.trace.some(([, sql]) => typeof sql === 'string' && sql.startsWith('INSERT INTO catalog_query_set_leases')));
  assert.deepEqual(db.trace.slice(-2), [['client', 'COMMIT', null], ['release']]);
  assert.deepEqual([...db.jobs], [jobId]);
});

test('worker autocommit reports duplicate job_id as 23505', async (t) => {
  t.mock.method(console, 'error', () => {});
  const db = fake([], { existingJobs: ['fixed-worker-id'] });
  await assert.rejects(createCatalogOperations(db).enqueueJob({ ...request, jobId: 'fixed-worker-id', kind: 'TRANSFER_COMMIT' }),
    { code: 'CATALOG_UNAVAILABLE', detail: { sqlstate: '23505', reason: 'SQL_ERROR' } });
  assert.deepEqual(db.trace.map(([connection]) => connection), ['pool']);
});

test('Direct replays an uncertain report and enqueues only one reconciliation after commit', async () => {
  const db = fake([
    ['FROM catalog_operation_parts', partRows[1]],
    ['SELECT capability_hash, status', [{ status: 'CONSUMED' }]],
  ]);
  const direct = createCatalogDirect({ ...db, operations: { markDispatched: assert.fail, putReceipt: assert.fail, bindSenderInTx: assert.fail } });
  const report = { ...request, partKey, attempt: 1, outcome: 'UNCERTAIN' };
  const expected = { state: 'UNCERTAIN', reconcile: true, resend: 'BLOCKED', retryAfterMs: 60000, replay: true };
  const jobId = `job-reconcile-top-${uuid}-FILES_0_0`;
  const enqueueTraces = [];
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await direct.reportSend(report), expected);
    assert.deepEqual([...db.jobs], [jobId]);
    enqueueTraces.push(db.trace.slice(-3));
  }
  const enqueueTrace = [
    ['client', 'COMMIT', null], ['release'],
    ['pool', directSql, [jobId, request.userId, 'TRANSFER_RECONCILE', request.operationId, '{"partKey":"FILES:0:0"}']],
  ];
  assert.deepEqual(enqueueTraces, [enqueueTrace, enqueueTrace]);
});
