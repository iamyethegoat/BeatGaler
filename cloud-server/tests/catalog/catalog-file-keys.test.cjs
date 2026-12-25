'use strict';
// Ola 2 — Unidad sin DB: claves de archivo BGE1 (envolver/desenvolver con el anillo del servidor), errores sin clave, tamaños BGE1,
// propósito por slot y la creación de operaciones (clave envuelta antes de la transacción, nunca en claro en SQL ni en logs). Sin red.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fk = require('../../catalog/file-keys.js');
const ops = require('../../catalog/operations.js');
const transferRows = require('../../catalog/transfer-rows.js');
const { validateSlot } = require('../../catalog/media.js');
const { testKeyring, testFileKeys, TEST_KEK } = require('../helpers/catalog-file-keys.cjs');
const { plainSql } = require('../helpers/plain-sql.cjs');

const KEY_ID = '0b8f7e1c-2d3a-4b5c-8d6e-7f8091a2b3c4';
const OWNER = 'u-owner';
const rawKey = () => crypto.createHash('sha256').update('raw-file-key').digest();
const RAW_B64 = rawKey().toString('base64url');

// Captura todo lo que se escribe por consola mientras corre `fn`.
async function captureConsole(fn) {
  const lines = []; const saved = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) { saved[m] = console[m]; console[m] = (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => (Buffer.isBuffer(v) ? v.toString('base64url') : v)))).join(' ')); }
  try { return { result: await fn().then((r) => ({ ok: r }), (e) => ({ error: e })), lines }; } finally { Object.assign(console, saved); }
}
const leaks = (value, secret) => JSON.stringify(value, (_k, v) => (Buffer.isBuffer(v) ? v.toString('base64url') : v instanceof Error ? { message: v.message, stack: v.stack, ...v } : v)).includes(secret);

test('envolver y desenvolver: ida y vuelta con el anillo del servidor; nonce nuevo cada vez; la envuelta no contiene la clave', () => {
  const keys = testFileKeys();
  const a = keys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: rawKey() });
  const b = keys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: rawKey() });
  assert.equal(a.kekVersion, 1);
  assert.notEqual(a.wrappedKey, b.wrappedKey, 'cada envoltura lleva su nonce');
  assert.equal(a.wrappedKey.includes(RAW_B64), false);
  assert.match(a.wrappedKey, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(keys.unwrapFileKey({ keyId: KEY_ID, ownerId: OWNER, ...a }), rawKey());
  assert.deepEqual(keys.unwrapFileKey({ keyId: KEY_ID, ownerId: OWNER, ...b }), rawKey());
  assert.throws(() => fk.createFileKeys({}), /keyring/);
  assert.throws(() => keys.wrapFileKey({ keyId: 'nope', ownerId: OWNER, raw: rawKey() }), (e) => e instanceof TypeError && !e.message.includes(RAW_B64));
  assert.throws(() => keys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: Buffer.alloc(16) }), TypeError);
});

test('la AAD ata la clave a key_id y dueño: otro key_id, otro dueño o bytes alterados → FILE_KEY_UNAVAILABLE sin detalle', () => {
  const keys = testFileKeys();
  const w = keys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: rawKey() });
  const unavailable = (args) => assert.throws(() => keys.unwrapFileKey(args), (e) => e.code === 'FILE_KEY_UNAVAILABLE' && e.status === 500 && Object.keys(e.detail).length === 0 && !leaks(e, RAW_B64) && !leaks(e, w.wrappedKey));
  unavailable({ keyId: '0b8f7e1c-2d3a-4b5c-8d6e-7f8091a2b3c5', ownerId: OWNER, ...w });
  unavailable({ keyId: KEY_ID, ownerId: 'u-other', ...w });
  const [nonce, ct] = w.wrappedKey.split('.');
  const flipped = Buffer.from(ct, 'base64url'); flipped[0] ^= 1;
  unavailable({ keyId: KEY_ID, ownerId: OWNER, wrappedKey: `${nonce}.${flipped.toString('base64url')}`, kekVersion: w.kekVersion });
  unavailable({ keyId: KEY_ID, ownerId: OWNER, wrappedKey: 'garbage', kekVersion: 1 });
  unavailable({ keyId: KEY_ID, ownerId: OWNER, wrappedKey: `${w.wrappedKey}.x`, kekVersion: 1 });
});

test('Ola 5 · retenciones: la clave del autor envuelta para el receptor solo se abre para él y por su motivo; la del dueño sigue siendo suya', () => {
  const keys = testFileKeys();
  const own = { keyId: KEY_ID, holder: null, ...keys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: rawKey() }) };
  assert.deepEqual(keys.unwrapKeyRow(own, { userId: OWNER }), rawKey());
  const held = keys.rewrapForHolder({ key: own, ownerId: OWNER, holderUserId: 'u-copy', reason: 'SAVED' });
  assert.equal(held.wrappedKey.includes(RAW_B64), false);
  assert.notEqual(held.wrappedKey, own.wrappedKey);
  const hold = { keyId: KEY_ID, holder: { userId: 'u-copy', reason: 'SAVED' }, ...held };
  assert.deepEqual(keys.unwrapKeyRow(hold, { userId: 'u-copy' }), rawKey());
  const unavailable = (fn) => assert.throws(fn, (e) => e.code === 'FILE_KEY_UNAVAILABLE' && Object.keys(e.detail).length === 0 && !leaks(e, RAW_B64));
  unavailable(() => keys.unwrapKeyRow(hold, { userId: OWNER })); // el autor no abre la retención de otro
  unavailable(() => keys.unwrapKeyRow(hold, { userId: 'u-third' }));
  unavailable(() => keys.unwrapKeyRow({ ...hold, holder: { userId: 'u-copy', reason: 'PURCHASED' } }, { userId: 'u-copy' })); // el motivo va en la AAD
  unavailable(() => keys.unwrapKeyRow({ ...hold, holder: null }, { userId: 'u-copy' })); // no se hace pasar por clave propia
  unavailable(() => keys.unwrapKeyRow(own, { userId: 'u-copy' }));
  unavailable(() => keys.rewrapForHolder({ key: own, ownerId: 'u-copy', holderUserId: 'u-third', reason: 'SAVED' }));
  assert.throws(() => keys.rewrapForHolder({ key: own, ownerId: OWNER, holderUserId: OWNER, reason: 'SAVED' }), TypeError);
  assert.throws(() => keys.rewrapForHolder({ key: own, ownerId: OWNER, holderUserId: 'u-copy', reason: 'GIFT' }), TypeError);
});

test('restore en otro servidor (anillo sin esa versión de KEK) → la clave no está disponible; con la versión antigua conservada, sí', () => {
  const w = testFileKeys().wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: rawKey() });
  const otherServer = testFileKeys(testKeyring({ 2: crypto.createHash('sha256').update('other-kek').digest() }, 2));
  assert.throws(() => otherServer.unwrapFileKey({ keyId: KEY_ID, ownerId: OWNER, ...w }), (e) => e.code === 'FILE_KEY_UNAVAILABLE' && !leaks(e, RAW_B64));
  const sameKekOtherVersion = testFileKeys(testKeyring({ 2: TEST_KEK }, 2));
  assert.throws(() => sameKekOtherVersion.unwrapFileKey({ keyId: KEY_ID, ownerId: OWNER, ...w }), { code: 'FILE_KEY_UNAVAILABLE' });
  const rotated = testFileKeys(testKeyring({ 1: TEST_KEK, 2: crypto.createHash('sha256').update('new-kek').digest() }, 2));
  assert.deepEqual(rotated.unwrapFileKey({ keyId: KEY_ID, ownerId: OWNER, ...w }), rawKey(), 'rotar la KEK conserva las versiones antiguas');
  assert.equal(rotated.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: rawKey() }).kekVersion, 2);
});

test('decodeRawKey: solo 32 bytes en base64url canónico; cipherSizeOf replica catalog_bge1_cipher_size', () => {
  assert.deepEqual(fk.decodeRawKey(RAW_B64), rawKey());
  for (const bad of [undefined, null, 42, '', RAW_B64.slice(1), `${RAW_B64}=`, rawKey().toString('base64'), Buffer.alloc(31).toString('base64url'), Buffer.alloc(33).toString('base64url')]) {
    assert.equal(fk.decodeRawKey(bad), null, String(bad));
  }
  // Último carácter no canónico (los 2 bits sobrantes distintos de cero): decodifica a los mismos bytes, pero no es la forma canónica → no vale.
  const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const sibling = RAW_B64.slice(0, -1) + B64U[B64U.indexOf(RAW_B64.at(-1)) + 1];
  assert.ok(Buffer.from(sibling, 'base64url').equals(rawKey()));
  assert.equal(fk.decodeRawKey(sibling), null);
  // plain + 16 por trozo de 65.520 bytes en claro (cada trozo cifrado mide como máximo 65.536).
  const table = [[1, 17], [65_519, 65_535], [65_520, 65_536], [65_521, 65_553], [131_040, 131_072], [131_041, 131_089], [10_000_000, 10_000_000 + 16 * 153]];
  for (const [plain, cipher] of table) assert.equal(fk.cipherSizeOf(plain), cipher, String(plain));
  assert.equal(fk.keyAad(KEY_ID, OWNER), `bg-file-key:v1|${KEY_ID}|${OWNER}|BGE1`);
});

test('validateSlot: acepta solo slots conocidos', () => {
  assert.deepEqual(['MASTER', 'ARTWORK', 'PROJECT', 'FILES:0', 'FILES:12'].map(validateSlot), [true, true, true, true, true]);
  for (const bad of ['METADATA', 'FILES:x', '', undefined]) assert.throws(() => validateSlot(bad), TypeError);
});

test('sentencias de claves: el error no lleva texto de PostgreSQL; 23505 → KEY_ID_TAKEN; un slot sin clave preparada → FILE_KEY_MISSING', async () => {
  const pgError = Object.assign(new Error(`duplicate key value; wrapped ${RAW_B64}`), { code: '23505', constraint: 'catalog_operation_keys_key_id_key', detail: `Key (wrapped_key)=(${RAW_B64}) already exists.` });
  const failing = { async query(sql) { if (/^SELECT 1 FROM catalog_operation_keys/.test(sql)) return { rows: [] }; throw pgError; } };
  const keys = [{ slotKey: 'MASTER', keyId: KEY_ID, wrappedKey: 'w.x', kekVersion: 1, plainSha256: 'a'.repeat(64) }];
  await assert.rejects(fk.stageOperationKeys(failing, { userId: OWNER, operationId: 'op1', keys }), (e) => e.code === 'KEY_ID_TAKEN' && e.status === 409 && !leaks(e, RAW_B64));
  const otherError = Object.assign(new Error(`violates check; ${RAW_B64}`), { code: 'BGN04', detail: RAW_B64 });
  await assert.rejects(fk.stageOperationKeys({ async query(sql) { if (/^SELECT 1/.test(sql)) return { rows: [] }; throw otherError; } }, { userId: OWNER, operationId: 'op1', keys }),
    (e) => e.code === 'BGN04' && e.message === 'file key statement failed' && e.detail === undefined && !leaks(e, RAW_B64));
  await assert.rejects(fk.assertKeyIdsFree({ async query() { return { rows: [{ '?column?': 1 }] }; } }, [KEY_ID]), { code: 'KEY_ID_TAKEN' });
  await assert.rejects(fk.loadFileKey({ async query() { throw otherError; } }, { userId: OWNER, generationId: 'g', fileId: 'f' }), (e) => e.message === 'file key statement failed' && !leaks(e, RAW_B64));
  const files = [{ slotKey: 'MASTER', fileId: 'f1', beatId: 'b1' }, { slotKey: 'ARTWORK', fileId: 'f2', beatId: 'b1' }];
  await assert.rejects(fk.installKeysAtCommit({ async query() { return { rows: [{ key_id: KEY_ID }] }; } }, { userId: OWNER, operationId: 'op1', generationId: 'g', files }),
    (e) => e.code === 'FILE_KEY_MISSING' && e.detail.reason === 'NOT_STAGED');
});

// Doble de cliente para createOperation: responde lo mínimo y guarda cada sentencia con sus parámetros.
function fakeCreate({ replayHash = null } = {}) {
  const trace = [];
  const client = { async query(text, params = []) {
    const sql = plainSql(text);
    trace.push([sql, params]);
    if (/idempotency_key = \$2/.test(sql)) return { rows: replayHash ? [{ operation_id: 'top-1', request_hash: replayHash }] : [] };
    if (/active_count::int AS a/.test(sql)) return { rows: [{ a: 0, t: 0, p: 0, n: 0, copies: 0 }] };
    if (/FROM catalog_transfer_operations o WHERE/.test(sql)) return { rows: [{ operation_id: 'top-1', kind: 'IMPORT', status: 'PREPARED', intent_json: '{}' }] };
    return { rows: [] };
  }, release() {} };
  const authority = { availability: async () => {}, requireLibraryForMutation: async () => ({ migration_state: 'IDLE', generation_id: 'g1', authority_era: 'era', authority_epoch: '1' }) };
  const drawers = { writeDrawerFor: async () => ({ drawerId: 'dr-a', chatId: '-1009000000001', familyId: 'A' }), recordStored: async () => {} };
  return { trace, authority, drawers, pool: { connect: async () => client } };
}
const importIntent = (keyId = KEY_ID) => ({ kind: 'IMPORT', metadata: { name: 'Beat' },
  parts: [{ slotKey: 'MASTER', role: 'MASTER', plainSize: 1000, size: fk.cipherSizeOf(1000), sha256: 'c'.repeat(64) }],
  keys: [{ slotKey: 'MASTER', keyId, key: RAW_B64, plainSha256: 'd'.repeat(64) }] });

test('createOperation: sin anillo o sin cajones no crea nada (503); la clave se envuelve antes de la transacción y nunca llega en claro a SQL ni a logs', async () => {
  const f = fakeCreate();
  const base = { pool: f.pool, authority: f.authority, resolveAccess: async () => ({ maxBeats: null }) };
  const args = { userId: OWNER, era: 'era', epoch: '1', idempotencyKey: 'idem-1', intent: importIntent() };
  await assert.rejects(ops.createCatalogOperations({ ...base, drawers: f.drawers }).createOperation(args), (e) => e.code === 'FILE_KEY_UNAVAILABLE' && e.status === 503 && e.detail.reason === 'NO_KEYRING');
  await assert.rejects(ops.createCatalogOperations({ ...base, fileKeys: testFileKeys() }).createOperation(args), (e) => e.code === 'DRAWERS_NOT_READY' && e.status === 503);
  assert.equal(f.trace.length, 0, 'ninguna sentencia sin anillo ni cajones');

  const keys = testFileKeys();
  const service = ops.createCatalogOperations({ ...base, drawers: f.drawers, fileKeys: keys });
  const { result, lines } = await captureConsole(() => service.createOperation(args));
  assert.ok(result.ok, result.error && result.error.stack);
  assert.equal(lines.some((l) => l.includes(RAW_B64)), false, 'la clave no aparece en logs');
  assert.equal(f.trace.some(([sql, params]) => sql.includes(RAW_B64) || leaks(params, RAW_B64)), false, 'la clave no llega en claro a SQL');
  const op = f.trace.find(([sql]) => sql.startsWith('INSERT INTO catalog_transfer_operations'))[1];
  assert.equal(op[11], '-1009000000001', 'la operación va al cajón de escritura');
  assert.equal(op[12], transferRows.UNBOUND, 'D6: nace sin bot');
  assert.equal(JSON.parse(op[8]).keys[0].key, undefined, 'intent_json sin la clave');
  const part = f.trace.find(([sql]) => sql.startsWith('INSERT INTO catalog_operation_parts'))[1];
  assert.deepEqual([part[8], part[9], part[12], part[13]], [fk.cipherSizeOf(1000), 1000, transferRows.UNBOUND, '-1009000000001']);
  const staged = JSON.parse(f.trace.find(([sql]) => sql.startsWith('INSERT INTO catalog_operation_keys'))[1][2]);
  assert.equal(staged.length, 1);
  assert.deepEqual([staged[0].slot_key, staged[0].key_id, staged[0].kek_version, staged[0].plain_sha256], ['MASTER', KEY_ID, 1, 'd'.repeat(64)]);
  assert.deepEqual(keys.unwrapFileKey({ keyId: KEY_ID, ownerId: OWNER, wrappedKey: staged[0].wrapped_key, kekVersion: staged[0].kek_version }), rawKey());
  assert.equal(args.intent.keys[0].key, RAW_B64, 'la petición del llamador no se toca');

  // Repetición con la misma clave de idempotencia: misma intención → replay sin volver a preparar; otro keyId, otra clave u otro tamaño →
  // IDEMPOTENCY_MISMATCH.
  const hash = op[7];
  const g = fakeCreate({ replayHash: hash });
  const again = ops.createCatalogOperations({ ...base, pool: g.pool, authority: g.authority, drawers: g.drawers, fileKeys: keys });
  const replay = await again.createOperation(args);
  assert.equal(replay.replay, true);
  assert.equal(g.trace.some(([sql]) => /INSERT INTO catalog_operation_keys/.test(sql)), false);
  await assert.rejects(again.createOperation({ ...args, intent: importIntent('0b8f7e1c-2d3a-4b5c-8d6e-7f8091a2b3c9') }), { code: 'IDEMPOTENCY_MISMATCH' });
  const bigger = importIntent(); bigger.parts[0] = { ...bigger.parts[0], plainSize: 1001, size: fk.cipherSizeOf(1001) };
  await assert.rejects(again.createOperation({ ...args, intent: bigger }), { code: 'IDEMPOTENCY_MISMATCH' });
  const otherKey = importIntent(); otherKey.keys[0] = { ...otherKey.keys[0], key: crypto.randomBytes(32).toString('base64url') };
  await assert.rejects(again.createOperation({ ...args, intent: otherKey }), { code: 'IDEMPOTENCY_MISMATCH' }, 'el mismo keyId con otra clave no es una repetición');
  assert.equal(leaks(f.trace, crypto.createHash('sha256').update(rawKey()).digest('hex')), false, 'solo el hash de la petición resume la clave');
});
