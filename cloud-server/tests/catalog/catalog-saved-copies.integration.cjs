'use strict';
// Ola 5 · S6/S7 — copias guardadas contra PostgreSQL real aislado (`node scripts/catalog-check.cjs T14`): dueño A, receptor V, archivos sembrados
// como el navegador (Direct B sobre el Telegram FAKE) y las piezas reales: door-store, saved-copies, file-keys, media, queries, purge y el Inbox.
// Cubre: sin puerta / puerta de escucha / sin «permitir descarga» → 404 idéntico; INBOX entre no amigos con dobles de la firma de S5; guardar por
// LINK con descarga; repetición idempotente y clave reutilizada; ALREADY_SAVED; COPY_LIMIT; sufijo de nombre; fuente cambiada entre la lectura y
// la escritura (409 sin escribir nada); la copia suena con la clave del autor DESTROYED; MAIN de la copia; la cuota no cuenta copias; proyección
// (lista y detalle); copia de solo lectura (REPLACE, puertas, compartir); aviso COPY_SAVED; purga cruzada (KEPT mientras el otro vive, borrado
// cuando nadie lo usa; retenciones liberadas); S8: el mismo recorrido por HTTP en loopback con los routers de catálogo y social montados sobre
// los mismos servicios (bandera apagada → 404). Etiqueta FAKE: sin proveedor real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const operations = require('../../catalog/operations.js');
const queries = require('../../catalog/queries.js');
const commands = require('../../catalog/commands.js');
const purgeMod = require('../../catalog/purge.js');
const prefixPacks = require('../../catalog/prefix-packs.js');
const { createCatalogWorker } = require('../../catalog/worker.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const journalMod = require('../../catalog-deletion-journal.js');
const { createDirectSeeder } = require('../helpers/catalog-direct-seeder.cjs');
const mediaMod = require('../../catalog/media.js');
const { createFakeTelegramServer } = require('../helpers/catalog-fake-mtproto.cjs');
const { seedDrawer, testFileKeys, keyedOperations } = require('../helpers/catalog-file-keys.cjs');
const { buildDoors } = require('../../catalog/shared-media.js');
const doors = require('../../catalog/doors.js');
const { createSavedCopies } = require('../../catalog/saved-copies.js');
const { createInbox } = require('../../social/inbox.js');
const { buildSocial, createSocialRouter } = require('../../social/routes.js');
const { createCatalogRouter } = require('../../catalog/routes.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 10 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
    await seedDrawer(pool);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
function modules(pool, { maxCopies = null, savedOptions = {}, poolForCopies = pool } = {}) {
  const a = auth(pool);
  const server = createFakeTelegramServer();
  const client = server.session({ selfId: '20' });
  const gateway = { ...telegramOp.createOperatorTelegram({ client, sdk, senderId: '20', botId: 'Bot20', resolvePeer: async (chatId) => ({ peer: peerOf(chatId), channel: true }) }), client };
  const fileKeys = testFileKeys();
  const ops = keyedOperations(operations, { pool, authority: a, resolveAccess: async () => ({ maxBeats: null }), fileKeys });
  const q = queries.createCatalogQueries({ pool, authority: a, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const cmd = commands.createCatalogCommands({ pool, authority: a });
  const transport = createDirectSeeder({ pool, authority: a, operations: ops, browser: gateway });
  const purge = purgeMod.createCatalogPurge({ pool, authority: a, gateway, journal: journalMod.createMemoryDeletionJournal() });
  const worker = createCatalogWorker({ pool, operations: ops, queries: q, commands: cmd, transport: gateway, purge, owner: 'w', options: { globalConcurrency: 2, renewEveryMs: 100_000, stepsPerClaim: 4 } });
  const media = mediaMod.createCatalogMedia({ pool, authority: a, fileKeys });
  const { doorStore } = buildDoors({ enabled: true, pool, authority: a, fileKeys });
  const copies = createSavedCopies({ pool: poolForCopies, authority: auth(poolForCopies), fileKeys, resolveAccess: async () => ({ maxBeats: maxCopies }), inbox: createInbox({ pool: poolForCopies }), ...savedOptions });
  return { a, fileKeys, ops, q, cmd, transport, worker, purge, media, doorStore, copies, server };
}
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email, username) VALUES ($1, $2, $3)', [id, `${id}@fake.invalid`, `user${id}`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  await pool.query('UPDATE catalog_libraries SET cleanup_enabled = true, restore_hold = false WHERE user_id = $1', [id]);
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch, generationId: ctx.generation_id };
}
const hdrOf = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
async function drain(m, pool, lib, kinds) {
  for (let i = 0; i < 60; i++) {
    await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [lib.userId]);
    await m.worker.runOnce({ kinds });
    if ((await pool.query("SELECT count(*)::int AS n FROM catalog_jobs WHERE user_id = $1 AND state IN ('QUEUED', 'LEASED') AND kind = ANY($2::text[])", [lib.userId, kinds])).rows[0].n === 0) return;
  }
}
// Un beat con MASTER (escuchar) y FILES:0 (descargar), subido como el navegador y confirmado.
async function seedBeat(pool, m, lib, name) {
  const hdr = hdrOf(lib);
  const master = crypto.randomBytes(5000); const wav = crypto.randomBytes(7000);
  const part = (partKey, slotKey, role, bytes, filename, mime) => ({ partKey, slotKey, role, partIndex: 0, size: bytes.length, sha256: sha(bytes), filename, mime });
  const op = await m.ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'IMPORT',
    parts: [part('m0', 'MASTER', 'MASTER', master, 'beat.mp3', 'audio/mpeg'), part('w0', 'FILES:0', 'WAV', wav, 'beat.wav', 'audio/wav')], metadata: { name, bpm: '140', tags: ['drill'] } } });
  for (const [k, bytes] of [['m0', master], ['w0', wav]]) {
    const cap = await m.transport.issueUploadCapability({ ...hdr, operationId: op.operationId, partKey: k });
    assert.equal((await m.transport.uploadPart({ ...hdr, token: cap.token, stream: Readable.from([bytes]) })).status, 200);
  }
  await drain(m, pool, lib, ['TRANSFER_VERIFY']);
  assert.equal((await m.ops.commitOperation({ ...hdr, operationId: op.operationId })).status, 200);
  return op.beatId;
}
const sharing = (pool, lib, beatId, privacy, downloadable) => pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, downloadable) VALUES ($1, $2, $3, $4)
  ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET privacy = EXCLUDED.privacy, downloadable = EXCLUDED.downloadable, version = catalog_beat_sharing.version + 1`, [lib.userId, beatId, privacy, downloadable]);
const openDoor = (m, lib, beatId, over) => m.doorStore.createDoor({ ...hdrOf(lib), idempotencyKey: key(), mode: 'OPEN', rights: 'LISTEN_DOWNLOAD', beatIds: [beatId], ...over });
const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
const count = async (pool, sql, args) => (await pool.query(sql, args)).rows[0].n;
const written = async (pool, uid) => ({
  beats: await count(pool, 'SELECT count(*)::int AS n FROM catalog_beats WHERE user_id = $1', [uid]),
  objects: await count(pool, 'SELECT count(*)::int AS n FROM catalog_media_objects WHERE user_id = $1', [uid]),
  holds: await count(pool, 'SELECT count(*)::int AS n FROM catalog_key_holds WHERE holder_user_id = $1', [uid]),
  copies: await count(pool, 'SELECT count(*)::int AS n FROM catalog_beat_copies WHERE user_id = $1', [uid]),
  requests: await count(pool, 'SELECT count(*)::int AS n FROM catalog_copy_requests WHERE user_id = $1', [uid]),
  revision: (await pool.query('SELECT revision::text AS r FROM catalog_libraries WHERE user_id = $1', [uid])).rows[0].r,
});
const currentFile = async (pool, uid, beatId, slot) => (await pool.query('SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = $3', [uid, beatId, slot])).rows[0].file_id;

test('S6b guardar: solo con descarga permitida; idempotencia, ya guardada, límite, nombre libre; la copia suena con la clave del autor', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Haze');
  const save = (over = {}) => m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat, ...over });
  let denied = null;
  const hidden = async (over, label) => rejects(save(over), 'NOT_FOUND', (e) => { denied ??= e.message; assert.deepEqual([e.status, e.detail, e.message], [404, {}, denied], label); return true; });
  const before = await written(pool, V.userId);

  // 1) Negativas indistinguibles: sin puerta, enlace de solo escucha, enlace de descarga sin «permitir descarga», token ajeno, lo propio
  await hidden({}, 'no door');
  const listen = await openDoor(m, A, beat, { kind: 'LINK', rights: 'LISTEN' });
  await hidden({ doorToken: listen.doorToken }, 'a LISTEN link does not save');
  const link = await openDoor(m, A, beat, { kind: 'LINK' });
  await hidden({ doorToken: link.doorToken }, 'LISTEN_DOWNLOAD link but the beat does not allow downloads');
  await sharing(pool, A, beat, 'PRIVATE', true);
  await hidden({ doorToken: crypto.randomBytes(32).toString('base64url') }, 'wrong token');
  await hidden({ beatId: 'b-missing', doorToken: link.doorToken }, 'unknown beat');
  await rejects(m.copies.saveCopy({ ...hdrOf(A), idempotencyKey: key(), ownerId: A.userId, beatId: beat }), 'NOT_FOUND');
  await rejects(save({ doorToken: 'short' }), 'INPUT_INVALID');

  // 2) INBOX entre no amigos (S5: requiresFriend) con dobles de su firma: hechos con friendMatch y la regla que exige amistad → 404; amigos → sí
  const inboxDoor = await openDoor(m, A, beat, { kind: 'INBOX', mode: 'RESTRICTED' });
  await m.doorStore.addMember({ ...hdrOf(A), idempotencyKey: key(), doorId: inboxDoor.door.doorId, memberUserId: V.userId, expectedVersion: inboxDoor.door.version });
  const s5 = (friend) => modules(pool, { poolForCopies: pool, savedOptions: {
    doorStore: { loadFacts: async (client, args) => { const f = await m.doorStore.loadFacts(client, args); return { ...f, doors: f.doors.map((d) => ({ ...d, friendMatch: friend })) }; } },
    decideAccess: (input) => doors.decideAccess({ ...input, doors: input.doors.filter((d) => d.kind !== 'INBOX' || d.friendMatch) }),
  } }).copies;
  await rejects(s5(false).saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat }), 'NOT_FOUND');
  assert.deepEqual(await written(pool, V.userId), before, 'nothing was written by any refusal');

  // 3) Guardar por el enlace con descarga: beat nuevo del receptor con todos los slots, mismos mensajes, retenciones y procedencia
  const k1 = key();
  const saved = await save({ idempotencyKey: k1, doorToken: link.doorToken });
  assert.equal(saved.replay, false);
  assert.deepEqual([saved.slots, saved.copy.sourceOwnerId, saved.copy.sourceBeatId, saved.copy.via], [['FILES:0', 'MASTER'], A.userId, beat, { doorId: inboxDoor.door.doorId, kind: 'INBOX' }]); // con varias puertas, la de menor prioridad (INBOX antes que LINK)
  assert.match(saved.beatId, /^b-/);
  const after = await written(pool, V.userId);
  assert.deepEqual([after.beats, after.holds, after.copies, after.requests], [1, 2, 1, 1]);
  const objA = (await pool.query('SELECT chat_id, message_id::text AS m, document_id FROM catalog_media_objects WHERE user_id = $1 ORDER BY message_id', [A.userId])).rows;
  const objV = (await pool.query('SELECT chat_id, message_id::text AS m, document_id FROM catalog_media_objects WHERE user_id = $1 ORDER BY message_id', [V.userId])).rows;
  assert.deepEqual(objV, objA, 'the copy names the same Telegram messages: no byte moved');
  assert.equal((await pool.query("SELECT active_count::int AS n FROM catalog_libraries WHERE user_id = $1", [V.userId])).rows[0].n, 1);

  // la copia suena y se descarga con la clave del autor, envuelta para V; tampoco depende de la fila del autor una vez destruida
  const fileA = await currentFile(pool, A.userId, beat, 'MASTER');
  const fileV = await currentFile(pool, V.userId, saved.beatId, 'MASTER');
  const ownerAccess = await m.media.issueAccess({ userId: A.userId, fileId: fileA });
  const copyAccess = await m.media.issueAccess({ userId: V.userId, fileId: fileV });
  assert.equal(copyAccess.encryption.key, ownerAccess.encryption.key);
  assert.equal(copyAccess.encryption.keyId, ownerAccess.encryption.keyId);
  await rejects(m.media.issueAccess({ userId: A.userId, fileId: fileV }), 'NOT_FOUND');
  assert.ok(await m.media.issueAccess({ userId: V.userId, fileId: await currentFile(pool, V.userId, saved.beatId, 'FILES:0') }), 'the WAV comes with the copy');
  const packs = prefixPacks.createPrefixPacks({ pool, authority: m.a, gateway: null, drawers: null, fileKeys: m.fileKeys });
  assert.deepEqual((await packs.manifest({ userId: V.userId })).pending.map((p) => p.fileId), [fileV], 'the MAIN of the receiver covers the copy');

  // 4) Proyección: lista y detalle con la procedencia
  const list = await m.q.listBeats({ userId: V.userId, query: { limit: '50' } });
  assert.deepEqual([list.items.length, list.items[0].id, list.items[0].name, typeof list.items[0].copy.savedAt], [1, saved.beatId, 'Haze', 'string']);
  const detail = await m.q.getBeat({ userId: V.userId, beatId: saved.beatId });
  const beatDto = detail.beat || detail;
  assert.deepEqual(beatDto.copy.source, { userId: A.userId, handle: `user${A.userId}` });
  assert.equal(beatDto.copy.sourceBeatId, beat);
  assert.equal((await m.q.listBeats({ userId: A.userId, query: { limit: '50' } })).items[0].copy, null);

  // 5) Repetición, clave reutilizada, ya guardada
  const replay = await save({ idempotencyKey: k1, doorToken: link.doorToken });
  assert.deepEqual([replay.replay, replay.beatId, replay.copy.savedAt], [true, saved.beatId, saved.copy.savedAt]);
  await rejects(save({ idempotencyKey: k1 }), 'IDEMPOTENCY_MISMATCH');
  await rejects(save({ doorToken: link.doorToken }), 'ALREADY_SAVED', (e) => e.status === 409 && e.detail.beatId === saved.beatId);
  // control del doble de S5: entre amigos la puerta INBOX sí deja pasar (y aquí choca con la copia ya guardada)
  await rejects(s5(true).saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat }), 'ALREADY_SAVED');

  // 6) Aviso COPY_SAVED al autor, con el receptor como actor
  const notice = (await pool.query("SELECT kind, subject_json FROM social_notifications WHERE user_id = $1 AND kind = 'COPY_SAVED'", [A.userId])).rows;
  assert.equal(notice.length, 1);
  assert.equal(JSON.parse(notice[0].subject_json).beatId, beat);

  // 7) La copia es de solo lectura: sin REPLACE, sin puertas, sin compartir en público ni con descarga
  const vCopy = (await pool.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [V.userId, saved.beatId])).rows[0].v;
  const b = Buffer.alloc(300, 1);
  await rejects(m.ops.createOperation({ ...hdrOf(V), idempotencyKey: key(), intent: { kind: 'REPLACE', beatId: saved.beatId, expectedVersion: vCopy,
    parts: [{ partKey: 'm0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, size: b.length, sha256: sha(b), filename: 'x.mp3', mime: 'audio/mpeg' }] } }), 'COPY_READ_ONLY');
  await assert.rejects(openDoor(m, V, saved.beatId, { kind: 'LINK' }), (e) => e.status === 409 || /saved copy/.test(e.message));
  await assert.rejects(sharing(pool, V, saved.beatId, 'PUBLIC', false), /saved copy/);
  await assert.rejects(sharing(pool, V, saved.beatId, 'PRIVATE', true), /saved copy/);
  await sharing(pool, V, saved.beatId, 'PRIVATE', false);

  // 8) Las copias no ocupan cuota de beats: con límite 1 y una copia, V puede subir uno propio
  const quota1 = keyedOperations(operations, { pool, authority: m.a, resolveAccess: async () => ({ maxBeats: 1 }), fileKeys: m.fileKeys });
  const own = await quota1.createOperation({ ...hdrOf(V), idempotencyKey: key(), intent: { kind: 'IMPORT', metadata: { name: 'Mine' },
    parts: [{ partKey: 'm0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, size: b.length, sha256: sha(b), filename: 'x.mp3', mime: 'audio/mpeg' }] } });
  assert.ok(own.operationId);
  await quota1.cancelOperation({ ...hdrOf(V), operationId: own.operationId });

  // 9) Límite de copias = límite de beats del plan; nombre ocupado → sufijo
  const beat2 = await seedBeat(pool, m, A, 'Haze 2');
  await sharing(pool, A, beat2, 'PUBLIC', true);
  await openDoor(m, A, beat2, { kind: 'PROFILE', beatIds: [] });
  const limited = modules(pool, { maxCopies: 1 }).copies;
  await rejects(limited.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat2 }), 'COPY_LIMIT', (e) => e.detail.used === 1 && e.detail.max === 1);
  await seedBeat(pool, m, V, 'Haze 2'); // V ya tiene un beat con ese nombre
  const second = await save({ beatId: beat2 });
  assert.equal(second.copy.via.kind, 'PROFILE', 'a public profile with downloads allowed saves too, no friendship needed');
  const names = (await m.q.listBeats({ userId: V.userId, query: { limit: '50' } })).items.map((i) => i.name).sort();
  assert.deepEqual(names, ['Haze', 'Haze 2', 'Haze 2 (2)']);

  // 10) La clave del autor destruida no apaga la copia (la retención lleva su propia envoltura)
  const keyId = ownerAccess.encryption.keyId;
  await pool.query("UPDATE catalog_file_keys SET state = 'DESTROYED', wrapped_key = NULL, kek_version = NULL, destroyed_at = now(), destroy_reason = 'lab' WHERE key_id = $1", [keyId]);
  assert.equal((await m.media.issueAccess({ userId: V.userId, fileId: fileV })).encryption.key, ownerAccess.encryption.key);
}));

test('S6b fuente cambiada entre la lectura y la escritura → 409 SOURCE_CHANGED sin escribir nada', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Moving');
  await sharing(pool, A, beat, 'PRIVATE', true);
  const link = await openDoor(m, A, beat, { kind: 'LINK' });
  // Entre tx1 (lectura del dueño) y tx2 (escritura del receptor) el dueño destruye la clave del MASTER: la revalidación con candado lo ve.
  let armed = false;
  const fileKeys = { ...m.fileKeys, rewrapForHolder: (args) => { armed = true; return m.fileKeys.rewrapForHolder(args); } };
  const hooked = { connect: async () => {
    if (armed) { armed = false; await pool.query("UPDATE catalog_file_keys SET state = 'DESTROYED', wrapped_key = NULL, kek_version = NULL, destroyed_at = now(), destroy_reason = 'lab' WHERE user_id = $1", [A.userId]); }
    return pool.connect();
  }, query: (...a) => pool.query(...a) };
  const copies = createSavedCopies({ pool: hooked, authority: auth(hooked), fileKeys, resolveAccess: async () => ({ maxBeats: null }), inbox: createInbox({ pool: hooked }) });
  const before = await written(pool, V.userId);
  await rejects(copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: link.doorToken }), 'SOURCE_CHANGED', (e) => e.status === 409);
  assert.deepEqual(await written(pool, V.userId), before);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM social_notifications WHERE user_id = $1", [A.userId])).rows[0].n, 0, 'no notice without a copy');
}));

test('S6c purga cruzada: el mensaje que la otra parte aún usa queda KEPT; se borra cuando nadie lo usa; la copia libera sus retenciones', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const m = modules(pool);
  const one = await seedBeat(pool, m, A, 'One'); const two = await seedBeat(pool, m, A, 'Two');
  for (const b of [one, two]) await sharing(pool, A, b, 'PRIVATE', true);
  const link = await openDoor(m, A, one, { kind: 'PACK', beatIds: [one, two] });
  const c1 = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: one, doorToken: link.doorToken });
  const c2 = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: two, doorToken: link.doorToken });
  const trash = async (lib, ids) => { const rows = (await pool.query('SELECT beat_id, version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = ANY($2::text[])', [lib.userId, ids])).rows; await m.cmd.trashBeats({ ...hdrOf(lib), idempotencyKey: key(), items: rows.map((r) => ({ beatId: r.beat_id, expectedVersion: r.v })) }); };
  const purgeNow = async (lib, ids) => { await trash(lib, ids); const p = await m.purge.requestPurge({ ...hdrOf(lib), idempotencyKey: key(), beatIds: ids }); await drain(m, pool, lib, ['PURGE']); return m.purge.getPurge({ userId: lib.userId, purgeId: p.purgeId }); };
  const objectStates = async (uid) => (await pool.query('SELECT status FROM catalog_media_objects WHERE user_id = $1', [uid])).rows.map((r) => r.status).sort();
  const reasons = async (uid, purgeId) => (await pool.query('SELECT status, block_reason FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2', [uid, purgeId])).rows.map((r) => `${r.status}:${r.block_reason}`);
  const msgs0 = m.server.messages().length;

  // 1) El autor purga «One»: sale de su catálogo, pero sus mensajes quedan KEPT (la copia de V los usa) y la copia sigue sonando
  const pA = await purgeNow(A, [one]);
  assert.equal(pA.items[0].status, 'PURGED');
  assert.deepEqual(await reasons(A.userId, pA.purgeId), ['BLOCKED:SHARED_OBJECT', 'BLOCKED:SHARED_OBJECT']);
  assert.equal(m.server.messages().length, msgs0, 'no message another user still uses was deleted');
  assert.ok(await m.media.issueAccess({ userId: V.userId, fileId: await currentFile(pool, V.userId, c1.beatId, 'MASTER') }));

  // 2) V purga la copia de «Two» mientras el autor la tiene viva: la copia se libera, el mensaje del autor queda KEPT
  const pV2 = await purgeNow(V, [c2.beatId]);
  assert.equal(pV2.items[0].status, 'PURGED');
  assert.deepEqual(await reasons(V.userId, pV2.purgeId), ['BLOCKED:SHARED_OBJECT', 'BLOCKED:SHARED_OBJECT']);
  assert.equal(m.server.messages().length, msgs0);
  const released = (await pool.query("SELECT state, wrapped_key IS NULL AS gone, kek_version IS NULL AS kek_gone FROM catalog_key_holds WHERE holder_user_id = $1 AND holder_file_id LIKE $2", [V.userId, `cp-%`])).rows;
  assert.equal(released.filter((r) => r.state === 'RELEASED' && r.gone && r.kek_gone).length, 2, 'the purged copy releases its holds and drops their wraps');
  assert.equal((await pool.query("SELECT state FROM catalog_beat_copies WHERE user_id = $1 AND beat_id = $2", [V.userId, c2.beatId])).rows[0].state, 'RELEASED');
  assert.ok(await m.media.issueAccess({ userId: A.userId, fileId: await currentFile(pool, A.userId, two, 'MASTER') }), 'the author keeps playing Two');

  // 3) V purga la copia de «One» cuando el autor ya no la tiene: ya nadie usa esos mensajes → se borran
  const pV1 = await purgeNow(V, [c1.beatId]);
  assert.equal(pV1.cleanup.deleted, 2);
  assert.equal(m.server.messages().length, msgs0 - 2);
  assert.deepEqual((await objectStates(V.userId)).filter((s) => s === 'DELETED').length, 2);
  // y otra vez guardable: una copia liberada no cuenta como ya guardada
  const again = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: two, doorToken: link.doorToken });
  assert.notEqual(again.beatId, c2.beatId);
}));

// S8 — los routers reales de /catalog/v1 y /social/v1 sobre los mismos servicios, como los monta el Cloud. La sesión es un Bearer con el id
// del usuario (el resolvedor de sesiones y CSRF se prueban con el arranque real en social-routes.test.cjs).
async function serveCloud(services) {
  const app = express();
  app.use(express.json());
  const authenticate = (req, res) => {
    const found = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
    if (!found) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
    return { id: found[1] };
  };
  const getActor = (_req, user) => ({ userId: user.id, sessionHash: 'a'.repeat(64) });
  app.use(createCatalogRouter({ ...services, authenticate, getActor }));
  app.use(createSocialRouter({ social: services.social ?? null, authenticate, getActor }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const call = async (lib, method, route, { headers = {}, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method,
      headers: { authorization: `Bearer ${lib.userId}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { call, close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); } };
}

test('S8 por HTTP: amigos → guardar por un enlace con descarga → el autor lo ve en su Inbox → dejan de ser amigos y la copia sigue sonando; bandera apagada → 404', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  await pool.query('UPDATE users SET email = NULL WHERE id = ANY($1::text[])', [[A.userId, V.userId]]); // cuentas sin correo: piden amistad sin verificarlo
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Haze');
  await sharing(pool, A, beat, 'PRIVATE', true);
  const social = buildSocial({ pool });
  const base = { authority: m.a, queries: m.q, commands: m.cmd, media: m.media, doors: buildDoors({ enabled: true, pool, authority: m.a, fileKeys: m.fileKeys }) };
  const copies = createSavedCopies({ pool, authority: m.a, fileKeys: m.fileKeys, resolveAccess: async () => ({ maxBeats: 20 }), inbox: social.inbox });
  const write = (lib) => ({ 'idempotency-key': key(), 'x-catalog-era': lib.era, 'x-catalog-epoch': lib.epoch });
  const cardOf = (lib) => ({ userId: lib.userId, handle: `user${lib.userId}`, displayName: `user${lib.userId}`, avatar: null });

  // Bandera apagada: ni /social/v1 ni guardar existen, y /context lo dice
  const off = await serveCloud(base);
  try {
    assert.equal((await off.call(V, 'GET', '/catalog/v1/context')).body.capabilities.social, false);
    assert.deepEqual([(await off.call(V, 'GET', '/social/v1/inbox/summary')).status, (await off.call(V, 'POST', '/catalog/v1/copies', { headers: write(V), body: { ownerId: A.userId, beatId: beat } })).status], [404, 404]);
  } finally { await off.close(); }

  const on = await serveCloud({ ...base, social, copies });
  try {
    assert.equal((await on.call(V, 'GET', '/catalog/v1/context')).body.capabilities.social, true);
    // Amigos: V pide, A acepta
    const asked = await on.call(V, 'POST', '/social/v1/friends/requests', { headers: { 'idempotency-key': key() }, body: { userId: A.userId } });
    assert.deepEqual([asked.status, asked.body.state], [201, 'PENDING']);
    assert.equal((await on.call(A, 'POST', `/social/v1/friends/requests/${asked.body.requestId}/accept`, { headers: { 'idempotency-key': key() } })).status, 200);
    assert.deepEqual((await on.call(V, 'GET', `/social/v1/relationship/${A.userId}`)).body, { relationship: 'FRIEND' });

    // A comparte por un enlace con descarga; V lo escucha y lo guarda
    const door = await on.call(A, 'POST', '/catalog/v1/doors', { headers: write(A), body: { kind: 'LINK', mode: 'OPEN', rights: 'LISTEN_DOWNLOAD', beatIds: [beat] } });
    assert.equal(door.status, 201);
    const shared = { ownerId: A.userId, beatId: beat, doorToken: door.body.doorToken };
    assert.equal((await on.call(V, 'POST', `/catalog/v1/shared/${A.userId}/beats/${beat}/files/MASTER/access`, { body: { doorToken: door.body.doorToken } })).status, 201);
    assert.equal((await on.call(V, 'POST', '/catalog/v1/copies', { headers: write(V), body: { ownerId: A.userId, beatId: beat } })).status, 404, 'sin una puerta no hay nada que guardar, aunque sean amigos');
    assert.equal((await on.call(V, 'POST', '/catalog/v1/copies', { body: shared })).status, 428);
    const headers = write(V);
    const saved = await on.call(V, 'POST', '/catalog/v1/copies', { headers, body: shared });
    assert.deepEqual([saved.status, saved.body.replay, saved.body.copy.via], [201, false, { doorId: door.body.door.doorId, kind: 'LINK' }]);
    const again = await on.call(V, 'POST', '/catalog/v1/copies', { headers, body: shared });
    assert.deepEqual([again.status, again.body.replay, again.body.beatId], [200, true, saved.body.beatId]);
    const twice = await on.call(V, 'POST', '/catalog/v1/copies', { headers: write(V), body: shared });
    assert.deepEqual([twice.status, twice.body.code, twice.body.detail], [409, 'ALREADY_SAVED', { beatId: saved.body.beatId }]);

    // La copia está en la biblioteca de V con su procedencia
    const list = await on.call(V, 'GET', '/catalog/v1/beats');
    assert.deepEqual(list.body.items.map((i) => [i.id, i.name, typeof i.copy.savedAt]), [[saved.body.beatId, 'Haze', 'string']]);
    const detail = await on.call(V, 'GET', `/catalog/v1/beats/${saved.body.beatId}`);
    assert.deepEqual([detail.body.copy.sourceBeatId, detail.body.copy.source], [beat, { userId: A.userId, handle: `user${A.userId}` }]);

    // El autor lo ve en su Inbox, con quien guardó
    assert.equal((await on.call(A, 'GET', '/social/v1/inbox/summary')).body.unread, 1);
    const inbox = await on.call(A, 'GET', '/social/v1/inbox');
    assert.deepEqual(inbox.body.items.map((n) => [n.kind, n.count, n.subject, n.actions]), [['COPY_SAVED', 1, { beatId: beat, name: 'Haze', actors: [cardOf(V)] }, []]]);

    // Dejan de ser amigos: la copia se queda y sigue sonando
    assert.equal((await on.call(V, 'DELETE', `/social/v1/friends/${A.userId}`)).status, 204);
    assert.deepEqual((await on.call(V, 'GET', `/social/v1/relationship/${A.userId}`)).body, { relationship: 'NONE' });
    const fileV = await currentFile(pool, V.userId, saved.body.beatId, 'MASTER');
    const access = await on.call(V, 'POST', `/catalog/v1/files/${fileV}/access`, { headers: { 'x-catalog-epoch': V.epoch } });
    assert.equal(access.status, 201);
    assert.match(access.body.encryption.keyId, /^[0-9a-f-]{36}$/);
    assert.equal((await on.call(A, 'POST', `/catalog/v1/files/${fileV}/access`, { headers: { 'x-catalog-epoch': A.epoch } })).status, 404, 'la copia es de V');
  } finally { await on.close(); }
}));
