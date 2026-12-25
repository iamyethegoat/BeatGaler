'use strict';
// Unidad del worker con operaciones/transporte falsos: concurrencia acotada, clasificación transitorio/permanente, lease fenced,
// reglas de reconciliación (0 → incierto sin reenvío, 1 → adopta, >1 → BLOCKED), shutdown sin borrar jobs. Sin red ni DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalogWorker, isTransient, OUTAGE_ATTEMPTS, WorkerJobError } = require('../../catalog/worker.js');

function fakeOps({ jobs = [], verify = null, commit = null } = {}) {
  const log = [];
  let gen = 0;
  const parts = new Map();
  const pool = { connect: async () => ({}), query: async (sql, params) => {
    if (/FROM catalog_libraries/.test(sql)) return { rows: [{ era: 'era', epoch: '1' }] };
    if (/FROM catalog_operation_parts/.test(sql)) { const p = parts.get(`${params[1]}:${params[2]}`); return { rows: p ? [p] : [] }; }
    if (/FROM catalog_jobs/.test(sql)) return { rows: [{ backlog: jobs.filter((j) => j.state === 'QUEUED').length, leased: 0, blocked: jobs.filter((j) => j.state === 'BLOCKED').length, oldest_age_ms: '0', expired_leases: 0 }] };
    return { rows: [] };
  } };
  const ops = {
    async claimJobs({ owner, limit }) { const out = []; for (const j of jobs) { if (out.length >= limit) break; if (j.state !== 'QUEUED') continue; j.state = 'LEASED'; gen++; j.lease = { owner, generation: String(gen) }; out.push({ ...j, lease: j.lease }); } log.push(['claim', out.map((j) => j.jobId)]); return out; },
    async renewJobLease({ jobId, lease }) { const j = jobs.find((x) => x.jobId === jobId); if (!j || j.lease.generation !== lease.generation) throw Object.assign(new Error('fenced'), { code: 'LEASE_FENCED' }); log.push(['renew', jobId]); return {}; },
    async completeJob({ jobId, lease }) { const j = jobs.find((x) => x.jobId === jobId); if (!j || j.lease.generation !== lease.generation) throw Object.assign(new Error('fenced'), { code: 'LEASE_FENCED' }); j.state = 'DONE'; log.push(['done', jobId]); return {}; },
    async failJob({ jobId, lease, error, transient, retryAfterMs, waited, maxAttempts = 8 }) { const j = jobs.find((x) => x.jobId === jobId); if (!j || j.lease.generation !== lease.generation) throw Object.assign(new Error('fenced'), { code: 'LEASE_FENCED' }); if (waited) { j.state = 'QUEUED'; log.push(['wait', jobId]); return { state: j.state }; } j.attempts = (j.attempts || 0) + 1; j.state = !transient || j.attempts >= maxAttempts ? 'BLOCKED' : 'QUEUED'; log.push(['fail', jobId, transient, retryAfterMs, error]); return { state: j.state }; },
    async enqueueJob({ jobId, kind, payload, userId, operationId }) { if (jobs.some((j) => j.jobId === jobId)) { log.push(['duplicate', jobId]); throw Object.assign(new Error('dup'), { detail: { sqlstate: '23505' } }); } jobs.push({ jobId, kind, payload, userId, operationId, state: 'QUEUED' }); log.push(['enqueue', kind, jobId]); return { jobId }; },
    async wakeJob({ jobId }) { const j = jobs.find((x) => x.jobId === jobId && ['QUEUED', 'BLOCKED'].includes(x.state)); if (j) { j.state = 'QUEUED'; j.attempts = 0; } log.push(['wake', jobId]); return Boolean(j); },
    async recordVerification(a) { log.push(['verify', a.partKey, a.lease.generation, a.evidence.documentId]); return verify ? verify(a) : { verified: true, ready: true }; },
    async putReceipt(a) { log.push(['receipt', a.partKey, a.receipt.messageId]); return {}; },
    async commitOperation(a) { log.push(['commit', a.operationId]); return commit ? commit(a) : { status: 200, operation: { beatId: 'b1' } }; },
    async expireAbandonedImports() { return { expired: 0, skipped: 0, failed: 0 }; },
  };
  return { ops, pool, log, jobs, parts, setPart: (op, key, row) => parts.set(`${op}:${key}`, row) };
}
const job = (jobId, kind, payload = {}, extra = {}) => ({ jobId, kind, payload, userId: 'u1', operationId: 'top-1', state: 'QUEUED', ...extra });

for (const [kind, payload, expectedPayload, operationId] of [
  ['QUERY_SET_BUILD', { setId: 'set-1' }, { setId: 'set-1' }, undefined],
  ['OPERATION_STEP', { operationId: 'bulk-1' }, { operationId: 'bulk-1' }, 'top-1'],
  ['PURGE', {}, { purgeId: 'top-1' }, 'top-1'],
]) {
  test(`${kind}: un fallo después de encolar permite reintentar sin duplicar la continuación`, async () => {
    const f = fakeOps({ jobs: [job('root', kind, payload)] });
    const complete = f.ops.completeJob;
    let interrupted = false;
    f.ops.completeJob = async (args) => {
      if (!interrupted) { interrupted = true; throw new Error('completion unavailable'); }
      return complete(args);
    };
    const w = createCatalogWorker({ pool: f.pool, operations: f.ops, owner: 'w1',
      options: { globalConcurrency: 1, stepsPerClaim: 2 },
      queries: { async stepQuerySet(args) { f.log.push(['step', args]); return { status: 'BUILDING', memberCount: 240 }; } },
      commands: { async stepOperation(args) { f.log.push(['step', args]); return { status: 'RUNNING' }; } },
      purge: { async step(args) { f.log.push(['step', args]); return { status: 'RUNNING', more: true }; } },
    });
    const step = ['step', {
      QUERY_SET_BUILD: { userId: 'u1', setId: 'set-1', batch: 240 },
      OPERATION_STEP: { userId: 'u1', era: 'era', epoch: '1', operationId: 'bulk-1', batch: 50 },
      PURGE: { userId: 'u1', purgeId: 'top-1' },
    }[kind]];
    assert.equal((await w.runOnce())[0].outcome, 'retry');
    assert.equal((await w.runOnce())[0].outcome, 'done');
    assert.equal((await w.runOnce())[0].outcome, 'done');
    assert.deepEqual(f.log, [
      ['claim', ['root']], step, step, ['enqueue', kind, 'root-c1'], ['fail', 'root', true, 0, 'ERROR: completion unavailable'],
      ['claim', ['root']], step, step, ['duplicate', 'root-c1'], ['done', 'root'],
      ['claim', ['root-c1']], step, step, ['enqueue', kind, 'root-c2'], ['done', 'root-c1'],
    ]);
    assert.deepEqual(f.jobs.slice(1), [
      { jobId: 'root-c1', kind, userId: 'u1', operationId, payload: { ...expectedPayload, continuation: 1, root: 'root' }, state: 'DONE', lease: { owner: 'w1', generation: '3' } },
      { jobId: 'root-c2', kind, userId: 'u1', operationId, payload: { ...expectedPayload, continuation: 2, root: 'root' }, state: 'QUEUED' },
    ]);
  });
}

test('runOnce: claim acotado por concurrencia global, handlers ejecutan, completan con fencing y encolan el commit cuando todo está verificado', async () => {
  const f = fakeOps({ jobs: [job('j1', 'TRANSFER_VERIFY', { partKey: 'm0' }), job('j2', 'TRANSFER_VERIFY', { partKey: 'm1' }, { userId: 'u2' }), job('j3', 'TRANSFER_VERIFY', { partKey: 'm2' }, { userId: 'u3' })] });
  for (const [k, o] of [['m0', 'top-1'], ['m1', 'top-1'], ['m2', 'top-1']]) f.setPart(o, k, { part_key: k, random_id: '1', sender_id: 'Bot20', chat_id: '-1', declared_size: '10', dispatch_state: 'RECEIPT', receipt_json: JSON.stringify(k === 'm0' ? { messageId: 5, documentId: '900' } : { messageId: 5 }) });
  const documents = [];
  const transport = { async verifyMessage({ messageId, documentId }) { documents.push(documentId); return { size: 10, sha256: null, messageId, documentId: documentId ?? '901' }; } };
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, transport, owner: 'w1', options: { globalConcurrency: 2, renewEveryMs: 10_000 } });
  const r = await w.runOnce();
  assert.equal(r.length, 2, 'solo 2 jobs por pasada (concurrencia global 2)');
  assert.deepEqual(r.map((x) => x.outcome), ['done', 'done']);
  assert.deepEqual(f.jobs.filter((j) => j.kind === 'TRANSFER_COMMIT').length, 1, 'un job de commit idempotente (misma operación)');
  const r2 = await w.runOnce();
  assert.deepEqual(r2.map((x) => [x.jobId, x.outcome]), [['j3', 'done'], ['job-commit-top-1', 'done']]);
  assert.deepEqual(documents.map(String).sort(), ['900', 'null', 'null'], 'el documento del recibo llega a la verificación del proveedor');
  assert.deepEqual(f.log.filter((l) => l[0] === 'verify').map((l) => l[3]).sort(), ['900', '901', '901'], 'se guarda el documento que devuelve el proveedor');
  assert.equal(w.metrics.maxConcurrent, 2);
  const h = await w.health();
  assert.deepEqual([h.owner, h.running, h.backlog, h.blocked], ['w1', 0, 0, 0]);
});

test('clasificación de fallos: transitorio → QUEUED con backoff (Retry-After respetado), permanente → BLOCKED inmediato, 8 transitorios → BLOCKED; lease fenced no confirma', async () => {
  assert.equal(isTransient(new WorkerJobError('X', 'x', { transient: false })), false);
  assert.equal(isTransient(Object.assign(new Error('timeout'), { code: 'CATALOG_QUERY_TIMEOUT' })), true);
  assert.equal(isTransient(Object.assign(new Error('perm'), { code: 'FAKE_PERMISSION_DENIED', status: 403 })), false);
  assert.equal(isTransient(Object.assign(new Error('schema'), { code: '42P01' })), false);
  assert.equal(isTransient(Object.assign(new Error('fence'), { code: 'BGL01' })), false);
  assert.equal(isTransient(new Error('network')), true);
  // library-tx envuelve el error de PostgreSQL y el SQLSTATE viaja en `detail`: datos, integridad, esquema y reglas propias no se repiten
  const wrapped = (sqlstate) => Object.assign(new Error('sql'), { code: 'CATALOG_UNAVAILABLE', status: 503, detail: { reason: 'SQL_ERROR', sqlstate } });
  assert.deepEqual(['23514', '42703', '22P02', 'BGN04', '40P01', '57014', '08006', null].map((code) => isTransient(wrapped(code))),
    [false, false, false, false, true, true, true, true]);
  const f = fakeOps({ jobs: [job('t', 'TRANSFER_VERIFY', { partKey: 'm0' }), job('p', 'TRANSFER_VERIFY', { partKey: 'm1' }, { userId: 'u2' })] });
  f.setPart('top-1', 'm0', { part_key: 'm0', random_id: '1', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'RECEIPT', receipt_json: '{"messageId":1}' });
  f.setPart('top-1', 'm1', { part_key: 'm1', random_id: '2', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'RECEIPT', receipt_json: '{"messageId":2}' });
  const transport = { async verifyMessage({ messageId }) { if (messageId === 1) throw Object.assign(new Error('FLOOD_WAIT'), { code: 'FLOOD_WAIT', retryAfterMs: 90_000 }); throw Object.assign(new Error('forbidden'), { code: 'FAKE_PERMISSION_DENIED', status: 403 }); } };
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, transport, owner: 'w1', options: { globalConcurrency: 4 } });
  const r = await w.runOnce();
  assert.deepEqual(r.map((x) => x.outcome).sort(), ['blocked', 'retry']);
  const fails = f.log.filter((l) => l[0] === 'fail');
  assert.deepEqual(fails.find((l) => l[1] === 't').slice(2, 4), [true, 90_000], 'transitorio con Retry-After');
  assert.deepEqual(fails.find((l) => l[1] === 'p').slice(2, 4), [false, 0], 'permiso → permanente');
  // una caída del proveedor durante la verificación se espera cerca de un día; los demás transitorios se paran al octavo
  for (let i = 0; i < 20; i++) { f.jobs[0].state = 'QUEUED'; await w.runOnce(); }
  assert.equal(f.jobs[0].state, 'QUEUED');
  for (let i = 0; i < OUTAGE_ATTEMPTS; i++) { f.jobs[0].state = 'QUEUED'; await w.runOnce(); }
  assert.equal(f.jobs[0].state, 'BLOCKED');
  const none = fakeOps({ jobs: [job('n', 'TRANSFER_VERIFY', { partKey: 'm0' })] });
  none.setPart('top-1', 'm0', { part_key: 'm0', dispatch_state: 'DISPATCHED' });
  const w8 = createCatalogWorker({ pool: none.pool, operations: none.ops, transport, owner: 'w1' });
  for (let i = 0; i < 8; i++) { none.jobs[0].state = 'QUEUED'; await w8.runOnce(); }
  assert.equal(none.jobs[0].state, 'BLOCKED');
  // lease robado durante la ejecución: el worker viejo no confirma (fenced) y no marca fallo
  const g = fakeOps({ jobs: [job('s', 'TRANSFER_VERIFY', { partKey: 'm0' })] });
  g.setPart('top-1', 'm0', { part_key: 'm0', random_id: '1', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'RECEIPT', receipt_json: '{"messageId":1}' });
  const slow = { async verifyMessage() { g.jobs[0].lease = { owner: 'other', generation: '99' }; return { size: 10, documentId: '1' }; } };
  const w2 = createCatalogWorker({ pool: g.pool, operations: { ...g.ops, async recordVerification() { throw Object.assign(new Error('stale'), { code: 'LEASE_FENCED' }); } }, transport: slow, owner: 'w1' });
  const r2 = await w2.runOnce();
  assert.deepEqual([r2[0].outcome, w2.metrics.fenced, g.log.some((l) => l[0] === 'done' || l[0] === 'fail')], ['fenced', 1, false]);
});

test('reconciliación: 0 coincidencias → incierto (retry 60 s, sin reenvío), 1 → adopta recibo + verifica + encola commit, >1 → BLOCKED; concurrencia por biblioteca 1', async () => {
  const f = fakeOps({ jobs: [job('r0', 'TRANSFER_RECONCILE', { partKey: 'a' }), job('r1', 'TRANSFER_RECONCILE', { partKey: 'b' }, { userId: 'u2', operationId: 'top-2' }), job('r2', 'TRANSFER_RECONCILE', { partKey: 'c' }, { userId: 'u3', operationId: 'top-3' })] });
  f.setPart('top-1', 'a', { part_key: 'a', random_id: '10', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED', receipt_json: null });
  f.setPart('top-2', 'b', { part_key: 'b', random_id: '11', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED', receipt_json: null });
  f.setPart('top-3', 'c', { part_key: 'c', random_id: '12', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED', receipt_json: null });
  const transport = { async searchByRandomId({ randomId }) { return randomId === '10' ? [] : randomId === '11' ? [{ messageId: 77, documentId: '7077', size: 10, sha256: null }] : [{ messageId: 1, size: 10 }, { messageId: 2, size: 10 }]; }, async proveUniqueMatch() { return true; }, async verifyMessage() { throw new Error('never'); } };
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, transport, owner: 'w1', options: { globalConcurrency: 3 } });
  const r = await w.runOnce();
  const by = Object.fromEntries(r.map((x) => [x.jobId, x]));
  assert.deepEqual([by.r0.outcome, by.r1.outcome, by.r2.outcome], ['retry', 'done', 'blocked']);
  assert.deepEqual(f.log.find((l) => l[0] === 'fail' && l[1] === 'r0').slice(2, 4), [true, 60_000], 'incierto: retry acotado, nunca reenvío');
  assert.deepEqual(f.log.filter((l) => l[0] === 'receipt').map((l) => l.slice(1)), [['b', 77]], 'adopción del recibo solo con una coincidencia inequívoca');
  assert.deepEqual(f.log.filter((l) => l[0] === 'verify').map((l) => [l[1], l[3]]), [['b', '7077']], 'la verificación guarda el documento encontrado');
  assert.ok(f.jobs.some((j) => j.kind === 'TRANSFER_COMMIT' && j.operationId === 'top-2'));
  assert.equal(w.metrics.reconcileUncertain, 1);
  assert.equal(f.log.filter((l) => l[0] === 'receipt' && l[1] === 'c').length, 0, 'ambiguo: no se elige ni se borra');
  // Sin prueba de unicidad (gateway real de búsqueda) una sola coincidencia NO se adopta: bloqueo para revisión, sin recibo/commit/borrado.
  const h = fakeOps({ jobs: [job('n0', 'TRANSFER_RECONCILE', { partKey: 'a' }), job('n1', 'TRANSFER_RECONCILE', { partKey: 'b' }, { userId: 'u2', operationId: 'top-2' })] });
  h.setPart('top-1', 'a', { part_key: 'a', random_id: '11', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED', receipt_json: null });
  h.setPart('top-2', 'b', { part_key: 'b', random_id: '11', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED', receipt_json: null });
  const noProof = { async searchByRandomId() { return [{ messageId: 77, size: 10 }]; }, async deleteMessage() { throw new Error('never delete'); } };
  const noProofDenied = { async searchByRandomId() { return [{ messageId: 77, size: 10 }]; }, async proveUniqueMatch() { return false; } };
  const wn = createCatalogWorker({ pool: h.pool, operations: h.ops, transport: noProof, owner: 'w1', options: { globalConcurrency: 2 } });
  const rn = await wn.runOnce();
  assert.deepEqual(rn.map((x) => x.outcome), ['blocked', 'blocked']);
  assert.equal(h.log.filter((l) => l[0] === 'receipt').length, 0, 'dudoso: no se vincula');
  assert.equal(h.jobs.filter((j) => j.kind === 'TRANSFER_COMMIT').length, 0);
  assert.equal(wn.metrics.reconcileReview, 2);
  const h2 = fakeOps({ jobs: [job('n2', 'TRANSFER_RECONCILE', { partKey: 'a' })] });
  h2.setPart('top-1', 'a', { part_key: 'a', random_id: '11', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED', receipt_json: null });
  const rd = await createCatalogWorker({ pool: h2.pool, operations: h2.ops, transport: noProofDenied, owner: 'w1' }).runOnce();
  assert.equal(rd[0].outcome, 'blocked');
  assert.equal(h2.log.filter((l) => l[0] === 'receipt').length, 0);
  // concurrencia por biblioteca: dos efectos remotos del mismo usuario a la vez → el segundo se reprograma
  const g = fakeOps({ jobs: [job('x', 'TRANSFER_RECONCILE', { partKey: 'a' }), job('y', 'TRANSFER_RECONCILE', { partKey: 'b' })] });
  g.setPart('top-1', 'a', { part_key: 'a', random_id: '1', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED' });
  g.setPart('top-1', 'b', { part_key: 'b', random_id: '2', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'DISPATCHED' });
  let inflight = 0; let maxInflight = 0;
  const t2 = { async searchByRandomId() { inflight++; maxInflight = Math.max(maxInflight, inflight); await new Promise((res) => setTimeout(res, 20)); inflight--; return []; } };
  const w2 = createCatalogWorker({ pool: g.pool, operations: g.ops, transport: t2, owner: 'w1', options: { globalConcurrency: 2, perLibraryConcurrency: 1 } });
  const r2 = await w2.runOnce();
  assert.equal(maxInflight, 1, 'un efecto externo por biblioteca');
  assert.deepEqual(r2.find((x) => x.jobId === 'y'), { jobId: 'y', outcome: 'wait' });
  assert.deepEqual(g.log.filter((l) => l[0] === 'wait'), [['wait', 'y']], 'esperar turno no gasta intento');
  assert.equal(w2.metrics.waited, 1);
});

test('la verificación despierta el commit que el cliente pidió antes, aunque esperase o se hubiera parado', async () => {
  for (const state of ['QUEUED', 'BLOCKED']) {
    const f = fakeOps({ jobs: [job('v', 'TRANSFER_VERIFY', { partKey: 'm0' }), job('job-commit-top-1', 'TRANSFER_COMMIT', {}, { state: 'WAITING' })] });
    f.setPart('top-1', 'm0', { part_key: 'm0', dispatch_state: 'RECEIPT', receipt_json: '{"messageId":1}', declared_size: '10' });
    const transport = { async verifyMessage() { f.jobs[1].state = state; f.jobs[1].attempts = 7; return { size: 10, documentId: '1' }; } };
    await createCatalogWorker({ pool: f.pool, operations: f.ops, transport, owner: 'w1' }).runOnce();
    assert.deepEqual([f.jobs[1].state, f.jobs[1].attempts], ['QUEUED', 0]);
  }
});

test('TRANSFER_COMMIT: 202 → retry (NOT_READY), 200 → done, conflicto → BLOCKED; QUERY_SET_BUILD/OPERATION_STEP continúan con jobs encadenados; stop deja jobs sin borrar', async () => {
  let n = 0;
  const f = fakeOps({ jobs: [job('c', 'TRANSFER_COMMIT'), job('q', 'QUERY_SET_BUILD', { setId: 'qs-1' }, { operationId: null }), job('o', 'OPERATION_STEP', { operationId: 'op-1' }, { operationId: 'op-1' })], commit: () => (++n === 1 ? { status: 202, operation: {} } : { status: 200, operation: { beatId: 'b' } }) });
  const queries = { stepQuerySet: async () => ({ status: 'BUILDING', memberCount: 240 }) };
  const commands = { stepOperation: async () => ({ status: 'RUNNING', progress: {} }) };
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, queries, commands, transport: null, owner: 'w1', options: { globalConcurrency: 5, stepsPerClaim: 2 } });
  const r = await w.runOnce();
  const by = Object.fromEntries(r.map((x) => [x.jobId, x]));
  assert.deepEqual([by.c.outcome, by.c.error, by.q.outcome, by.o.outcome], ['retry', 'NOT_READY', 'done', 'done']);
  assert.ok(f.jobs.some((j) => j.jobId === 'q-c1' && j.kind === 'QUERY_SET_BUILD'), 'continuación encadenada del conjunto');
  assert.ok(f.jobs.some((j) => j.jobId === 'o-c1' && j.kind === 'OPERATION_STEP'));
  f.jobs.find((j) => j.jobId === 'c').state = 'QUEUED';
  const r2 = await w.runOnce();
  assert.equal(r2.find((x) => x.jobId === 'c').outcome, 'done');
  const g = fakeOps({ jobs: [job('k', 'TRANSFER_COMMIT')], commit: () => { throw Object.assign(new Error('v'), { code: 'VERSION_CONFLICT' }); } });
  const wg = createCatalogWorker({ pool: g.pool, operations: g.ops, owner: 'w1' });
  assert.equal((await wg.runOnce())[0].outcome, 'blocked');
  // start/stop: el bucle se detiene y los jobs no desaparecen
  const h = fakeOps({ jobs: [] });
  const wh = createCatalogWorker({ pool: h.pool, operations: h.ops, owner: 'w1', options: { pollMs: 5 } });
  wh.start(); await new Promise((res) => setTimeout(res, 30)); await wh.stop();
  assert.ok(h.log.filter((l) => l[0] === 'claim').length >= 1);
  assert.equal((await wh.health()).stopped, true);
  assert.throws(() => createCatalogWorker({ pool: h.pool }), /operations/);
});

test('barrido de importaciones abandonadas: corre al arrancar y cada sweepEveryMs (no en cada pasada), cuenta las expiradas y un fallo se registra sin detener el bucle', async (t) => {
  const f = fakeOps({ jobs: [] });
  let clock = 0; const calls = [];
  const printed = t.mock.method(console, 'error', () => {});
  const sweepFailed = () => printed.mock.calls.some(({ arguments: [line] }) => /"code":"CATALOG_UNAVAILABLE".*"event":"sweep"/.test(line));
  let fail = false;
  f.ops.expireAbandonedImports = async ({ limit }) => { calls.push([clock, limit]); if (fail) throw Object.assign(new Error('db down'), { code: 'CATALOG_UNAVAILABLE' }); return { expired: 2, skipped: 1, failed: 0 }; };
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, owner: 'w1', now: () => clock, options: { pollMs: 1, sweepEveryMs: 1000, sweepLimit: 7 } });
  w.start();
  const until = async (cond) => { for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 2)); };
  await until(() => calls.length >= 1);
  await until(() => f.log.filter((l) => l[0] === 'claim').length >= 4);
  assert.deepEqual(calls, [[0, 7]], 'una sola pasada mientras no vence el intervalo, con el límite configurado');
  fail = true; clock = 1000;
  await until(() => calls.length >= 2);
  await until(sweepFailed);
  fail = false; clock = 2000;
  await until(() => calls.length >= 3);
  const claimsBefore = f.log.filter((l) => l[0] === 'claim').length;
  await until(() => f.log.filter((l) => l[0] === 'claim').length > claimsBefore);
  await w.stop();
  assert.deepEqual(calls.map((c) => c[0]), [0, 1000, 2000]);
  assert.equal(w.metrics.abandonedExpired, 4);
  assert.ok(sweepFailed());
});

test('verificación sin documento del proveedor: no se registra (VERIFY_INCONCLUSIVE, reintento)', async () => {
  const f = fakeOps({ jobs: [job('v', 'TRANSFER_VERIFY', { partKey: 'm0' })] });
  f.setPart('top-1', 'm0', { part_key: 'm0', random_id: '1', sender_id: 'B', chat_id: '-1', declared_size: '10', dispatch_state: 'RECEIPT', receipt_json: '{"messageId":1}' });
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, transport: { async verifyMessage() { return { size: 10, sha256: null }; } }, owner: 'w1' });
  const [r] = await w.runOnce();
  assert.deepEqual([r.outcome, r.error], ['retry', 'VERIFY_INCONCLUSIVE']);
  assert.equal(f.log.some((l) => l[0] === 'verify'), false);
});

// ---------- Con la página cerrada, el proceso del catálogo termina la subida solo ----------
test('si el commit no llegó a encolarse tras la última verificación, el reintento lo encola; con partes por verificar, no', async () => {
  for (const kind of ['TRANSFER_VERIFY', 'TRANSFER_RECONCILE']) {
    const f = fakeOps({ jobs: [job('v', kind, { partKey: 'm0' })] });
    const part = { part_key: 'm0', dispatch_state: 'RECEIPT', receipt_json: '{"messageId":1}', declared_size: '10', operation_status: 'DISPATCHED' };
    if (kind === 'TRANSFER_RECONCILE') Object.assign(part, { dispatch_state: 'DISPATCHED', receipt_json: null });
    f.setPart('top-1', 'm0', part);
    const { enqueueJob, recordVerification } = f.ops;
    f.ops.recordVerification = async (a) => { Object.assign(part, { dispatch_state: 'VERIFIED', operation_status: 'READY' }); return recordVerification(a); };
    f.ops.enqueueJob = async () => { throw new Error('la base se cortó'); };
    const provider = [];
    const transport = { async verifyMessage() { provider.push('verify'); return { size: 10, documentId: '1' }; },
      async searchByRandomId() { provider.push('search'); return [{ messageId: 1, documentId: '1', size: 10 }]; }, async proveUniqueMatch() { return true; } };
    const w = createCatalogWorker({ pool: f.pool, operations: f.ops, transport, owner: 'w1' });
    assert.equal((await w.runOnce())[0].outcome, 'retry');
    const asked = provider.length;
    f.ops.enqueueJob = enqueueJob;
    assert.equal((await w.runOnce())[0].outcome, 'done');
    assert.equal(provider.length, asked, 'lo verificado no se vuelve a pedir al proveedor');
    assert.deepEqual((await w.runOnce()).map((r) => [r.jobId, r.outcome]), [['job-commit-top-1', 'done']]);
    const g = fakeOps({ jobs: [job('v', kind, { partKey: 'm0' })] });
    g.setPart('top-1', 'm0', { ...part, operation_status: 'DISPATCHED' });
    assert.equal((await createCatalogWorker({ pool: g.pool, operations: g.ops, transport, owner: 'w1' }).runOnce())[0].outcome, 'done');
    assert.equal(g.jobs.length, 1);
  }
});

test('un commit con la base caída insiste cerca de un día; un rechazo definitivo se para al momento', async () => {
  let error = Object.assign(new Error('db down'), { code: 'CATALOG_UNAVAILABLE' });
  const f = fakeOps({ jobs: [job('c', 'TRANSFER_COMMIT')], commit: () => { throw error; } });
  const w = createCatalogWorker({ pool: f.pool, operations: f.ops, owner: 'w1' });
  for (let i = 1; i < OUTAGE_ATTEMPTS; i++) { await w.runOnce(); assert.equal(f.jobs[0].state, 'QUEUED'); }
  await w.runOnce();
  assert.equal(f.jobs[0].state, 'BLOCKED');
  Object.assign(f.jobs[0], { state: 'QUEUED', attempts: 0 });
  error = Object.assign(new Error('v'), { code: 'VERSION_CONFLICT' });
  await w.runOnce();
  assert.equal(f.jobs[0].state, 'BLOCKED');
  // `commit`: la operación quedó terminada al rechazarla, sea cual sea el código.
  Object.assign(f.jobs[0], { state: 'QUEUED', attempts: 0 });
  error = Object.assign(new Error('taken'), { code: 'NAME_TAKEN', status: 409, commit: true });
  await w.runOnce();
  assert.equal(f.jobs[0].state, 'BLOCKED');
  // La época que el worker leyó cambió antes del commit: con la nueva se decide de verdad.
  Object.assign(f.jobs[0], { state: 'QUEUED', attempts: 0 });
  error = Object.assign(new Error('stale'), { code: 'CATALOG_EPOCH_STALE', status: 409 });
  await w.runOnce();
  assert.equal(f.jobs[0].state, 'QUEUED');
});

test('subida masiva: mientras avanza no espera la pausa entera, y nunca pasa de globalConcurrency llamadas al proveedor por pollMs', async () => {
  const run = async (jobs, transport) => {
    const f = fakeOps({ jobs });
    for (const { payload: { partKey } } of jobs) {
      f.setPart('top-1', partKey, { part_key: partKey, dispatch_state: 'RECEIPT', receipt_json: '{"messageId":1}', declared_size: '10' });
    }
    let clock = 0; const pauses = [];
    const setTimeoutImpl = (fn, ms) => {
      if (ms <= 1000 && pauses.length < 6) { pauses.push(ms); clock += ms; setImmediate(fn); } // lo más largo es la renovación del lease
      return null;
    };
    const w = createCatalogWorker({ pool: f.pool, operations: f.ops, transport: transport((ms) => { clock += ms; }), owner: 'w1', now: () => clock,
      options: { globalConcurrency: 2, pollMs: 1000 }, setTimeoutImpl, clearTimeoutImpl() {} });
    w.start();
    for (let i = 0; i < 500 && pauses.length < 6; i++) await new Promise((r) => setImmediate(r));
    await w.stop();
    return pauses;
  };
  const verifies = (users) => users.map((userId, i) => job(`v${i}`, 'TRANSFER_VERIFY', { partKey: `m${i}` }, { userId }));
  const ok = (spend) => ({ async verifyMessage() { spend(150); return { size: 10, documentId: '1' }; } });
  // Una biblioteca, una llamada por pasada: medio segundo entre llamadas; sin más trabajo, la pausa entera.
  assert.deepEqual((await run(verifies(['u1', 'u1', 'u1']), ok)).slice(0, 4), [350, 350, 350, 1000]);
  // Los commits no llaman al proveedor: van seguidos (dos por pasada).
  const commits = ['a', 'b', 'c'].map((id) => job(id, 'TRANSFER_COMMIT', { partKey: id }));
  assert.deepEqual((await run(commits, ok)).slice(0, 3), [0, 0, 1000]);
  // Dos bibliotecas: dos llamadas por pasada y un segundo entre pasadas, lo mismo que antes.
  assert.deepEqual((await run(verifies(['u1', 'u2']), ok)).slice(0, 1), [700]);
  // Si nada avanza, la pausa entera.
  const down = () => ({ async verifyMessage() { throw new Error('caído'); } });
  assert.deepEqual((await run(verifies(['u1']), down)).slice(0, 3), [1000, 1000, 1000]);
});

// ---------- instalación de la operación de un colaborador ----------
test('S8 el commit de una operación delegada usa el actor y el permiso persistidos y no recurre al dueño; apagado, ni consulta ni colaborador', async () => {
  for (const [cowork, delegated] of [[true, true], [true, false], [false, true]]) {
    const f = fakeOps({ jobs: [job('commit', 'TRANSFER_COMMIT', { actorId: 'intruder', grantId: 'other' })] });
    const asked = []; const seen = [];
    const query = f.pool.query;
    f.pool.query = async (sql, params) => {
      if (!/FROM catalog_cowork_operations/.test(sql)) return query(sql, params);
      asked.push(params);
      return { rows: delegated ? [{ actor_id: 'guest', grant_id: 'grant' }] : [] };
    };
    if (cowork) f.ops.cowork = { async commitOperation(h) { seen.push([h.userId, h.grantId, h.operationId, h.era, h.epoch]); throw Object.assign(new Error('revoked'), { code: 'NOT_FOUND', status: 404 }); } };
    const [result] = await createCatalogWorker({ pool: f.pool, operations: f.ops }).runOnce();
    const owner = f.log.some(([event]) => event === 'commit');
    if (cowork && delegated) assert.deepEqual([result.outcome, result.error, seen, asked, owner], ['blocked', 'NOT_FOUND', [['guest', 'grant', 'top-1', 'era', '1']], [['u1', 'top-1']], false]);
    else assert.deepEqual([result.outcome, seen, asked, owner], ['done', [], cowork ? [['u1', 'top-1']] : [], true]);
  }
});
