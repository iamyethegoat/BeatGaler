'use strict';
// Unidad: random_id int64, validación de la intención, backoff y precondiciones sin DB. Sin red.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const ops = require('../../catalog/operations.js');
const transferRows = require('../../catalog/transfer-rows.js');
const transferIntent = require('../../catalog/transfer-intent.js');
const beatProjection = require('../../catalog/beat-projection.js');
const { cipherSizeOf } = require('../../catalog/file-keys.js');
const { plainSql } = require('../helpers/plain-sql.cjs');

test('IMPORT y REPLACE conservan sus sentencias, parámetros y respuesta de commit', async (t) => {
  const cases = [
    { kind: 'IMPORT', metadata: { name: 'Écho', tags: ['trap'] }, version: '1', golden: '0d1835dea7abeba7948242262f3a268fc6f86c18844b3d69101f5d2487f1c919' },
    { kind: 'REPLACE', metadata: { rating: 5 }, version: '2', golden: 'bfd69b1370b2bdb36ecba02aacc4e0eea6f2cef21cdab0197bdf070402582b30' },
    { kind: 'REPLACE', metadata: null, version: '2', golden: '10a6d79d8a8214a0372735d1dd6419caacb201c82f56b4056e223ddf0204fecf' },
  ];
  for (const { kind, metadata, version, golden } of cases) {
    await t.test(`${kind} ${JSON.stringify(metadata)}`, async () => {
      const trace = [];
      const operation = { operation_id: 'op-fixed-1', kind, status: 'READY', beat_id: 'b1', generation_id: 'g1', authority_epoch: '1',
        expected_version: '1', intent_json: JSON.stringify({ metadata }) };
      const rows = [
        [/FROM catalog_transfer_operations o/, [operation]],
        [/FROM catalog_operation_parts p/, [{ slot_key: 'MASTER', role: 'MASTER', part_index: 0, dispatch_state: 'VERIFIED', verified_size: '26', plain_size: '10', chat_id: '-1', provider_message_id: '2' }]],
        [/RETURNING key_id/, [{ key_id: 'k1' }]],
        [/SELECT state FROM catalog_reservations/, [{ state: 'HELD' }]],
        [/active_count::int AS a/, [{ a: 0, t: 0, p: 0, n: 1, copies: 0 }]],
        [/min\(manual_rank\)/, [{ r: '1000' }]],
        [/SELECT state, version::text/, [{ state: 'ACTIVE', version: '1' }]],
        [/SELECT legacy_json FROM catalog_beats/, [{ legacy_json: '{"name":"Écho","tags":[" Old  Tag "],"rating":5}' }]],
        [/RETURNING version::text AS v/, [{ v: '2' }]],
        [/RETURNING revision::text/, [{ revision: '8' }]],
        [/max\(event_seq\)/, [{ seq: '2' }]],
      ];
      const client = { async query(text, args = []) {
        const sql = plainSql(text);
        trace.push([sql, args]);
        if (sql.startsWith("UPDATE catalog_transfer_operations SET status = 'COMMITTED'")) {
          operation.status = 'COMMITTED';
          operation.result_json = args[2];
        }
        return { rows: rows.find(([pattern]) => pattern.test(sql))?.[1] ?? [] };
      }, release() {} };
      const authority = { availability: async () => {}, requireLibraryForMutation: async () => ({ migration_state: 'IDLE', generation_id: 'g1', authority_epoch: '1' }) };
      // El commit instala la clave preparada y suma lo guardado al cajón (recordStored entra en la traza).
      const drawers = { writeDrawerFor: async () => assert.fail('el commit no elige cajón'), recordStored: async (_c, rows) => { trace.push(['recordStored', rows]); } };
      const service = ops.createCatalogOperations({ pool: { connect: async () => client }, authority, resolveAccess: async () => ({ maxBeats: null }), drawers });
      const response = await service.commitOperation({ userId: 'u1', era: 'era-1', epoch: '1', operationId: operation.operation_id });
      assert.equal(response.status, 200);
      assert.equal(response.operation.result.version, version);
      // Huella de la traza completa (texto SQL, parámetros, orden) y del JSON enviado. La cuota de IMPORT descuenta las copias guardadas (solo cambia esa sentencia).
      // La lectura de la operación siempre dice si es delegada, también con Cowork apagado (solo cambia esa sentencia, OP_SQL).
      // IMPORT añade una sola sentencia con el dueño: desde 0113 SELECT look_reach_due($1), todas las metas que ya cumple (antes
      // look_reach($1, 'FIRST_BEAT'), huella 97a6429f…; sin ella, 8ccca083…).
      // La instalación va dentro de un SAVEPOINT (un rechazo definitivo la deshace y termina la operación): se comprueba aparte de la huella.
      assert.deepEqual(trace.filter(([sql]) => /SAVEPOINT/.test(sql)), [['SAVEPOINT install', []]]);
      const installed = trace.filter(([sql]) => sql !== 'SAVEPOINT install');
      assert.equal(createHash('sha256').update(JSON.stringify([installed, response])).digest('hex'), golden);
    });
  }
});

test('random_id: entero firmado de 64 bits como texto, uniforme en todo el rango, con extremos exactos', () => {
  for (let i = 0; i < 2000; i++) assert.ok(transferRows.int64(transferRows.randomInt64String()), 'dentro del rango int64');
  const max = transferRows.randomInt64String(() => Buffer.from('7fffffffffffffff', 'hex'));
  const min = transferRows.randomInt64String(() => Buffer.from('8000000000000000', 'hex'));
  const neg1 = transferRows.randomInt64String(() => Buffer.from('ffffffffffffffff', 'hex'));
  assert.deepEqual([max, min, neg1], ['9223372036854775807', '-9223372036854775808', '-1']);
  assert.equal(transferRows.int64('9223372036854775808'), false); assert.equal(transferRows.int64('abc'), false); assert.equal(transferRows.int64(1), false);
  const sample = new Set(Array.from({ length: 500 }, () => transferRows.randomInt64String()));
  assert.equal(sample.size, 500, 'sin colisiones en 500 muestras');
  assert.ok([...sample].some((s) => s.startsWith('-')) && [...sample].some((s) => !s.startsWith('-')), 'ambos signos aparecen');
});

// Cada parte declara plainSize y su tamaño cifrado; cada slot trae su clave (keyId, clave en crudo, sha del claro).
const sha = (c) => c.repeat(64);
const keyOf = (slotKey, n = 1) => ({ slotKey, keyId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, key: Buffer.alloc(32, n).toString('base64url'), plainSha256: sha('b') });
const partOf = (slotKey, role, plainSize, extra = {}) => ({ slotKey, role, plainSize, size: cipherSizeOf(plainSize), sha256: sha('a'), ...extra });

test('validateIntent: IMPORT exige MASTER y name, REPLACE exige beatId + expectedVersion, PURGE → 400 PURGE_ROUTE (lo atiende catalog/purge.js desde T15), partes acotadas y sin duplicados; tamaños/hashes/roles estrictos', () => {
  const master = partOf('MASTER', 'MASTER', 984, { partKey: 'm0', partIndex: 0, filename: 'beat.mp3', mime: 'audio/mpeg' });
  const keys = [keyOf('MASTER', 1)];
  const ok = transferIntent.validateIntent({ kind: 'IMPORT', parts: [master, partOf('ARTWORK', 'ARTWORK', 10)], keys: [keyOf('MASTER', 1), keyOf('ARTWORK', 2)], metadata: { name: 'New beat', tags: ['trap'], bpm: '120' } });
  assert.deepEqual([ok.kind, ok.parts.length, ok.parts[1].partKey, ok.metadata.bpm, ok.beatId], ['IMPORT', 2, 'ARTWORK:0', '120', null]);
  assert.deepEqual([ok.parts[0].size, ok.parts[0].plainSize], [1000, 984]);
  // La clave en crudo se valida pero no entra en la intención (ni en su hash ni en intent_json).
  assert.deepEqual(ok.keys, [{ slotKey: 'ARTWORK', keyId: keyOf('ARTWORK', 2).keyId, plainSha256: sha('b') }, { slotKey: 'MASTER', keyId: keys[0].keyId, plainSha256: sha('b') }]);
  assert.equal(JSON.stringify(ok).includes(keys[0].key), false);
  const bad = (intent, reason) => assert.throws(() => transferIntent.validateIntent(intent), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === reason, reason);
  bad({ kind: 'MOVE' }, 'OPERATION_KIND');
  bad({ kind: 'IMPORT', parts: [], keys }, 'PARTS_EMPTY');
  bad({ kind: 'IMPORT', parts: Array.from({ length: 65 }, (_, i) => partOf(`FILES:${i}`, 'WAV', 1)) }, 'PARTS_TOO_MANY');
  bad({ kind: 'IMPORT', parts: [partOf('ARTWORK', 'ARTWORK', 1)], keys: [keyOf('ARTWORK')], metadata: { name: 'x' } }, 'IMPORT_REQUIRES_MASTER');
  bad({ kind: 'IMPORT', parts: [master], keys }, 'IMPORT_REQUIRES_NAME');
  // T5: la marca de invitado solo vale en un IMPORT y solo viaja cuando es cierta.
  const named = { kind: 'IMPORT', parts: [master], keys, metadata: { name: 'Guest beat' } };
  assert.equal(transferIntent.validateIntent({ ...named, guest: true }).guest, true);
  assert.equal('guest' in transferIntent.validateIntent({ ...named, guest: false }), false);
  assert.equal('guest' in transferIntent.validateIntent(named), false);
  bad({ ...named, guest: 'yes' }, 'GUEST');
  bad({ kind: 'REPLACE', parts: [master], keys, beatId: 'b1', expectedVersion: 3, guest: true }, 'GUEST');
  bad({ ...named, metadata: { name: 'x', tags: ['Bad;'] } }, 'METADATA');
  bad({ ...named, parts: [master, { ...master }] }, 'PART_KEY_DUPLICATE');
  bad({ ...named, parts: [master, { ...master, partKey: 'other' }] }, 'PART_SLOT_DUPLICATE');
  bad({ ...named, parts: [{ ...master, size: 0 }] }, 'PART_SIZE');
  bad({ ...named, parts: [{ ...master, sha256: 'zz' }] }, 'PART_SHA256');
  bad({ ...named, parts: [{ ...master, sha256: undefined }] }, 'PART_SHA256');
  bad({ ...named, parts: [{ ...master, role: 'WAV' }] }, 'ROLE_SLOT_MISMATCH');
  bad({ ...named, parts: [{ ...master, role: 'METADATA' }] }, 'ROLE');
  bad({ ...named, parts: [{ ...master, slotKey: 'METADATA' }] }, 'SLOT_KEY');
  // Tamaños BGE1: el cifrado es exactamente claro + 16 por trozo de 65.520 (catalog_bge1_cipher_size).
  bad({ ...named, parts: [{ ...master, plainSize: undefined }] }, 'PLAIN_SIZE');
  bad({ ...named, parts: [{ ...master, plainSize: 0 }] }, 'PLAIN_SIZE');
  bad({ ...named, parts: [{ ...master, size: 984 }] }, 'CIPHER_SIZE');
  bad({ ...named, parts: [{ ...master, size: 1001 }] }, 'CIPHER_SIZE');
  bad({ ...named, parts: [{ ...master, partIndex: 1 }] }, 'PART_INDEX_GAP');
  // Una clave por slot, keyId UUID en minúsculas y único, 32 bytes en base64url canónico, sha del claro obligatorio.
  bad({ ...named, keys: undefined }, 'KEYS');
  bad({ ...named, keys: [] }, 'KEYS');
  bad({ ...named, keys: [keys[0], keyOf('ARTWORK', 2)] }, 'KEYS');
  bad({ ...named, keys: [{ ...keys[0], slotKey: 'ARTWORK' }] }, 'KEYS');
  bad({ ...named, parts: [master, partOf('ARTWORK', 'ARTWORK', 10)], keys: [keys[0], keyOf('MASTER', 2)] }, 'KEYS');
  bad({ ...named, parts: [master, partOf('ARTWORK', 'ARTWORK', 10)], keys: [keys[0], { ...keyOf('ARTWORK', 2), keyId: keys[0].keyId }] }, 'KEY_ID');
  bad({ ...named, keys: [{ ...keys[0], keyId: '00000000-ABCD-4000-8000-000000000001' }] }, 'KEY_ID');
  bad({ ...named, keys: [{ ...keys[0], keyId: 'not-a-uuid' }] }, 'KEY_ID');
  bad({ ...named, keys: [{ ...keys[0], key: Buffer.alloc(16, 1).toString('base64url') }] }, 'KEY_BYTES');
  bad({ ...named, keys: [{ ...keys[0], key: Buffer.alloc(32, 1).toString('base64') + '=' }] }, 'KEY_BYTES');
  bad({ ...named, keys: [{ ...keys[0], plainSha256: undefined }] }, 'PLAIN_SHA256');
  bad({ kind: 'REPLACE', parts: [master], keys }, 'BEAT_ID');
  bad({ kind: 'REPLACE', parts: [master], keys, beatId: 'b1' }, 'EXPECTED_VERSION');
  const rep = transferIntent.validateIntent({ kind: 'REPLACE', parts: [master], keys, beatId: 'b1', expectedVersion: 3 });
  assert.deepEqual([rep.beatId, rep.expectedVersion, rep.metadata], ['b1', '3', null]);
  assert.throws(() => transferIntent.validateIntent({ kind: 'PURGE', parts: [master] }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'PURGE_ROUTE');
  assert.throws(() => transferIntent.validateIntent({ ...named, parts: [{ ...master, filename: 'x'.repeat(60000) }] }), (e) => e.code === 'PAYLOAD_TOO_LARGE' || e.detail.reason === 'PART_FILENAME');
  // Un archivo de varias partes: índices 0..n-1 por slot, cada parte con su tamaño cifrado.
  const multi = transferIntent.validateIntent({ ...named, parts: [partOf('MASTER', 'MASTER', 65_520, { partIndex: 0 }), partOf('MASTER', 'MASTER', 65_521, { partIndex: 1 })] });
  assert.deepEqual(multi.parts.map((p) => [p.partIndex, p.plainSize, p.size]), [[0, 65_520, 65_536], [1, 65_521, 65_553]]);
  const doc = beatProjection.nativeBeatDocument('b-1', { name: 'N', tags: ['a'], crop: null });
  assert.deepEqual(doc, { id: 'b-1', name: 'N', bpm: '', key: '', tags: ['a'], rating: 0, color: '', color2: '', image_crop: null });
});

test('backoff C8: exponencial con jitter, tope 15 min, Retry-After mayor manda; createCatalogOperations exige autoridad y resolver Access', () => {
  const fake = { pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) }, authority: { availability: async () => ({}), requireLibraryForMutation: async () => ({}) }, resolveAccess: async () => ({ maxBeats: null }) };
  const o = ops.createCatalogOperations(fake);
  assert.equal(o.backoffMs(0, 0, () => 1), 1000); assert.equal(o.backoffMs(0, 0, () => 0), 500);
  assert.equal(o.backoffMs(20, 0, () => 1), 15 * 60_000, 'tope 15 min');
  assert.equal(o.backoffMs(1, 60 * 60_000, () => 0), 60 * 60_000, 'FLOOD_WAIT / Retry-After mayor que el backoff manda');
  for (let a = 0; a < 12; a++) { const v = o.backoffMs(a, 0); assert.ok(v >= 500 && v <= 15 * 60_000); }
  assert.throws(() => ops.createCatalogOperations({ pool: fake.pool, authority: fake.authority }), /resolveAccess/);
  assert.throws(() => ops.createCatalogOperations({ pool: fake.pool, resolveAccess: fake.resolveAccess }), /authority/);
  assert.deepEqual(o.limits, { RESERVATION_TTL_MS: 900000, RESERVATION_MAX_MS: 86400000, JOB_LEASE_MS: 60000, JOB_CLAIM_MAX: 10, JOB_BACKOFF_MAX_MS: 900000, JOB_TRANSIENT_FAILURES_TO_BLOCK: 8, PARTS_MAX: 64 });
});

test('IMPORT/REPLACE: metadata.name de más de 50 caracteres → INPUT_INVALID (no se recorta); 50 se acepta tal cual', () => {
  const master = partOf('MASTER', 'MASTER', 10, { partKey: 'm0', partIndex: 0, filename: 'beat.mp3', mime: 'audio/mpeg' });
  const keys = [keyOf('MASTER')];
  assert.throws(() => transferIntent.validateIntent({ kind: 'IMPORT', parts: [master], keys, metadata: { name: 'ñ'.repeat(51) } }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'METADATA');
  const ok = transferIntent.validateIntent({ kind: 'IMPORT', parts: [master], keys, metadata: { name: 'ñ'.repeat(50) } });
  assert.equal(ok.metadata.name, 'ñ'.repeat(50));
});

function fakeJobFailure({ attempts = 8, status = 'RUNNING', kind = 'OPERATION_STEP', rejectOperation = false } = {}) {
  const lease = { owner: 'worker', generation: '1' };
  const initialJob = { attempts, user_id: 'u1', kind, operation_id: 'op1', state: 'LEASED' };
  let stored = {
    jobs: { job1: { ...initialJob }, job2: { ...initialJob } },
    operations: { 'u1/op1': status, 'u2/op1': 'RUNNING', 'u1/op2': 'RUNNING' },
    operationUpdates: 0,
  };
  let pending;
  const client = {
    async query(text, params) {
      const sql = plainSql(text);
      if (sql === 'BEGIN') { pending = structuredClone(stored); return { rows: [] }; }
      assert.ok(pending, 'las consultas de fallo se ejecutan dentro de la misma transacción');
      if (sql === 'COMMIT') { stored = pending; pending = null; return { rows: [] }; }
      if (sql === 'ROLLBACK') { pending = null; return { rows: [] }; }
      if (sql.startsWith('SELECT') && sql.includes('FROM catalog_jobs')) {
        const [jobId, owner, generation] = params;
        const job = pending.jobs[jobId];
        return { rows: job.state === 'LEASED' && owner === lease.owner && generation === lease.generation ? [job] : [] };
      }
      if (sql.startsWith('UPDATE catalog_jobs')) {
        const [jobId, state, , , owner, generation, unspent] = params;
        const job = pending.jobs[jobId];
        if (job.state !== 'LEASED' || owner !== lease.owner || generation !== lease.generation) return { rows: [] };
        job.state = state; job.attempts -= unspent;
        return { rows: [{ state, next_attempt_at: 'next' }] };
      }
      if (sql.startsWith('UPDATE catalog_operations')) {
        if (rejectOperation) throw new Error('fake operation write failure');
        const [userId, operationId] = params;
        const key = `${userId}/${operationId}`;
        const assigned = /SET status = '(\w+)'/.exec(sql)[1];
        const allowed = /status IN \(([^)]+)\)/.exec(sql)?.[1].match(/\w+/g);
        if (Object.hasOwn(pending.operations, key) && (!allowed || allowed.includes(pending.operations[key]))) {
          pending.operations[key] = assigned;
          pending.operationUpdates++;
        }
        return { rows: [] };
      }
      assert.fail(`consulta inesperada: ${sql}`);
    },
    release() { assert.equal(pending, null, 'la transacción terminó antes de liberar el cliente'); },
  };
  const authority = { availability: async () => ({}), requireLibraryForMutation: async () => ({}) };
  const service = ops.createCatalogOperations({ pool: { connect: async () => client }, authority, resolveAccess: async () => ({ maxBeats: null }) });
  return {
    fail: (jobId = 'job1', transient = true, more = {}) => service.failJob({ jobId, lease, transient, error: 'worker failure', ...more }),
    stored: () => stored,
  };
}

test('failJob: el octavo fallo bloquea job y operación del mismo usuario, una sola vez', async () => {
  const fake = fakeJobFailure();
  assert.equal((await fake.fail()).state, 'BLOCKED');
  assert.equal(fake.stored().jobs.job1.state, 'BLOCKED');
  assert.deepEqual(fake.stored().operations, { 'u1/op1': 'BLOCKED', 'u2/op1': 'RUNNING', 'u1/op2': 'RUNNING' });
  assert.equal((await fake.fail('job2')).state, 'BLOCKED');
  assert.equal(fake.stored().operations['u1/op1'], 'BLOCKED');
  assert.equal(fake.stored().operationUpdates, 1);
  await assert.rejects(fake.fail(), { code: 'LEASE_FENCED', status: 409 });
});

test('failJob: un fallo permanente bloquea inmediatamente una operación QUEUED', async () => {
  const fake = fakeJobFailure({ attempts: 1, status: 'QUEUED' });
  assert.equal((await fake.fail('job1', false)).state, 'BLOCKED');
  assert.equal(fake.stored().operations['u1/op1'], 'BLOCKED');
});

test('failJob: los estados que no admiten BLOCKED se conservan', async () => {
  for (const status of ['COMPLETED', 'PARTIAL', 'CANCELLED', 'CONFLICT', 'CANCELLING']) {
    const fake = fakeJobFailure({ status });
    assert.equal((await fake.fail()).state, 'BLOCKED');
    assert.equal(fake.stored().operations['u1/op1'], status);
    assert.equal(fake.stored().operationUpdates, 0);
  }
});

test('failJob: el séptimo fallo transitorio reencola el job y conserva la operación', async () => {
  const fake = fakeJobFailure({ attempts: 7 });
  assert.equal((await fake.fail()).state, 'QUEUED');
  assert.equal(fake.stored().jobs.job1.state, 'QUEUED');
  assert.equal(fake.stored().operations['u1/op1'], 'RUNNING');
});

test('failJob: esperar turno devuelve el intento y nunca bloquea', async () => {
  const fake = fakeJobFailure({ attempts: 8 });
  const waited = await fake.fail('job1', true, { waited: true });
  assert.deepEqual([waited.state, waited.delayMs, fake.stored().jobs.job1.attempts], ['QUEUED', 0, 7]);
  assert.equal(fake.stored().operations['u1/op1'], 'RUNNING');
});

test('failJob: otros tipos de job no bloquean operaciones masivas aunque coincida el ID', async () => {
  const fake = fakeJobFailure({ kind: 'TRANSFER_COMMIT' });
  assert.equal((await fake.fail()).state, 'BLOCKED');
  assert.equal(fake.stored().operations['u1/op1'], 'RUNNING');
});

test('failJob: un fallo al marcar la operación revierte también la escritura del job', async () => {
  const fake = fakeJobFailure({ rejectOperation: true });
  await assert.rejects(fake.fail(), { code: 'CATALOG_UNAVAILABLE' });
  assert.equal(fake.stored().jobs.job1.state, 'LEASED');
  assert.equal(fake.stored().operations['u1/op1'], 'RUNNING');
});

// ---------- transferencias de un colaborador (Cowork) con PostgreSQL simulado ----------
const GRANT = '00000000-0000-4000-8000-0000000000aa';
// Biblioteca del dueño `owner`, colaborador `guest`, operación delegada `top-1` sobre el beat `b1`. `open` = el permiso sigue vigente.
function coworkLab({ open = true, operation = {}, parts = [{}], rows = [], config = { historyEnabled: true, coworkEnabled: true } } = {}) {
  const trace = [];
  const op = { operation_id: 'top-1', kind: 'REPLACE', status: 'READY', beat_id: 'b1', generation_id: 'g1', authority_epoch: '1', authority_era: 'era-1',
    expected_version: '1', intent_json: JSON.stringify({ metadata: null }), chat_id: '-1', delegated: true, ...operation };
  const partRows = parts.map((p) => ({ part_key: 'm', slot_key: 'MASTER', role: 'MASTER', part_index: 0, dispatch_state: 'VERIFIED', declared_size: '26', verified_size: '26', plain_size: '10',
    chat_id: '-1', sender_id: 'Bot20', provider_message_id: '2', provider_document_id: '2', receipt_hash: null, ...p }));
  const table = [
    ...rows,
    [/FROM catalog_transfer_operations o/, [op]],
    [/count\(\*\)::int AS n FROM catalog_operation_parts/, [{ n: partRows.filter((p) => p.dispatch_state !== 'VERIFIED').length }]],
    [/FROM catalog_operation_parts/, partRows],
    [/FROM catalog_jobs WHERE job_id/, [{ state: 'LEASED', lease_owner: 'w', g: '1' }]],
    [/RETURNING key_id/, partRows.map(() => ({ key_id: 'k1' }))],
    [/SELECT state, version::text/, [{ state: 'ACTIVE', version: '1' }]],
    [/SELECT legacy_json FROM catalog_beats/, [{ legacy_json: '{"name":"Old","tags":[],"image_crop":{"x":0,"y":0,"w":1,"h":1,"unit":"ratio"}}' }]],
    [/WITH snapshots AS/, [{ history_id: 'h1' }]],
    [/RETURNING version::text AS v/, [{ v: '2' }]],
    [/RETURNING revision::text/, [{ revision: '8' }]],
    [/max\(event_seq\)/, [{ seq: '2' }]],
  ];
  const client = { async query(text, args = []) {
    const sql = plainSql(text);
    trace.push([sql, args]);
    const status = /^UPDATE catalog_transfer_operations SET status = '([A-Z]+)'/.exec(sql);
    if (status) { op.status = status[1]; if (status[1] === 'COMMITTED') op.result_json = args[2]; return { rows: [{ operation_id: op.operation_id }] }; }
    return { rows: table.find(([pattern]) => pattern.test(sql))?.[1] ?? [] };
  }, release() {} };
  const pool = { connect: async () => client, async query(text) {
    const sql = plainSql(text);
    if (/FROM catalog_cowork WHERE grant_id/.test(sql)) return { rows: [{ user_id: 'owner' }] };
    if (/FROM catalog_cowork_operations/.test(sql)) return { rows: [{ beat_id: 'b1', grant_version: '2' }] };
    return { rows: [] };
  } };
  const door = { grantId: GRANT, grantVersion: '2', generationId: 'g1', doorId: 'd1', ownerId: 'owner', kind: 'COWORK', mode: 'RESTRICTED', state: 'ACTIVE', startsAt: null, expiresAt: null,
    friendMatch: true, coversBeat: true, memberMatch: true, tokenMatch: false };
  const cowork = {
    lockUsers: async (_c, a, b) => { trace.push(['lockUsers', [a, b]]); },
    doorStore: { loadFacts: async (_c, q) => { trace.push(['loadFacts', q]); return open ? { beat: { ownerId: 'owner', state: 'ACTIVE', profileVisible: false }, doors: [door] } : { beat: null, doors: [] }; } },
  };
  const authority = { availability: async () => {}, requireLibraryForMutation: async (_c, h) => { trace.push(['library', h.userId]); return { migration_state: 'IDLE', generation_id: 'g1', authority_epoch: '1', authority_era: 'era-1' }; } };
  const drawers = { writeDrawerFor: async () => ({ chatId: '-1' }), recordStored: async (_c, stored) => { trace.push(['recordStored', stored]); } };
  const service = ops.createCatalogOperations({ pool, authority, catalogConfig: config, cowork, resolveAccess: async () => ({ maxBeats: null }), drawers });
  const sql = (pattern) => trace.filter(([s]) => pattern.test(s));
  const at = (pattern) => trace.findIndex(([s]) => pattern.test(s));
  return { service, trace, op, sql, at, h: { userId: 'guest', grantId: GRANT, era: 'era-1', epoch: '1', operationId: 'top-1' } };
}

test('S8 Cowork apagado: sin API de colaborador; metadata.artwork solo vale con historial y en REPLACE', () => {
  const base = { pool: { connect: async () => assert.fail('sin SQL') }, authority: { requireLibraryForMutation() {} }, resolveAccess: async () => ({}) };
  const deps = { doorStore: {}, lockUsers() {} };
  const on = { historyEnabled: true, coworkEnabled: true };
  for (const extra of [{}, { cowork: deps }, { catalogConfig: { ...on, coworkEnabled: false }, cowork: deps }, { catalogConfig: { ...on, historyEnabled: false }, cowork: deps }, { catalogConfig: on }]) {
    assert.equal(ops.createCatalogOperations({ ...base, ...extra }).cowork, null, JSON.stringify(extra.catalogConfig || null));
  }
  assert.deepEqual(Object.keys(ops.createCatalogOperations({ ...base, catalogConfig: on, cowork: deps }).cowork).sort(),
    ['asCollaborator', 'cancelOperation', 'commitOperation', 'createOperation', 'dispatchInTx', 'getOperation', 'putReceiptInTx']);
  const replace = (metadata, parts = [partOf('MASTER', 'MASTER', 984)]) => ({ kind: 'REPLACE', beatId: 'b1', expectedVersion: '1', parts, keys: parts.map((p, i) => keyOf(p.slotKey, i + 1)), metadata });
  const invalid = (fn, reason) => assert.throws(fn, (e) => e.code === 'INPUT_INVALID' && e.detail.reason === reason, reason);
  invalid(() => transferIntent.validateIntent(replace({ artwork: null })), 'METADATA'); // sin Cowork
  assert.deepEqual(transferIntent.validateIntent(replace({ artwork: null, name: 'N' }), { artworkRemoval: true }).metadata, { artwork: null, name: 'N' });
  invalid(() => transferIntent.validateIntent(replace({ artwork: null, crop: { x: 0, y: 0, w: 1, h: 1, unit: 'ratio' } }), { artworkRemoval: true }), 'ARTWORK_REMOVED_AND_SET');
  invalid(() => transferIntent.validateIntent(replace({ artwork: null }, [partOf('MASTER', 'MASTER', 984), partOf('ARTWORK', 'ARTWORK', 10)]), { artworkRemoval: true }), 'ARTWORK_REMOVED_AND_SET');
  invalid(() => transferIntent.validateIntent({ ...replace({ artwork: null, name: 'N' }), kind: 'IMPORT' }, { artworkRemoval: true }), 'METADATA');
});

test('S8 el colaborador instala en la biblioteca del dueño: permiso comprobado antes de tocar la operación, autor en el historial, portada retirada y reemplazo en la misma versión', async () => {
  const lab = coworkLab({ operation: { intent_json: JSON.stringify({ metadata: { name: 'New', artwork: null } }) },
    rows: [[/slot_key = 'ARTWORK'/, [{ file_id: 'f-art' }]], [/slot_key = \$4/, [{ file_id: 'f-old' }]]] });
  const r = await lab.service.cowork.commitOperation(lab.h);
  assert.deepEqual([r.status, r.operation.result.version, lab.op.status], [200, '2', 'COMMITTED']);
  assert.deepEqual(lab.trace.filter(([s]) => ['library', 'lockUsers'].includes(s)), [['library', 'owner'], ['lockUsers', ['owner', 'guest']]]);
  const facts = lab.trace.find(([s]) => s === 'loadFacts')[1];
  assert.deepEqual([facts.ownerId, facts.viewerId, facts.grantId, facts.beatId], ['owner', 'guest', GRANT, 'b1']);
  // La marca que exige el trigger de 0091 se pone tras autorizar y antes del primer cambio; la barrera de mensajes, antes del historial.
  assert.ok(lab.at(/^loadFacts$/) < lab.at(/set_config\('beatgaler\.cowork_operation'/));
  assert.ok(lab.at(/set_config\('beatgaler\.cowork_operation'/) < lab.at(/^UPDATE catalog_transfer_operations/));
  assert.ok(lab.at(/catalog_lock_message/) > 0 && lab.at(/catalog_lock_message/) < lab.at(/WITH snapshots AS/));
  const archive = lab.sql(/WITH snapshots AS/)[0][1];
  assert.deepEqual([archive[0], archive[3], archive[4], archive[5]], ['owner', 'REPLACE', 'guest', 'top-1']);
  assert.deepEqual(JSON.parse(archive[2])[0].changed, { fields: ['name', 'crop'], slots: ['ARTWORK', 'MASTER'] });
  assert.ok(lab.at(/WITH snapshots AS/) < lab.at(/^DELETE FROM catalog_current_files/));
  assert.deepEqual(lab.sql(/SET status = 'RETIRED'/).map(([, a]) => a[2]), ['f-art', 'f-old']);
  const bump = lab.sql(/RETURNING version::text AS v/)[0];
  assert.ok(bump[0].includes('has_artwork = $4 ') && bump[1][3] === false);
  assert.deepEqual(JSON.parse(lab.sql(/^INSERT INTO catalog_events/)[0][1].at(-1)), { artworkUnlinked: 'f-art', kind: 'REPLACE', slots: ['MASTER'] });
  assert.equal(lab.trace.filter(([s]) => s === 'recordStored').length, 1); // el almacenamiento cuenta una vez, en el cajón de la operación del dueño
  assert.equal(lab.trace.at(-1)[0], 'COMMIT');
  // Sin portada vigente la marca no retira nada, y sin más metadatos no se reescriben.
  const none = coworkLab({ operation: { intent_json: JSON.stringify({ metadata: { artwork: null } }) } });
  await none.service.cowork.commitOperation(none.h);
  assert.equal(none.sql(/^DELETE FROM catalog_current_files/).length, 0);
  assert.ok(none.sql(/RETURNING version::text AS v/)[0][0].includes('has_artwork = has_artwork OR $4'));
  assert.deepEqual(JSON.parse(none.sql(/WITH snapshots AS/)[0][1][2])[0].changed, { fields: [], slots: ['MASTER'] });
});

test('S8 permiso retirado: la operación se cierra sin publicar, lo que pudo enviarse va a reconciliación (sin reenvío) y el dueño no puede avanzarla', async () => {
  const sent = [/c\.status <> 'FAILED'/, [{ part_key: 'm', dispatch_state: 'DISPATCHED' }, { part_key: 'w', dispatch_state: 'RECEIPT' }]];
  for (const call of ['commitOperation', 'getOperation', 'cancelOperation']) {
    const lab = coworkLab({ open: false, operation: { status: 'TRANSFERRING' }, rows: [sent] });
    await assert.rejects(lab.service.cowork[call](lab.h), (e) => e.code === 'NOT_FOUND' && e.status === 404, call);
    assert.equal(lab.op.status, 'FAILED');
    assert.deepEqual(lab.sql(/^UPDATE catalog_transfer_operations/).map(([s]) => /status = '([A-Z]+)'/.exec(s)[1]), ['FAILED']);
    assert.deepEqual(lab.sql(/^INSERT INTO catalog_jobs/).map(([, a]) => [a[1], a[2], a[3], a[4]]), [['owner', 'TRANSFER_RECONCILE', 'top-1', '{"partKey":"m"}']]);
    assert.equal(lab.trace.at(-1)[0], 'COMMIT'); // el cierre queda escrito aunque la respuesta sea 404
    assert.equal(lab.sql(/WITH snapshots AS|catalog_current_files|catalog_file_versions/).length, 0);
  }
  // Un permiso que no es del actor: 404 sin abrir la biblioteca del dueño.
  const lab = coworkLab();
  await assert.rejects(lab.service.cowork.commitOperation({ ...lab.h, grantId: 'nope' }), { code: 'NOT_FOUND' });
  assert.equal(lab.trace.length, 0);
  // El dueño (o cualquier llamada sin colaborador) no instala, cancela, despacha ni pone recibos en una operación delegada.
  const owner = { userId: 'owner', era: 'era-1', epoch: '1', operationId: 'top-1' };
  for (const [call, extra] of [['commitOperation', {}], ['cancelOperation', {}], ['markDispatched', { partKey: 'm' }], ['putReceipt', { partKey: 'm', receipt: { messageId: 5, size: 26 } }]]) {
    const mine = coworkLab();
    await assert.rejects(mine.service[call]({ ...owner, ...extra }), { code: 'NOT_FOUND' }, call);
    assert.equal(mine.sql(/^UPDATE|^INSERT|^DELETE|set_config/).length, 0, call);
    assert.equal(mine.trace.at(-1)[0], 'ROLLBACK');
  }
});

test('S9 Cowork apagado con operaciones delegadas en vuelo: el dueño las cierra (FAILED, COWORK_CLOSED) en vez de chocar con el trigger, y el worker reconcilia', async () => {
  const off = { historyEnabled: true, coworkEnabled: false };
  const owner = { userId: 'owner', era: 'era-1', epoch: '1', operationId: 'top-1' };
  const sent = [/c\.status <> 'FAILED'/, [{ part_key: 'm', dispatch_state: 'DISPATCHED' }, { part_key: 'w', dispatch_state: 'RECEIPT' }]];
  // Cancelar: cierra con la marca de 0091 puesta antes del UPDATE; lo que pudo enviarse va a reconciliación y el cierre se confirma.
  const cancel = coworkLab({ config: off, operation: { status: 'TRANSFERRING' }, rows: [sent] });
  assert.equal(cancel.service.cowork, null);
  const dto = await cancel.service.cancelOperation(owner);
  assert.equal(cancel.op.status, 'FAILED');
  assert.equal(dto.changed, true);
  assert.ok(cancel.at(/set_config\('beatgaler\.cowork_operation'/) >= 0);
  assert.ok(cancel.at(/set_config\('beatgaler\.cowork_operation'/) < cancel.at(/^UPDATE catalog_transfer_operations/));
  assert.match(cancel.sql(/^UPDATE catalog_transfer_operations/)[0][0], /last_error = 'COWORK_CLOSED'/);
  assert.deepEqual(cancel.sql(/^INSERT INTO catalog_jobs/).map(([, a]) => [a[1], a[2], a[3], a[4]]), [['owner', 'TRANSFER_RECONCILE', 'top-1', '{"partKey":"m"}']]);
  assert.equal(cancel.trace.at(-1)[0], 'COMMIT');
  // Una ya cerrada no cambia ni vuelve a escribir.
  const done = coworkLab({ config: off, operation: { status: 'FAILED' } });
  assert.equal((await done.service.cancelOperation(owner)).changed, false);
  assert.equal(done.sql(/^UPDATE|^INSERT/).length, 0);
  // Confirmar (dueño o TRANSFER_COMMIT del worker): nunca instala; la operación queda FAILED y el 409 conserva el cierre.
  const commit = coworkLab({ config: off, operation: { status: 'READY' } });
  await assert.rejects(commit.service.commitOperation(owner), (e) => e.code === 'OPERATION_TRANSITION_INVALID' && e.status === 409 && e.detail.status === 'FAILED');
  assert.equal(commit.op.status, 'FAILED');
  assert.equal(commit.sql(/WITH snapshots AS|catalog_current_files|catalog_file_versions|catalog_lock_message|INSERT INTO catalog_events/).length, 0);
  assert.equal(commit.trace.at(-1)[0], 'COMMIT');
  // El worker, con lease, sigue registrando el recibo tardío de una operación cerrada (la marca de 0091 va antes de la escritura).
  const late = coworkLab({ config: off, operation: { status: 'FAILED' }, parts: [{ dispatch_state: 'DISPATCHED' }] });
  await late.service.putReceipt({ ...owner, partKey: 'm', receipt: { messageId: 5, documentId: '5', size: 26, chatId: '-1' }, lease: { jobId: 'j1', owner: 'w', generation: '1' } });
  assert.ok(late.at(/set_config/) >= 0 && late.at(/set_config/) < late.at(/^UPDATE catalog_operation_parts SET dispatch_state = 'RECEIPT'/));
  assert.equal(late.sql(/^UPDATE catalog_transfer_operations/).length, 0);
});

test('S8 worker: verifica y reconcilia una operación delegada solo con lease; un recibo tardío de una operación cerrada se registra sin reabrirla ni programar su commit', async () => {
  const lease = { jobId: 'j1', owner: 'w', generation: '1' };
  const receipt = { messageId: 5, documentId: '5', size: 26, chatId: '-1' };
  const late = coworkLab({ operation: { status: 'FAILED' }, parts: [{ dispatch_state: 'DISPATCHED' }] });
  await late.service.putReceipt({ userId: 'owner', era: 'era-1', epoch: '1', operationId: 'top-1', partKey: 'm', receipt, lease });
  assert.ok(late.at(/set_config/) > 0 && late.at(/set_config/) < late.at(/^UPDATE catalog_operation_parts SET dispatch_state = 'RECEIPT'/));
  assert.equal(late.sql(/^UPDATE catalog_transfer_operations/).length, 0);
  assert.equal(late.sql(/^INSERT INTO catalog_jobs/)[0][1][2], 'TRANSFER_VERIFY');
  const closed = coworkLab({ operation: { status: 'FAILED' }, parts: [{ dispatch_state: 'RECEIPT' }], rows: [[/count\(\*\)::int AS n FROM catalog_operation_parts/, [{ n: 0 }]]] });
  const evidence = { size: 26, documentId: '2', sha256: null };
  const v = await closed.service.recordVerification({ userId: 'owner', operationId: 'top-1', partKey: 'm', evidence, lease });
  assert.deepEqual([v.verified, v.ready], [true, false]);
  assert.ok(closed.at(/set_config/) > 0 && closed.at(/set_config/) < closed.at(/^UPDATE catalog_operation_parts SET dispatch_state = 'VERIFIED'/));
  assert.equal(closed.sql(/^UPDATE catalog_transfer_operations/).length, 0);
  await assert.rejects(coworkLab({ parts: [{ dispatch_state: 'RECEIPT' }] }).service.recordVerification({ userId: 'owner', operationId: 'top-1', partKey: 'm', evidence }), { code: 'NOT_FOUND' });
  // Una operación delegada abierta sigue el camino normal: verificada entera → READY y commit programado por el worker.
  const live = coworkLab({ operation: { status: 'VERIFYING' }, parts: [{ dispatch_state: 'RECEIPT' }], rows: [[/count\(\*\)::int AS n FROM catalog_operation_parts/, [{ n: 0 }]]] });
  assert.equal((await live.service.recordVerification({ userId: 'owner', operationId: 'top-1', partKey: 'm', evidence, lease })).ready, true);
  assert.equal(live.op.status, 'READY');
});
