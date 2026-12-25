'use strict';
// Intenciones, reservas y máquina de estados contra PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`).
// C: free con una plaza y dos imports = una sola reserva; tombstone; cancel/expire/renew races; downgrade; key reusada con otro
// body; reserva en conflicto; retry tras COMMITTED; recibo igual/distinto; commit 202 mientras falta verificación; callbacks viejos
// (lease fenced); contadores únicos; 0 bootstrap INDEX / 0 escrituras legacy; jobs claim/renew/complete/fail con fencing y backoff.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const operations = require('../../catalog/operations.js');
const transferRows = require('../../catalog/transfer-rows.js');
const queries = require('../../catalog/queries.js');
const fileKeysMod = require('../../catalog/file-keys.js');
const { DRAWER_CHAT, seedDrawer, testDrawers, testFileKeys, testKeyring, withTestKeys } = require('../helpers/catalog-file-keys.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();
const H = crypto.createHash('sha256').update('x').digest('hex');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function withDb(fn, { max = 8 } = {}) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
    await seedDrawer(pool);
    return await fn(pool, h);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool });
// `raw`: el servicio sin el doble de pruebas (las pruebas de claves mandan sus propias claves y atan el bot a mano).
function mk(pool, maxBeats = null, { catalogConfig, fileKeys = testFileKeys() } = {}) {
  const access = { maxBeats };
  const raw = operations.createCatalogOperations({ pool, catalogConfig, authority: auth(pool), resolveAccess: async () => ({ maxBeats: access.maxBeats }), drawers: testDrawers(), fileKeys });
  const q = queries.createCatalogQueries({ pool, authority: auth(pool), cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  return { ops: withTestKeys(raw), raw, q, access };
}
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch, generationId: ctx.generation_id, chatId: ctx.chat_id };
}
const master = (n = 1000) => ({ partKey: 'm0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, size: n, sha256: sha(`bytes-${n}`), filename: 'beat.mp3', mime: 'audio/mpeg' });
const importIntent = (name = 'New beat', extra = {}) => ({ kind: 'IMPORT', parts: [master()], metadata: { name, tags: ['trap'], bpm: '120' }, ...extra });
const libRow = async (pool, uid) => (await pool.query('SELECT revision::text AS revision, active_count::int AS active, trash_count::int AS trash, purging_count::int AS purging, pending_count::int AS pending FROM catalog_libraries WHERE user_id = $1', [uid])).rows[0];
async function legacyDigest(pool) {
  return (await pool.query(`SELECT md5(coalesce(string_agg(t, '|' ORDER BY t), '')) AS d FROM (
    SELECT 'Q' || user_id || index_message_id::text AS t FROM library_quota_state UNION ALL SELECT 'B' || user_id || beat_id FROM library_beats
    UNION ALL SELECT 'P' || vault_id || index_message_id::text FROM vault_index_pointers UNION ALL SELECT 'R' || user_id || beat_id FROM library_beat_reservations
    UNION ALL SELECT 'D' || id FROM direct_operations UNION ALL SELECT 'G' || id FROM garbage_journal) x`)).rows[0].d;
}
// Flujo completo del gateway simulado: despacho → recibo → verificación.
async function transfer(ops, hdr, op, { verify = true, messageBase = 5000 } = {}) {
  for (const [i, p] of op.parts.entries()) {
    await ops.markDispatched({ ...hdr, operationId: op.operationId, partKey: p.partKey });
    await ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: p.partKey, receipt: { messageId: messageBase + i, documentId: `${900000 + i}`, size: Number(p.declaredSize) } });
    if (verify) await ops.recordVerification({ userId: hdr.userId, operationId: op.operationId, partKey: p.partKey, evidence: { size: Number(p.declaredSize), sha256: p.declaredSha256, documentId: `${900000 + i}` } });
  }
}

test('IMPORT completo: PREPARED (reserva, pending+1, random_id persistido antes del envío) → despacho → recibo → verificación → READY → commit 200 instala beat/archivo/objeto; replay devuelve lo mismo; 0 escrituras legacy', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const { ops, q } = mk(pool, 20);
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  const legacyBefore = await legacyDigest(pool);
  const k = key();
  const op = await ops.createOperation({ ...hdr, idempotencyKey: k, intent: importIntent('Árbol') });
  assert.deepEqual([op.status, op.kind, op.created, op.parts.length, op.parts[0].dispatchState, op.reservation.state, op.progress], ['PREPARED', 'IMPORT', true, 1, 'PENDING', 'HELD', { total: 1, verified: 0, receipts: 0 }]);
  assert.match(op.beatId, /^b-[0-9a-f-]{36}$/, 'beat_id generado por el servidor, dentro del alcance Direct');
  assert.ok(!JSON.stringify(op).includes(lib.chatId) && !JSON.stringify(op).includes(DRAWER_CHAT), 'la respuesta no expone el chat');
  const part = (await pool.query('SELECT random_id, sender_id, chat_id, dispatch_state FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2', [lib.userId, op.operationId])).rows[0];
  assert.deepEqual([transferRows.int64(part.random_id), part.sender_id, part.chat_id, part.dispatch_state], [true, 'Bot20', DRAWER_CHAT, 'PENDING'], 'identidad de envío persistida antes del efecto (cajón de escritura)');
  assert.deepEqual(await libRow(pool, lib.userId), { revision: '1', active: 0, trash: 0, purging: 0, pending: 1 });
  // replay exacto → misma operación; misma clave con otro cuerpo → 409
  const again = await ops.createOperation({ ...hdr, idempotencyKey: k, intent: importIntent('Árbol') });
  assert.deepEqual([again.operationId, again.replay, (await libRow(pool, lib.userId)).pending], [op.operationId, true, 1]);
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: k, intent: importIntent('Otro') }), (e) => e.code === 'IDEMPOTENCY_MISMATCH' && e.status === 409);
  // commit antes de verificar → 202, nada instalado
  const early = await ops.commitOperation({ ...hdr, operationId: op.operationId });
  assert.deepEqual([early.status, early.operation.pending, early.operation.status], [202, ['m0'], 'PREPARED']);
  // despacho (el gateway) y recibo candidato: la operación pasa a VERIFYING; el mismo recibo es replay; uno distinto → conflicto
  const d = await ops.markDispatched({ ...hdr, operationId: op.operationId, partKey: 'm0' });
  assert.equal(d.randomId, part.random_id, 'el retry recupera la misma identidad');
  const r1 = await ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 777, documentId: '1234', size: 1000 } });
  assert.deepEqual([r1.status, r1.parts[0].dispatchState, r1.replay], ['VERIFYING', 'RECEIPT', false]);
  assert.equal((await ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 777, documentId: '1234', size: 1000 } })).replay, true);
  await assert.rejects(ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 778, size: 1000 } }), (e) => e.code === 'RECEIPT_CONFLICT');
  await assert.rejects(ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 777, size: 1000, chatId: '-999' } }), (e) => e.code === 'RECEIPT_CONFLICT', 'recibo de otro chat');
  assert.equal((await ops.commitOperation({ ...hdr, operationId: op.operationId })).status, 202, 'recibo ≠ verificación');
  assert.deepEqual((await pool.query(`SELECT job_id, user_id, kind, payload_json::jsonb AS payload FROM catalog_jobs
    WHERE operation_id = $1 ORDER BY job_id`, [op.operationId])).rows, [
    { job_id: `job-commit-${op.operationId}`, user_id: lib.userId, kind: 'TRANSFER_COMMIT', payload: { reason: 'CLIENT_COMMIT' } },
    { job_id: `job-verify-${op.operationId}-m0`, user_id: lib.userId, kind: 'TRANSFER_VERIFY', payload: { partKey: 'm0' } },
  ]);
  // verificación del proveedor independiente del recibo: tamaño o documento distinto → mismatch; sin documento → 400; correcta → READY
  await assert.rejects(ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 999, documentId: '1234' } }), (e) => e.code === 'VERIFICATION_MISMATCH');
  await assert.rejects(ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 1000, documentId: '4321' } }), (e) => e.code === 'VERIFICATION_MISMATCH', 'el recibo trae otro documento');
  await assert.rejects(ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 1000 } }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'EVIDENCE_DOCUMENT_ID');
  const v = await ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 1000, sha256: sha('bytes-1000'), documentId: '1234' } });
  assert.deepEqual([v.verified, v.ready], [true, true]);
  assert.equal((await ops.getOperation({ userId: lib.userId, operationId: op.operationId })).status, 'READY');
  const c = await ops.commitOperation({ ...hdr, operationId: op.operationId });
  assert.deepEqual([c.status, c.operation.status, c.operation.reservation.state, c.operation.result.version], [200, 'COMMITTED', 'CONSUMED', '1']);
  assert.deepEqual(await libRow(pool, lib.userId), { revision: '2', active: 1, trash: 0, purging: 0, pending: 0 }, 'contadores: una plaza consumida una vez');
  const installed = (await pool.query(`SELECT fv.status, fv.role, fv.size_bytes::text AS size, cf.slot_key, mo.status AS obj, mo.message_id::text AS mid, pl.reference_class, pl.verification_level
    FROM catalog_current_files cf JOIN catalog_file_versions fv USING (user_id, generation_id, file_id) JOIN catalog_part_locations pl USING (user_id, generation_id, file_id) JOIN catalog_media_objects mo ON mo.user_id = pl.user_id AND mo.object_id = pl.object_id
    WHERE cf.user_id = $1 AND cf.beat_id = $2`, [lib.userId, op.beatId])).rows;
  assert.deepEqual(installed, [{ status: 'VERIFIED', role: 'MASTER', size: '1000', slot_key: 'MASTER', obj: 'PRESENT', mid: '777', reference_class: 'KNOWN', verification_level: 'PROVIDER' }]);
  assert.deepEqual((await pool.query('SELECT chat_id, objects_count::int AS n, bytes_count::text AS b FROM transport_drawers')).rows, [{ chat_id: DRAWER_CHAT, n: 1, b: '1000' }], 'el commit suma al cajón');
  const page = await q.listBeats({ userId: lib.userId, query: { sort: 'manual' } });
  assert.deepEqual([page.items[0].id, page.items[0].name, page.items[0].playback !== null, page.totalLibrary], [op.beatId, 'Árbol', true, 1]);
  // retry tras COMMITTED: idéntico, sin segunda instalación ni contador
  const c2 = await ops.commitOperation({ ...hdr, operationId: op.operationId });
  assert.deepEqual([c2.status, c2.operation.replay, (await libRow(pool, lib.userId)).active], [200, true, 1]);
  await assert.rejects(ops.cancelOperation({ ...hdr, operationId: op.operationId }), (e) => e.code === 'OPERATION_TRANSITION_INVALID', 'cancel no revierte COMMITTED');
  const ev = (await pool.query('SELECT kind, beat_id, operation_id FROM catalog_events WHERE user_id = $1', [lib.userId])).rows;
  assert.deepEqual(ev, [{ kind: 'BEAT_PATCHED', beat_id: op.beatId, operation_id: op.operationId }]);
  assert.equal(await legacyDigest(pool), legacyBefore, '0 bootstrap INDEX / 0 escrituras en tablas legacy');
}));

test('Ola 2: la operación nace sin bot en el cajón; clave preparada inmutable; KEY_ID_TAKEN; el bot se ata en el ticket y queda fijado tras el envío; el commit instala la clave', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const keys = testFileKeys(); const { raw: ops } = mk(pool, 10, { fileKeys: keys });
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  const K1 = '3f2b1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d'; const RAW = crypto.randomBytes(32).toString('base64url');
  const intentOf = ({ keyId = K1, key = RAW, plainSize = 1000 } = {}) => ({ kind: 'IMPORT', metadata: { name: `Cifrado ${keyId.slice(0, 4)}` },
    parts: [{ partKey: 'm0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, plainSize, size: fileKeysMod.cipherSizeOf(plainSize), sha256: sha('cipher'), filename: 'beat.mp3', mime: 'audio/mpeg' }],
    keys: [{ slotKey: 'MASTER', keyId, key, plainSha256: sha('plain') }] });
  const k = key();
  const op = await ops.createOperation({ ...hdr, idempotencyKey: k, intent: intentOf() });
  assert.ok(!JSON.stringify(op).includes(RAW), 'la respuesta no lleva la clave');
  const row = (await pool.query('SELECT chat_id, sender_id, intent_json FROM catalog_transfer_operations WHERE operation_id = $1', [op.operationId])).rows[0];
  assert.deepEqual([row.chat_id, row.sender_id, row.intent_json.includes(RAW)], [DRAWER_CHAT, 'UNBOUND', false], 'D6: nace en el cajón y sin bot');
  const part0 = (await pool.query(`SELECT random_id, sender_id, chat_id, declared_size::text AS size, plain_size::text AS plain, catalog_bge1_cipher_size(plain_size)::text AS cipher
    FROM catalog_operation_parts WHERE operation_id = $1`, [op.operationId])).rows[0];
  assert.deepEqual([part0.sender_id, part0.chat_id, part0.plain, part0.size, part0.cipher], ['UNBOUND', DRAWER_CHAT, '1000', '1016', '1016'], 'plain_size coherente con catalog_bge1_cipher_size');
  const staged = (await pool.query('SELECT key_id::text AS key_id, scheme, wrapped_key, kek_version, plain_sha256 FROM catalog_operation_keys WHERE operation_id = $1', [op.operationId])).rows;
  assert.deepEqual(staged.map((s) => [s.key_id, s.scheme, s.kek_version, s.plain_sha256]), [[K1, 'BGE1', 1, sha('plain')]]);
  assert.equal(staged[0].wrapped_key.includes(RAW), false, 'en SQL solo la clave envuelta');
  assert.equal(keys.unwrapFileKey({ keyId: K1, ownerId: lib.userId, wrappedKey: staged[0].wrapped_key, kekVersion: staged[0].kek_version }).toString('base64url'), RAW);
  // Clave inmutable por operación: la fila no cambia (BGN04), la repetición idempotente no la vuelve a preparar y otra clave con la misma
  // clave de idempotencia es otra petición.
  await assert.rejects(pool.query("UPDATE catalog_operation_keys SET kek_version = 2 WHERE operation_id = $1", [op.operationId]), (e) => e.code === 'BGN04');
  const replay = await ops.createOperation({ ...hdr, idempotencyKey: k, intent: intentOf() });
  assert.deepEqual([replay.operationId, replay.replay], [op.operationId, true]);
  assert.equal((await pool.query('SELECT wrapped_key FROM catalog_operation_keys WHERE operation_id = $1', [op.operationId])).rows[0].wrapped_key, staged[0].wrapped_key);
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: k, intent: intentOf({ keyId: '3f2b1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0e' }) }), (e) => e.code === 'IDEMPOTENCY_MISMATCH');
  // El hash de la petición incluye sha256(clave); el mismo keyId con otra clave es otra petición y la clave preparada sigue siendo la primera.
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: k, intent: intentOf({ key: crypto.randomBytes(32).toString('base64url') }) }), (e) => e.code === 'IDEMPOTENCY_MISMATCH');
  assert.equal((await pool.query('SELECT wrapped_key FROM catalog_operation_keys WHERE operation_id = $1', [op.operationId])).rows[0].wrapped_key, staged[0].wrapped_key);
  // KEY_ID_TAKEN: un keyId no se reutiliza en otra operación; nada se crea.
  const before = await libRow(pool, lib.userId);
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: key(), intent: intentOf() }), (e) => e.code === 'KEY_ID_TAKEN' && e.status === 409 && !JSON.stringify(e).includes(RAW));
  assert.deepEqual(await libRow(pool, lib.userId), before);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_transfer_operations WHERE user_id = $1', [lib.userId])).rows[0].n, 1);
  // Sin bot no hay despacho; el ticket ata el bot (random_id nuevo: nada se había enviado); tras el envío el bot queda fijado.
  await assert.rejects(ops.markDispatched({ ...hdr, operationId: op.operationId, partKey: 'm0' }), (e) => e.code === 'PART_STATE_CONFLICT');
  await assert.rejects(ops.bindSender({ ...hdr, operationId: op.operationId, partKey: 'm0', senderId: 'UNBOUND' }), (e) => e.code === 'INPUT_INVALID');
  const bound = await ops.bindSender({ ...hdr, operationId: op.operationId, partKey: 'm0', senderId: 'Bot20' });
  assert.equal(bound.changed, true);
  assert.notEqual(bound.randomId, part0.random_id, 'otra identidad de envío con otro bot');
  assert.equal((await ops.bindSender({ ...hdr, operationId: op.operationId, partKey: 'm0', senderId: 'Bot20' })).changed, false);
  const d = await ops.markDispatched({ ...hdr, operationId: op.operationId, partKey: 'm0' });
  assert.equal(d.randomId, bound.randomId);
  await assert.rejects(ops.bindSender({ ...hdr, operationId: op.operationId, partKey: 'm0', senderId: 'Bot21' }), (e) => e.code === 'PART_SENDER_PINNED' && e.detail.botId === 'Bot20');
  // Recibo: si el bot tiene identidad de Telegram, el remitente del recibo debe ser ese bot.
  await pool.query("UPDATE transport_bots SET telegram_user_id = '7770001' WHERE id = 'Bot20'");
  await assert.rejects(ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 31, size: 1016, senderId: '1234' } }), (e) => e.code === 'RECEIPT_CONFLICT');
  await ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 31, size: 1016, senderId: '7770001' } });
  await ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 1016, sha256: sha('cipher'), documentId: '8080' } });
  assert.equal((await pool.query('SELECT provider_document_id FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2', [lib.userId, op.operationId])).rows[0].provider_document_id, '8080', 'un recibo sin documento toma el del proveedor');
  const c = await ops.commitOperation({ ...hdr, operationId: op.operationId });
  assert.equal(c.status, 200);
  const fileId = c.operation.result.installed[0].fileId;
  assert.equal(fileId, `f-${op.operationId.slice(4)}-MASTER`, 'el id del archivo lleva el uuid entero de la operación (no 8 hex)');
  const fileKey = await fileKeysMod.loadFileKey(pool, { userId: lib.userId, generationId: lib.generationId, fileId });
  assert.deepEqual([fileKey.keyId, fileKey.state, fileKey.plainSha256, fileKey.wrappedKey, fileKey.kekVersion], [K1, 'ACTIVE', sha('plain'), staged[0].wrapped_key, 1], 'la clave preparada se instala tal cual');
  assert.equal((await pool.query('SELECT beat_id FROM catalog_file_keys WHERE key_id = $1', [K1])).rows[0].beat_id, op.beatId);
  const fp = (await pool.query('SELECT size_bytes::text AS size, plain_size::text AS plain, size_bytes = catalog_bge1_cipher_size(plain_size) AS coherent FROM catalog_file_parts WHERE user_id = $1 AND file_id = $2', [lib.userId, fileId])).rows;
  assert.deepEqual(fp, [{ size: '1016', plain: '1000', coherent: true }]);
  assert.deepEqual((await pool.query('SELECT objects_count::int AS n, bytes_count::text AS b FROM transport_drawers WHERE chat_id = $1', [DRAWER_CHAT])).rows[0], { n: 1, b: '1016' });
  // La clave instalada tampoco cambia de identidad ni se borra sin destruirse (purgar no destruye claves).
  await assert.rejects(pool.query('UPDATE catalog_file_keys SET file_id = $2 WHERE key_id = $1', [K1, 'other']), (e) => e.code === 'BGN04');
  await assert.rejects(pool.query('DELETE FROM catalog_file_keys WHERE key_id = $1', [K1]), (e) => e.code === 'BGC02');
  // Restaurar en un servidor con otro anillo: la clave existe pero no se puede desenvolver.
  const elsewhere = testFileKeys(testKeyring({ 2: crypto.randomBytes(32) }, 2));
  assert.throws(() => elsewhere.unwrapFileKey({ keyId: K1, ownerId: lib.userId, wrappedKey: fileKey.wrappedKey, kekVersion: fileKey.kekVersion }), (e) => e.code === 'FILE_KEY_UNAVAILABLE');
}));

test('C9: enqueue autónomo persiste el job y rechaza la clave duplicada con 23505', () => withDb(async (pool) => {
  const { userId } = await nativeLibrary(pool);
  const { ops } = mk(pool);
  const job = { userId, kind: 'TRANSFER_COMMIT', operationId: 'top-c9', payload: { z: true, a: 42 } };
  const { jobId } = await ops.enqueueJob(job);
  assert.match(jobId, /^job-[0-9a-f-]{36}$/);
  await assert.rejects(ops.enqueueJob({ ...job, jobId, payload: { duplicate: true } }), {
    code: 'CATALOG_UNAVAILABLE', detail: { sqlstate: '23505', reason: 'SQL_ERROR' },
  });
  assert.deepEqual((await pool.query('SELECT job_id, user_id, kind, operation_id, payload_json::jsonb AS payload FROM catalog_jobs')).rows,
    [{ job_id: jobId, user_id: userId, kind: job.kind, operation_id: job.operationId, payload: job.payload }]);
}));

test('C9: cancelar un envío incierto encola una reconciliación por parte, aun con claves largas de prefijo común', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool);
  const { ops } = mk(pool);
  const partKeys = ['MASTER:0', 'MASTER:' + 'segment.'.repeat(6) + '1', 'MASTER:' + 'segment.'.repeat(6) + '2'];
  const op = await ops.createOperation({ ...lib, idempotencyKey: key(), intent: importIntent('C9 reconcile', {
    parts: partKeys.map((partKey, partIndex) => ({ ...master(), partKey, partIndex })),
  }) });
  const req = { ...lib, operationId: op.operationId };
  for (const partKey of partKeys) await ops.markDispatched({ ...req, partKey });
  assert.equal((await ops.cancelOperation(req)).status, 'RECONCILE');
  assert.equal((await ops.cancelOperation(req)).changed, false);
  const jobs = (await pool.query(`SELECT job_id, user_id, kind, payload_json::jsonb AS payload FROM catalog_jobs
    WHERE operation_id = $1`, [op.operationId])).rows;
  assert.deepEqual(jobs.map((job) => job.payload.partKey).sort(), partKeys);
  for (const job of jobs) {
    assert.equal(job.user_id, lib.userId);
    assert.equal(job.kind, 'TRANSFER_RECONCILE');
    assert.match(job.job_id, /^[A-Za-z0-9_-]{1,64}$/);
  }
  assert.ok(jobs.some(({ job_id }) => job_id === `job-reconcile-${op.operationId}-MASTER_0`));
}));

test('cuota: plan con una plaza y dos imports → una sola reserva (QUOTA_EXCEEDED al segundo); cancel libera; downgrade entre reserva y commit → 409 y termina FAILED; cuota = active+trash+purging+pending', () => withDb(async (pool, h) => {
  const lib = await nativeLibrary(pool); const { ops, access } = mk(pool, 1);
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  const pools = [new Pool({ ...h.config, max: 3 }), new Pool({ ...h.config, max: 3 })];
  try {
    const both = await Promise.allSettled(pools.map((p, i) => mk(p, 1).ops.createOperation({ ...hdr, idempotencyKey: `race-${i}`, intent: importIntent(`Race ${i}`) })));
    assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(both.find((r) => r.status === 'rejected').reason.code, 'QUOTA_EXCEEDED');
    assert.equal((await libRow(pool, lib.userId)).pending, 1, 'exactamente una reserva');
    const winner = both.find((r) => r.status === 'fulfilled').value;
    // cancel sin envío → CANCELED y la plaza vuelve
    const cancelled = await ops.cancelOperation({ ...hdr, operationId: winner.operationId });
    assert.deepEqual([cancelled.status, cancelled.reservation.state, (await libRow(pool, lib.userId)).pending], ['CANCELED', 'RELEASED', 0]);
    assert.equal((await ops.cancelOperation({ ...hdr, operationId: winner.operationId })).changed, false);
    // nueva reserva; downgrade a 0 plazas antes del commit → 409 y nada instalado
    const op = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Down') });
    await transfer(ops, hdr, op);
    access.maxBeats = 0;
    await assert.rejects(ops.commitOperation({ ...hdr, operationId: op.operationId }), (e) => e.code === 'QUOTA_EXCEEDED');
    assert.deepEqual(await libRow(pool, lib.userId), { revision: '1', active: 0, trash: 0, purging: 0, pending: 0 }, 'la plaza vuelve en el acto');
    const over = await ops.getOperation({ ...hdr, operationId: op.operationId });
    assert.deepEqual([over.status, over.lastError, over.reservation.state], ['FAILED', 'QUOTA_EXCEEDED', 'RELEASED']);
    access.maxBeats = 1;
    const first = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Down') });
    await transfer(ops, hdr, first, { messageBase: 5100 });
    assert.equal((await ops.commitOperation({ ...hdr, operationId: first.operationId })).status, 200);
    // TRASH y PURGING siguen ocupando cuota: con max 1 y un beat ACTIVE no hay plaza
    await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('No cabe') }), (e) => e.code === 'QUOTA_EXCEEDED' && e.detail.counts.active === 1);
    // T5 (límite + 1): el beat del invitado entra con la biblioteca llena; un segundo ya no, ni al reservar ni al confirmar tras bajar de plan.
    const guestKey = key();
    const guest = await ops.createOperation({ ...hdr, idempotencyKey: guestKey, intent: { ...importIntent('Invitado'), guest: true } });
    assert.equal((await ops.createOperation({ ...hdr, idempotencyKey: guestKey, intent: { ...importIntent('Invitado'), guest: true } })).operationId, guest.operationId, 'la misma clave repite la misma operación');
    await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: guestKey, intent: importIntent('Invitado') }), (e) => e.code === 'IDEMPOTENCY_MISMATCH');
    await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { ...importIntent('Invitado 2'), guest: true } }), (e) => e.code === 'QUOTA_EXCEEDED');
    await transfer(ops, hdr, guest, { messageBase: 5200 });
    access.maxBeats = 0;
    await assert.rejects(ops.commitOperation({ ...hdr, operationId: guest.operationId }), (e) => e.code === 'QUOTA_EXCEEDED');
    access.maxBeats = 1;
    const guest2 = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { ...importIntent('Invitado'), guest: true } });
    await transfer(ops, hdr, guest2, { messageBase: 5300 });
    assert.equal((await ops.commitOperation({ ...hdr, operationId: guest2.operationId })).status, 200);
    assert.equal((await libRow(pool, lib.userId)).active, 2, 'límite 1 + el beat del invitado');
  } finally { await Promise.all(pools.map((p) => p.end())); }
}));

test('reservas: renovar (+15 min, tope 24 h); vencida no bloquea el commit (re-comprueba la cuota, nada se borra); el barrido solo cancela importaciones vencidas sin nada enviado y salta bibliotecas en cuarentena', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const { ops, access } = mk(pool, 2);
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  const op = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Renew') });
  const before = (await pool.query('SELECT expires_at FROM catalog_reservations WHERE user_id = $1', [lib.userId])).rows[0].expires_at;
  await pool.query("UPDATE catalog_reservations SET expires_at = expires_at - interval '5 minutes' WHERE user_id = $1", [lib.userId]);
  const renewed = await ops.renewReservation({ ...hdr, operationId: op.operationId });
  assert.equal(renewed.reservation.renewals, 1);
  assert.ok(new Date(renewed.reservation.expiresAt) >= new Date(before), 'renovación devuelve ~15 min');
  await pool.query("UPDATE catalog_reservations SET max_until = now() + interval '1 minute' WHERE user_id = $1", [lib.userId]);
  const capped = await ops.renewReservation({ ...hdr, operationId: op.operationId });
  assert.ok(new Date(capped.reservation.expiresAt) <= new Date(capped.reservation.maxUntil), 'nunca más allá del máximo de 24 h');
  // vencida y verificada (subida larga, cliente ausente): el commit no exige la reserva vigente pero vuelve a comprobar la cuota (esa es la
  // readmisión); sin plaza → QUOTA_EXCEEDED, la operación termina y sus partes conservan la evidencia
  await transfer(ops, hdr, op);
  const expire = () => pool.query("UPDATE catalog_reservations SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND state = 'HELD'", [lib.userId]);
  await expire();
  await assert.rejects(ops.renewReservation({ ...hdr, operationId: op.operationId }), (e) => e.code === 'RESERVATION_EXPIRED');
  access.maxBeats = 0;
  await assert.rejects(ops.commitOperation({ ...hdr, operationId: op.operationId }), (e) => e.code === 'QUOTA_EXCEEDED');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_operation_parts WHERE user_id = $1 AND dispatch_state = $2', [lib.userId, 'VERIFIED'])).rows[0].n, 1, 'las partes verificadas se conservan');
  access.maxBeats = 2;
  const op2 = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Renew') });
  await transfer(ops, hdr, op2, { messageBase: 5100 });
  await expire();
  const late = await ops.commitOperation({ ...hdr, operationId: op2.operationId });
  assert.deepEqual([late.status, late.operation.reservation.state, (await libRow(pool, lib.userId)).pending], [200, 'CONSUMED', 0]);
  // Barrido del worker: con la reserva vencida, la importación nunca despachada termina CANCELED (reserva EXPIRED, plaza devuelta);
  // la despachada (pudo enviarse) y la renovada no se tocan; una biblioteca en cuarentena (mutate la rechaza) ni se intenta. Idempotente.
  access.maxBeats = 10;
  const mkOp = (name) => ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent(name) });
  const idle = await mkOp('exp-idle'); const dispatched = await mkOp('exp-dispatched'); const alive = await mkOp('exp-alive');
  await ops.markDispatched({ ...hdr, operationId: dispatched.operationId, partKey: 'm0' });
  await pool.query("UPDATE catalog_reservations SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND state = 'HELD' AND operation_id <> $2", [lib.userId, alive.operationId]);
  const frozen = await nativeLibrary(pool);
  const stuck = await ops.createOperation({ userId: frozen.userId, era: frozen.era, epoch: frozen.epoch, idempotencyKey: key(), intent: importIntent('exp-quarantined') });
  await pool.query("UPDATE catalog_reservations SET expires_at = now() - interval '1 second' WHERE user_id = $1", [frozen.userId]);
  await pool.query("INSERT INTO control_plane_flush_quarantine(user_id, field, value_sha256) VALUES ($1, 'telegram_chat_id', $2)", [frozen.userId, H]);
  assert.equal((await libRow(pool, lib.userId)).pending, 3);
  const unsentBefore = await ops.getOperation({ userId: lib.userId, operationId: idle.operationId });
  assert.deepEqual([unsentBefore.discardable, (await ops.getOperation({ userId: lib.userId, operationId: dispatched.operationId })).discardable], [true, false]);
  assert.deepEqual(await ops.expireAbandonedImports({ limit: 10 }), { expired: 1, skipped: 0, failed: 0 });
  const [a, b, c] = await Promise.all([idle, dispatched, alive].map((o) => ops.getOperation({ userId: lib.userId, operationId: o.operationId })));
  assert.deepEqual([a.status, a.reservation.state, a.lastError, a.discardable], ['CANCELED', 'EXPIRED', 'RESERVATION_EXPIRED', false]);
  assert.deepEqual([b.status === 'CANCELED', b.reservation.state], [false, 'HELD'], 'pudo enviarse: queda para la reconciliación');
  assert.deepEqual([c.status, c.reservation.state], ['PREPARED', 'HELD']);
  assert.equal((await libRow(pool, lib.userId)).pending, 2);
  assert.deepEqual(await ops.expireAbandonedImports({ limit: 10 }), { expired: 0, skipped: 0, failed: 0 });
  await assert.rejects(ops.renewReservation({ ...hdr, operationId: idle.operationId }), (e) => e.code === 'RESERVATION_INVALID');
  assert.deepEqual([(await pool.query('SELECT status FROM catalog_transfer_operations WHERE operation_id = $1', [stuck.operationId])).rows[0].status, (await libRow(pool, frozen.userId)).pending], ['PREPARED', 1], 'en cuarentena no se barre');
}));

test('REPLACE: versión esperada, STAGED visible como STAGED sin tocar el actual; commit instala la versión nueva y retira la anterior; conflicto de versión → CONFLICT con objetos sin vincular; tombstone/PURGING → PURGE_PENDING', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const { ops, q } = mk(pool, null);
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  const imp = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Base') });
  await transfer(ops, hdr, imp); await ops.commitOperation({ ...hdr, operationId: imp.operationId });
  const beatId = imp.beatId;
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: '9', parts: [master(2000)] } }), (e) => e.code === 'VERSION_CONFLICT');
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId: 'nope', expectedVersion: '1', parts: [master(2000)] } }), (e) => e.code === 'NOT_FOUND');
  const rep = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: '1', parts: [master(2000)], metadata: { name: 'Base v2' } } });
  assert.equal(rep.status, 'PREPARED');
  const staged = (await pool.query("SELECT status FROM catalog_file_versions WHERE user_id = $1 AND beat_id = $2 ORDER BY status", [lib.userId, beatId])).rows.map((r) => r.status);
  assert.deepEqual(staged, ['STAGED', 'VERIFIED'], 'la nueva versión está STAGED y la vigente sigue VERIFIED');
  // conflicto: otra escritura cambia la versión del beat antes del commit → CONFLICT, objetos nuevos conservados sin vincular
  await transfer(ops, hdr, rep, { messageBase: 6000 });
  await pool.query('UPDATE catalog_beats SET version = version + 1 WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId]);
  await assert.rejects(ops.commitOperation({ ...hdr, operationId: rep.operationId }), (e) => e.code === 'VERSION_CONFLICT');
  assert.equal((await ops.getOperation({ userId: lib.userId, operationId: rep.operationId })).status, 'CONFLICT', 'el estado CONFLICT se persiste pese al rechazo');
  const current = (await pool.query('SELECT fv.size_bytes::text AS size FROM catalog_current_files cf JOIN catalog_file_versions fv USING (user_id, generation_id, file_id) WHERE cf.user_id = $1 AND cf.beat_id = $2', [lib.userId, beatId])).rows[0];
  assert.equal(current.size, '1000', 'la versión ganadora no se sobrescribe');
  // nuevo REPLACE con la versión actual → commit instala y retira la anterior
  const rep2 = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: '2', parts: [master(3000)], metadata: { name: 'Base v3' } } });
  await transfer(ops, hdr, rep2, { messageBase: 7000 });
  const c = await ops.commitOperation({ ...hdr, operationId: rep2.operationId });
  assert.deepEqual([c.status, c.operation.result.version, c.operation.result.installed[0].retired !== null], [200, '3', true]);
  const files = (await pool.query('SELECT status, size_bytes::text AS size, retained_until IS NOT NULL AS retained FROM catalog_file_versions WHERE user_id = $1 AND beat_id = $2 ORDER BY size_bytes', [lib.userId, beatId])).rows;
  assert.deepEqual(files.map((f) => [f.status, f.size, f.retained]), [['RETIRED', '1000', true], ['STAGED', '2000', false], ['VERIFIED', '3000', false]]);
  const detail = await q.getBeat({ userId: lib.userId, beatId });
  assert.deepEqual([detail.name, detail.version, detail.playback.fileId.endsWith('MASTER')], ['Base v3', '3', true]);
  const rep3 = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: '3', parts: [master(4000)] } });
  await transfer(ops, hdr, rep3, { messageBase: 8000 });
  assert.equal((await ops.commitOperation({ ...hdr, operationId: rep3.operationId })).operation.result.version, '4');
  const after = await q.getBeat({ userId: lib.userId, beatId });
  for (const key of ['name', 'tags', 'bpm', 'rating', 'color', 'key', 'manualRank']) assert.deepEqual(after[key], detail[key], key);
  assert.deepEqual([after.version, BigInt(after.revision) - BigInt(detail.revision)], ['4', 1n]);
  assert.notEqual(after.playback.fileId, detail.playback.fileId);
  // tombstone → PURGE_PENDING; PURGING → PURGE_PENDING
  await pool.query("UPDATE catalog_beats SET state = 'PURGING' WHERE user_id = $1 AND beat_id = $2", [lib.userId, beatId]);
  await assert.rejects(ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: '4', parts: [master(100)] } }), (e) => e.code === 'PURGE_PENDING');
}));

test('cancel tras despacho → RECONCILE con objetos retenidos y reserva HELD; cancel limpio retira STAGED; callbacks de un lease viejo quedan fenced; commit de otra generación/época → stale', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const { ops } = mk(pool, 5);
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  const op = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Reconcile') });
  await ops.markDispatched({ ...hdr, operationId: op.operationId, partKey: 'm0' });
  const rc = await ops.cancelOperation({ ...hdr, operationId: op.operationId });
  assert.deepEqual([rc.status, rc.reservation.state, (await libRow(pool, lib.userId)).pending], ['RECONCILE', 'HELD', 1], 'pudo haber envío: nada se libera ni se borra');
  assert.equal((await ops.cancelOperation({ ...hdr, operationId: op.operationId })).changed, false);
  assert.deepEqual((await pool.query(`SELECT job_id, user_id, kind, payload_json::jsonb AS payload FROM catalog_jobs
    WHERE operation_id = $1`, [op.operationId])).rows, [
    { job_id: `job-reconcile-${op.operationId}-m0`, user_id: lib.userId, kind: 'TRANSFER_RECONCILE', payload: { partKey: 'm0' } },
  ]);
  // un recibo posterior se anota y se verifica, pero lo cancelado no se instala
  await ops.putReceipt({ ...hdr, operationId: op.operationId, partKey: 'm0', receipt: { messageId: 42, size: 1000 } });
  await ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 1000, documentId: '42' } });
  await assert.rejects(ops.commitOperation({ ...hdr, operationId: op.operationId }), (e) => e.code === 'OPERATION_TRANSITION_INVALID');
  assert.equal((await libRow(pool, lib.userId)).active, 0);
  // jobs: claim con lease, renew, callback viejo fenced, complete, fail con backoff y BLOCKED al octavo transitorio
  const j1 = await ops.enqueueJob({ userId: lib.userId, kind: 'TRANSFER_VERIFY', operationId: op.operationId, payload: { partKey: 'm0' } });
  await ops.enqueueJob({ userId: lib.userId, kind: 'TRANSFER_VERIFY', operationId: op.operationId, payload: { partKey: 'x' }, jobId: 'job-x' });
  await pool.query("UPDATE catalog_jobs SET state = 'DONE', completed_at = now() WHERE user_id = $1 AND job_id NOT IN ($2, $3) AND state = 'QUEUED'", [lib.userId, j1.jobId, 'job-x']); // Los hooks encolan verify/commit/reconcile; aquí solo probamos las primitivas con los dos jobs manuales
  const a = await ops.claimJobs({ owner: 'worker-a', limit: 1, kinds: ['TRANSFER_VERIFY'] });
  assert.deepEqual([a.length, a[0].lease.owner, a[0].lease.generation, a[0].attempts], [1, 'worker-a', '1', 1]);
  const b = await ops.claimJobs({ owner: 'worker-b', limit: 10, kinds: ['TRANSFER_VERIFY'] });
  assert.equal(b.length, 1, 'SKIP LOCKED: el job arrendado no se reparte dos veces');
  await ops.renewJobLease({ jobId: a[0].jobId, lease: a[0].lease });
  // lease vencido → otro worker lo reclama con generación +1; el callback del worker viejo queda fenced
  await pool.query("UPDATE catalog_jobs SET lease_until = now() - interval '1 second' WHERE job_id = $1", [a[0].jobId]);
  const c = await ops.claimJobs({ owner: 'worker-c', limit: 10, kinds: ['TRANSFER_VERIFY'] });
  assert.deepEqual([c.length, c[0].jobId, c[0].lease.generation], [1, a[0].jobId, '2']);
  await assert.rejects(ops.completeJob({ jobId: a[0].jobId, lease: a[0].lease }), (e) => e.code === 'LEASE_FENCED');
  await assert.rejects(ops.renewJobLease({ jobId: a[0].jobId, lease: a[0].lease }), (e) => e.code === 'LEASE_FENCED');
  await assert.rejects(ops.recordVerification({ userId: lib.userId, operationId: op.operationId, partKey: 'm0', evidence: { size: 1000, documentId: '42' }, lease: { jobId: a[0].jobId, owner: 'worker-a', generation: '1' } }), (e) => e.code === 'LEASE_FENCED', 'resultado de worker antiguo no confirma nada');
  assert.deepEqual(await ops.completeJob({ jobId: a[0].jobId, lease: c[0].lease }), { jobId: a[0].jobId, state: 'DONE' });
  let f = await ops.failJob({ jobId: b[0].jobId, lease: b[0].lease, error: 'FLOOD_WAIT', transient: true, retryAfterMs: 30_000 });
  assert.deepEqual([f.state, f.delayMs >= 30_000], ['QUEUED', true]);
  for (let i = 0; i < 8; i++) { const cl = (await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE job_id = $1", [b[0].jobId])) && await ops.claimJobs({ owner: 'w', limit: 10, kinds: ['TRANSFER_VERIFY'] }); if (!cl.length) break; f = await ops.failJob({ jobId: b[0].jobId, lease: cl[0].lease, error: 'timeout', transient: true }); if (f.state === 'BLOCKED') break; }
  assert.equal(f.state, 'BLOCKED', 'ocho fallos transitorios → BLOCKED visible, no descartado');
  await pool.query("UPDATE catalog_jobs SET state = 'QUEUED', next_attempt_at = now() WHERE job_id = $1", [b[0].jobId]).catch(() => {});
  const perm = await ops.claimJobs({ owner: 'w2', limit: 10, kinds: ['TRANSFER_VERIFY'] });
  if (perm.length) assert.equal((await ops.failJob({ jobId: perm[0].jobId, lease: perm[0].lease, error: 'permission', transient: false })).state, 'BLOCKED', 'permanente → BLOCKED inmediato');
  void j1;
  // época vieja → commit stale
  const op2 = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('Epoch') });
  await transfer(ops, hdr, op2, { messageBase: 8000 });
  await pool.query('UPDATE catalog_libraries SET authority_epoch = authority_epoch + 1 WHERE user_id = $1', [lib.userId]);
  await assert.rejects(ops.commitOperation({ ...hdr, operationId: op2.operationId }), (e) => e.code === 'CATALOG_EPOCH_STALE');
  assert.equal((await ops.getOperation({ ...hdr, operationId: op2.operationId })).status, 'READY', 'cabeceras viejas: la operación no cambia');
}));

test('un commit rechazado para siempre termina FAILED en el acto, con su motivo y su plaza de vuelta, y no instala nada a medias', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const { ops } = mk(pool, 20, { catalogConfig: { historyEnabled: true } });
  const hdr = { userId: lib.userId, era: lib.era, epoch: lib.epoch };
  let messageBase = 100;
  const ready = async (intent) => { const op = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent }); messageBase += 10; await transfer(ops, hdr, op, { messageBase }); return op; };
  const seen = async (op) => { const o = await ops.getOperation({ ...hdr, operationId: op.operationId }); return [o.status, o.lastError, o.reservation?.state ?? null, o.parts[0].dispatchState]; };
  const rejected = async (op, code, h = hdr) => { await assert.rejects(ops.commitOperation({ ...h, operationId: op.operationId }), { code }); };
  const [first, twin] = [await ready(importIntent('Same')), await ready(importIntent('Same'))];
  await ops.commitOperation({ ...hdr, operationId: first.operationId });
  await rejected(twin, 'NAME_TAKEN');
  assert.deepEqual(await seen(twin), ['FAILED', 'NAME_TAKEN', 'RELEASED', 'VERIFIED']);
  await rejected(twin, 'OPERATION_TRANSITION_INVALID'); // ya terminó
  // el mensaje de la parte está en borrado: lo rechaza un trigger a mitad de la instalación
  const gone = await ready(importIntent('Gone'));
  const { chat_id: chatId } = (await pool.query('SELECT chat_id FROM catalog_operation_parts WHERE operation_id = $1', [gone.operationId])).rows[0];
  await pool.query("INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, status) VALUES ($1, $2, 'telegram', $3, $4, '900000', 'DELETING')",
    [lib.userId, `tg:${chatId}:${messageBase}`, chatId, messageBase]);
  await rejected(gone, 'CATALOG_NATIVE_RULE');
  assert.deepEqual(await seen(gone), ['FAILED', 'CATALOG_NATIVE_RULE', 'RELEASED', 'VERIFIED']);
  // sin la clave preparada el archivo no se podría leer nunca
  const keyless = await ready(importIntent('Keyless'));
  await pool.query('DELETE FROM catalog_operation_keys WHERE operation_id = $1', [keyless.operationId]);
  await rejected(keyless, 'FILE_KEY_MISSING');
  assert.deepEqual(await seen(keyless), ['FAILED', 'FILE_KEY_MISSING', 'RELEASED', 'VERIFIED']);
  assert.deepEqual(await libRow(pool, lib.userId), { revision: '2', active: 1, trash: 0, purging: 0, pending: 0 }, 'solo el primero se instaló');
  // un fallo pasajero no la termina
  const waits = await ready(importIntent('Waits'));
  await pool.query("INSERT INTO control_plane_flush_quarantine(user_id, field, value_sha256) VALUES ($1, 'telegram_chat_id', $2)", [lib.userId, H]);
  await assert.rejects(ops.commitOperation({ ...hdr, operationId: waits.operationId }));
  await pool.query('DELETE FROM control_plane_flush_quarantine WHERE user_id = $1', [lib.userId]);
  assert.deepEqual(await seen(waits), ['READY', null, 'HELD', 'VERIFIED']);
  // reemplazo de un beat que ya no está
  const replace = await ready({ kind: 'REPLACE', beatId: first.beatId, expectedVersion: '1', parts: [master()] });
  await pool.query("UPDATE catalog_beats SET state = 'TRASH' WHERE user_id = $1 AND beat_id = $2", [lib.userId, first.beatId]);
  await rejected(replace, 'BEAT_NOT_ACTIVE');
  assert.deepEqual(await seen(replace), ['FAILED', 'BEAT_NOT_ACTIVE', null, 'VERIFIED']);
  // la biblioteca pasó a otra época: esa operación no se instalará nunca
  await pool.query('UPDATE catalog_libraries SET authority_epoch = authority_epoch + 1 WHERE user_id = $1', [lib.userId]);
  await rejected(waits, 'CATALOG_EPOCH_STALE', { ...hdr, epoch: String(BigInt(lib.epoch) + 1n) });
  assert.deepEqual(await seen(waits), ['FAILED', 'CATALOG_EPOCH_STALE', 'RELEASED', 'VERIFIED']);
}));

test('Ola 6: archive once per commit, protect references, restore all slots and facets atomically', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool);
  const { userId, generationId, era, epoch } = lib;
  const catalogConfig = { historyEnabled: true };
  const { ops, access, q } = mk(pool, null, { catalogConfig });
  const services = { pool, authority: auth(pool), catalogConfig };
  const cmd = require('../../catalog/commands').createCatalogCommands(services);
  const libraryTx = require('../../catalog/library-tx').createLibraryTx({ ...services, variant: 'commands' });
  const history = require('../../catalog/history').createHistory({ libraryTx, catalogConfig });
  const hdr = { userId, era, epoch };
  const count = async () => (await pool.query('SELECT * FROM catalog_beat_history')).rowCount;
  const slots = async () => (await pool.query('SELECT slot_key,file_id FROM catalog_current_files ORDER BY slot_key')).rows;
  const imp = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: importIntent('First') });
  await transfer(ops, hdr, imp);
  await ops.commitOperation({ ...hdr, operationId: imp.operationId });
  const beatId = imp.beatId;
  const original = await slots();
  const art = { ...master(512), slotKey: 'ARTWORK', role: 'ARTWORK', partKey: 'art', filename: 'a.jpg', mime: 'image/jpeg' };
  const rep = await ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: '1',
    metadata: { name: 'Second', tags: ['pop'] }, parts: [master(2000), art] } });
  await transfer(ops, hdr, rep, { messageBase: 6000 });
  assert.equal(await count(), 0);
  for (let n = 0; n < 2; n++) await ops.commitOperation({ ...hdr, operationId: rep.operationId });
  assert.equal(await count(), 1);
  const current = await slots();
  assert.equal(current.length, 2);
  const initial = (await pool.query('SELECT * FROM catalog_beat_history')).rows[0];
  assert.equal(initial.actor_id, null);
  assert.deepEqual(JSON.parse(initial.changed_json).slots, ['ARTWORK','MASTER']);
  const file = original[0].file_id;
  await assert.rejects(pool.query(`INSERT INTO catalog_beat_history(user_id,generation_id,beat_id,beat_version,metadata_json,action,changed_json)
    SELECT user_id,generation_id,beat_id,beat_version,metadata_json,action,changed_json FROM catalog_beat_history`), { code: '23505' });
  await assert.rejects(pool.query(`INSERT INTO catalog_history_files(user_id,generation_id,beat_id,history_id,slot_key,file_id)
    SELECT user_id,generation_id,'other',history_id,slot_key,file_id FROM catalog_history_files`), { code: 'BGN04' });
  for (const sql of [
    "UPDATE catalog_file_keys SET state='DESTROYED',wrapped_key=NULL,kek_version=NULL,destroyed_at=now() WHERE file_id=$1",
    "UPDATE catalog_file_versions SET status='DELETING' WHERE file_id=$1",
    'DELETE FROM catalog_part_locations WHERE file_id=$1',
    'DELETE FROM catalog_history_files WHERE file_id=$1',
  ]) await assert.rejects(pool.query(sql, [file]), { code: 'BGN04' });

  access.maxBeats = 0;
  await cmd.patchBeat({ ...hdr, beatId, idempotencyKey: key(), expectedVersion: '2', patch: { bpm: '130' } });
  assert.equal((await pool.query('SELECT has_artwork FROM catalog_beats')).rows[0].has_artwork, true);
  await cmd.patchBeat({ ...hdr, beatId, idempotencyKey: key(), expectedVersion: '3', patch: { bpm: '130' } });
  assert.equal(await count(), 2);
  const request = { ...hdr, beatId, idempotencyKey: key(), historyId: initial.history_id, ifMatch: '"3"' };
  // An error after slot installation must roll back the snapshot, audit, current map, version and request.
  await pool.query("CREATE TRIGGER reject_restore BEFORE UPDATE ON catalog_beats FOR EACH ROW EXECUTE FUNCTION catalog_reject_change('test rollback')");
  await assert.rejects(history.restore(request), { code: 'CATALOG_NATIVE_RULE' });
  await pool.query('DROP TRIGGER reject_restore ON catalog_beats');
  assert.deepEqual(await slots(), current);
  assert.equal(await count(), 2);
  assert.equal((await history.restore(request)).version, '4');
  assert.equal((await history.restore(request)).replay, true);
  assert.deepEqual(await slots(), original);
  assert.equal(await count(), 3);
  assert.equal((await history.restore({ ...request, idempotencyKey: key(), ifMatch: '"4"' })).version, '4');
  assert.equal(await count(), 3);
  const beat = (await pool.query('SELECT name,has_artwork,version::text FROM catalog_beats')).rows[0];
  assert.deepEqual(beat, { name: 'First', has_artwork: false, version: '4' });
  assert.equal((await require('../../catalog/facets').facetsOracleDiff(pool, userId, generationId)).differences, 0);
  assert.equal((await pool.query('SELECT * FROM catalog_edit_audit')).rowCount, 3);
  const previous = (await pool.query('SELECT history_id FROM catalog_beat_history WHERE beat_version=3')).rows[0];
  assert.equal((await history.restore({ ...request, idempotencyKey: key(), historyId: previous.history_id, ifMatch: '"4"' })).version, '5');
  assert.deepEqual(await slots(), current);
  assert.equal((await pool.query('SELECT has_artwork FROM catalog_beats')).rows[0].has_artwork, true);
  await cmd.patchBeat({ ...hdr, beatId, idempotencyKey: key(), expectedVersion: '5', sharing: { privacy: 'PUBLIC' } });
  assert.equal(await count(), 4);
  await cmd.patchBeat({ ...hdr, beatId, idempotencyKey: key(), expectedVersion: '6', patch: { artwork: null } });
  assert.deepEqual((await slots()).map((r) => r.slot_key), ['MASTER']);
  const set = await q.createQuerySet({ userId, query: {}, consumer: { id: 'tab', kind: 'SELECTION' } });
  while ((await q.stepQuerySet({ userId, setId: set.setId, batch: 240 })).status === 'BUILDING');
  const sel = await cmd.createSelection({ ...hdr, setId: set.setId, sort: 'manual', defaultSelected: true, consumerId: 'tab' });
  for (const body of [
    { kind: 'BULK_PATCH', selectionId: sel.selectionId, selectionVersion: '0', patch: { color: '#123456' } },
    { kind: 'TAG_RENAME', rename: { from: 'pop', to: 'disco' } },
  ]) {
    let op = await cmd.createOperation({ ...hdr, idempotencyKey: key(), ...body });
    while (['QUEUED', 'RUNNING'].includes(op.status)) op = await cmd.stepOperation({ ...hdr, operationId: op.operationId });
  }
  const versions = (await pool.query('SELECT beat_version::text,action FROM catalog_beat_history ORDER BY beat_version::bigint')).rows;
  assert.deepEqual(versions.map((r) => r.beat_version), ['1','2','3','4','6','7','8']);
  assert.deepEqual(versions.slice(-2).map((r) => r.action), ['BULK_PATCH','TAG_RENAME']);
  assert.equal((await require('../../catalog/facets').facetsOracleDiff(pool, userId, generationId)).differences, 0);
}));
