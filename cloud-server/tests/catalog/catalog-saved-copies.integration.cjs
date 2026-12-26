'use strict';
// Copias guardadas contra PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`): dueño A, receptor V, archivos sembrados
// como el navegador (Direct B sobre el Telegram FAKE) y las piezas reales: door-store, saved-copies, file-keys, media, queries, purge y el Inbox.
// Cubre: sin puerta / token ajeno / beat propio → 404 idéntico; INBOX entre no amigos con el grafo real; guardar por
// LINK; repetición idempotente y clave reutilizada; ALREADY_SAVED; COPY_LIMIT; sufijo de nombre; fuente cambiada entre la lectura y
// la escritura (409 sin escribir nada); la copia suena con la clave del autor DESTROYED; MAIN de la copia; la cuota no cuenta copias; proyección
// (lista y detalle); copia de solo lectura (REPLACE, puertas, compartir); aviso COPY_SAVED; purga cruzada (KEPT mientras el otro vive, borrado
// cuando nadie lo usa; retenciones liberadas). Etiqueta FAKE: sin proveedor real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const operations = require('../../catalog/operations.js');
const prefixPacks = require('../../catalog/prefix-packs.js');
const { keyedOperations } = require('../helpers/catalog-file-keys.cjs');
const { insertDoorInTx } = require('../../catalog/door-store.js');
const { ensureProfileInTx } = require('../../catalog/profiles.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createSavedCopies } = require('../../catalog/saved-copies.js');
const { createInbox } = require('../../social/inbox.js');
const { prepareLab, auth, modules, nativeLibrary, hdrOf, drain, seedBeat, sharing, openDoor, purchaseDoor, linkFor, packFor, currentFile, key, sha } = require('../helpers/catalog-copies-lab.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 10 });
  try {
    await mig.applyMigrations(pool);
    await prepareLab(pool);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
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

test('S6b guardar: solo con acceso vigente; idempotencia, ya guardada, límite, nombre libre; la copia suena con la clave del autor', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Haze');
  const save = (over = {}) => m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat, ...over });
  let denied = null;
  const hidden = async (over, label) => rejects(save(over), 'NOT_FOUND', (e) => { denied ??= e.message; assert.deepEqual([e.status, e.detail, e.message], [404, {}, denied], label); return true; });
  const before = await written(pool, V.userId);

  // 1) Negativas indistinguibles: sin puerta, token ajeno, lo propio
  await hidden({}, 'no door');
  const firstLink = await linkFor(m, A, beat);
  const link = await linkFor(m, A, beat);
  assert.deepEqual(link, firstLink, 'requesting the same link is stable');
  await hidden({ doorToken: crypto.randomBytes(32).toString('base64url') }, 'wrong token');
  await hidden({ beatId: 'b-missing', doorToken: link.doorToken }, 'unknown beat');
  await rejects(m.copies.saveCopy({ ...hdrOf(A), idempotencyKey: key(), ownerId: A.userId, beatId: beat }), 'NOT_FOUND');
  await rejects(save({ doorToken: 'short' }), 'INPUT_INVALID');

  // 2) La puerta existe y el destinatario es miembro. Sin amistad sigue cerrada.
  const inboxDoor = await openDoor(m, A, beat, { kind: 'INBOX', mode: 'RESTRICTED' });
  await m.doorStore.addMember({ ...hdrOf(A), idempotencyKey: key(), doorId: inboxDoor.door.doorId, memberUserId: V.userId, expectedVersion: inboxDoor.door.version });
  await sharing(pool, A, beat, 'PRIVATE');
  await hidden({}, 'not friends');
  await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES ($1,$2)', [A.userId, V.userId].sort());
  assert.deepEqual(await written(pool, V.userId), before, 'nothing was written by any refusal');

  // 3) Guardar por el enlace: beat nuevo del receptor con el MP3 (y la portada, si la hay), mismos mensajes, retenciones y procedencia; sin stems
  const k1 = key();
  const saved = await save({ idempotencyKey: k1, doorToken: link.doorToken });
  assert.equal(saved.replay, false);
  assert.deepEqual([saved.slots, saved.copy.sourceOwnerId, saved.copy.sourceBeatId, saved.copy.via], [['MASTER'], A.userId, beat, { doorId: inboxDoor.door.doorId, kind: 'INBOX' }]); // con varias puertas, la de menor prioridad (INBOX antes que LINK)
  assert.match(saved.beatId, /^b-/);
  const after = await written(pool, V.userId);
  assert.deepEqual([after.beats, after.holds, after.copies, after.requests], [1, 1, 1, 1]);
  const objA = (await pool.query(`SELECT o.chat_id, o.message_id::text AS m, o.document_id FROM catalog_media_objects o JOIN catalog_part_locations l ON l.user_id = o.user_id AND l.object_id = o.object_id
    JOIN catalog_current_files cf ON cf.user_id = l.user_id AND cf.file_id = l.file_id WHERE o.user_id = $1 AND cf.beat_id = $2 AND cf.slot_key = 'MASTER'`, [A.userId, beat])).rows;
  const objV = (await pool.query('SELECT chat_id, message_id::text AS m, document_id FROM catalog_media_objects WHERE user_id = $1 ORDER BY message_id', [V.userId])).rows;
  assert.deepEqual(objV, objA, "the copy names the same Telegram message as the author's MP3: no byte moved, and no stem");
  assert.equal((await pool.query("SELECT active_count::int AS n FROM catalog_libraries WHERE user_id = $1", [V.userId])).rows[0].n, 1);

  // la copia suena y se descarga con la clave del autor, envuelta para V; tampoco depende de la fila del autor una vez destruida
  const fileA = await currentFile(pool, A.userId, beat, 'MASTER');
  const fileV = await currentFile(pool, V.userId, saved.beatId, 'MASTER');
  const ownerAccess = await m.media.issueAccess({ userId: A.userId, fileId: fileA });
  const copyAccess = await m.media.issueAccess({ userId: V.userId, fileId: fileV });
  assert.equal(copyAccess.encryption.key, ownerAccess.encryption.key);
  assert.equal(copyAccess.encryption.keyId, ownerAccess.encryption.keyId);
  await rejects(m.media.issueAccess({ userId: A.userId, fileId: fileV }), 'NOT_FOUND');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key <> 'MASTER'", [V.userId, saved.beatId])).rows[0].n, 0,
    'the stems stay with the author: only a purchase or a collaboration copies them');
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
  // Entre amigos la puerta INBOX sí deja pasar (y aquí choca con la copia ya guardada)
  await rejects(m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat }), 'ALREADY_SAVED');

  // 6) Aviso COPY_SAVED al autor, con el receptor como actor
  const notice = (await pool.query("SELECT kind, subject_json FROM social_notifications WHERE user_id = $1 AND kind = 'COPY_SAVED'", [A.userId])).rows;
  assert.equal(notice.length, 1);
  assert.equal(JSON.parse(notice[0].subject_json).beatId, beat);

  // 7) La copia es de solo lectura: sin REPLACE, sin puertas, sin compartir en público ni con descarga
  const vCopy = (await pool.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [V.userId, saved.beatId])).rows[0].v;
  const b = Buffer.alloc(300, 1);
  await rejects(m.ops.createOperation({ ...hdrOf(V), idempotencyKey: key(), intent: { kind: 'REPLACE', beatId: saved.beatId, expectedVersion: vCopy,
    parts: [{ partKey: 'm0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, size: b.length, sha256: sha(b), filename: 'x.mp3', mime: 'audio/mpeg' }] } }), 'COPY_READ_ONLY');
  await assert.rejects(linkFor(m, V, saved.beatId), (e) => e.status === 409 || /saved copy/.test(e.message));
  // La copia se rechaza antes que el tamaño (un Quick Pack lleva 2 o más beats): no es PACK_TOO_SMALL.
  await assert.rejects(packFor(m, V, [saved.beatId]), (e) => e.code === 'COPY_NOT_SHAREABLE');
  await assert.rejects(openDoor(m, V, saved.beatId, { kind: 'INBOX', mode: 'RESTRICTED' }), (e) => e.status === 409 || /saved copy/.test(e.message));
  await assert.rejects(sharing(pool, V, saved.beatId, 'PUBLIC'), /saved copy/);
  await sharing(pool, V, saved.beatId, 'PRIVATE');

  // 8) Las copias no ocupan cuota de beats: con límite 1 y una copia, V puede subir uno propio
  const quota1 = keyedOperations(operations, { pool, authority: m.a, resolveAccess: async () => ({ maxBeats: 1 }), fileKeys: m.fileKeys });
  const own = await quota1.createOperation({ ...hdrOf(V), idempotencyKey: key(), intent: { kind: 'IMPORT', metadata: { name: 'Mine' },
    parts: [{ partKey: 'm0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, size: b.length, sha256: sha(b), filename: 'x.mp3', mime: 'audio/mpeg' }] } });
  assert.ok(own.operationId);
  await quota1.cancelOperation({ ...hdrOf(V), operationId: own.operationId });

  // 9) Límite de copias = límite de beats del plan; nombre ocupado → sufijo
  const beat2 = await seedBeat(pool, m, A, 'Haze 2');
  await sharing(pool, A, beat2, 'PUBLIC');
  await createLibraryTx({ pool, authority: m.a, variant: 'test' }).mutate(A.userId, { era: A.era, epoch: A.epoch }, ({ client, uid }) => ensureProfileInTx(client, { uid, insertDoorInTx }));
  const profile = (await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [A.userId])).rows[0];
  const profileOwner = '@' + profile.handle;
  const link2 = await linkFor(m, A, beat2);
  const limited = modules(pool, { maxCopies: 1 }).copies;
  await rejects(limited.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat2, doorToken: link2.doorToken }), 'COPY_LIMIT', (e) => e.detail.used === 1 && e.detail.max === 1);
  await seedBeat(pool, m, V, 'Haze 2'); // V ya tiene un beat con ese nombre
  const { shareOwnerRef } = require('../../catalog/door-store');
  const linkHash = require('../../catalog/door-tokens').tokenHashOf(link2.doorToken);
  await hidden({ beatId: beat2, doorToken: link2.doorToken, ownerId: shareOwnerRef(linkHash, V.userId) }, 'wrong public owner');
  const second = await save({ beatId: beat2, doorToken: link2.doorToken, ownerId: shareOwnerRef(linkHash, A.userId) });
  assert.deepEqual(second.copy.via, { doorId: link2.linkId, kind: 'LINK' }, 'a link saves, no friendship needed');
  const names = (await m.q.listBeats({ userId: V.userId, query: { limit: '50' } })).items.map((i) => i.name).sort();
  assert.deepEqual(names, ['Haze', 'Haze 2', 'Haze 2 (2)']);

  const third = await seedBeat(pool, m, A, 'Profile beat');
  await sharing(pool, A, third, 'PRIVATE');
  await hidden({ ownerId: profileOwner, beatId: third }, 'private beat');
  await sharing(pool, A, third, 'PUBLIC');
  const copy = await save({ ownerId: profileOwner, beatId: third });
  assert.equal(copy.copy.via.kind, 'PROFILE');
  await rejects(save({ beatId: third }), 'ALREADY_SAVED', e => e.detail.beatId === copy.beatId);

  // 10) La clave del autor destruida no apaga la copia (la retención lleva su propia envoltura)
  const keyId = ownerAccess.encryption.keyId;
  await pool.query("UPDATE catalog_file_keys SET state = 'DESTROYED', wrapped_key = NULL, kek_version = NULL, destroyed_at = now(), destroy_reason = 'lab' WHERE key_id = $1", [keyId]);
  assert.equal((await m.media.issueAccess({ userId: V.userId, fileId: fileV })).encryption.key, ownerAccess.encryption.key);
}));

test('S6b una compra (o una colaboración) copia también los stems; quien no compró, solo el MP3', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool); const W = await nativeLibrary(pool);
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Bought');
  const purchase = { door: await purchaseDoor(pool, m, A, beat, [V.userId]) };
  const link = await linkFor(m, A, beat);
  const bought = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: link.doorToken });
  assert.deepEqual([bought.slots, bought.copy.via], [['FILES:0', 'MASTER'], { doorId: purchase.door.doorId, kind: 'PURCHASE' }]);
  assert.equal((await m.media.issueAccess({ userId: V.userId, fileId: await currentFile(pool, V.userId, bought.beatId, 'FILES:0') })).role, 'WAV', 'the stems come with a purchase');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_key_holds WHERE holder_user_id = $1', [V.userId])).rows[0].n, 2);
  const visitor = await m.copies.saveCopy({ ...hdrOf(W), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: link.doorToken });
  assert.deepEqual([visitor.slots, visitor.copy.via.kind], [['MASTER'], 'LINK'], 'the same link, without the purchase: only the MP3');
}));

test('S6b fuente cambiada entre la lectura y la escritura → 409 SOURCE_CHANGED sin escribir nada', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Moving');
  await sharing(pool, A, beat, 'PRIVATE');
  const link = await linkFor(m, A, beat);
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
  for (const b of [one, two]) await sharing(pool, A, b, 'PRIVATE');
  const link = await packFor(m, A, [one, two]);
  const c1 = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: one, doorToken: link.doorToken });
  const c2 = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: two, doorToken: link.doorToken });
  const trash = async (lib, ids) => { const rows = (await pool.query('SELECT beat_id, version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = ANY($2::text[])', [lib.userId, ids])).rows; await m.cmd.trashBeats({ ...hdrOf(lib), idempotencyKey: key(), items: rows.map((r) => ({ beatId: r.beat_id, expectedVersion: r.v })) }); };
  const purgeNow = async (lib, ids) => { await trash(lib, ids); const p = await m.purge.requestPurge({ ...hdrOf(lib), idempotencyKey: key(), beatIds: ids }); await drain(m, pool, lib, ['PURGE']); return m.purge.getPurge({ userId: lib.userId, purgeId: p.purgeId }); };
  const objectStates = async (uid) => (await pool.query('SELECT status FROM catalog_media_objects WHERE user_id = $1', [uid])).rows.map((r) => r.status).sort();
  const reasons = async (uid, purgeId) => (await pool.query('SELECT status, block_reason FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2', [uid, purgeId])).rows.map((r) => `${r.status}:${r.block_reason}`).sort();
  const msgs0 = m.server.messages().length;

  // 1) El autor purga «One»: sale de su catálogo; el mensaje del MP3 queda KEPT (la copia de V lo usa) y la copia sigue sonando. El de los
  //    stems no viajó con la copia (un pack solo da el MP3 y su portada): nadie más lo usa y se borra.
  const pA = await purgeNow(A, [one]);
  assert.equal(pA.items[0].status, 'PURGED');
  assert.deepEqual(await reasons(A.userId, pA.purgeId), ['BLOCKED:SHARED_OBJECT', 'DELETED:null']);
  assert.equal(m.server.messages().length, msgs0 - 1, 'only the stem nobody else uses was deleted');
  assert.ok(await m.media.issueAccess({ userId: V.userId, fileId: await currentFile(pool, V.userId, c1.beatId, 'MASTER') }));

  // 2) V purga la copia de «Two» mientras el autor la tiene viva: la copia se libera, el mensaje del autor queda KEPT
  const pV2 = await purgeNow(V, [c2.beatId]);
  assert.equal(pV2.items[0].status, 'PURGED');
  assert.deepEqual(await reasons(V.userId, pV2.purgeId), ['BLOCKED:SHARED_OBJECT']);
  assert.equal(m.server.messages().length, msgs0 - 1);
  const released = (await pool.query("SELECT state, wrapped_key IS NULL AS gone, kek_version IS NULL AS kek_gone FROM catalog_key_holds WHERE holder_user_id = $1 AND holder_file_id LIKE $2", [V.userId, `cp-%`])).rows;
  assert.equal(released.filter((r) => r.state === 'RELEASED' && r.gone && r.kek_gone).length, 1, 'the purged copy releases its hold and drops its wrap');
  assert.equal((await pool.query("SELECT state FROM catalog_beat_copies WHERE user_id = $1 AND beat_id = $2", [V.userId, c2.beatId])).rows[0].state, 'RELEASED');
  assert.ok(await m.media.issueAccess({ userId: A.userId, fileId: await currentFile(pool, A.userId, two, 'MASTER') }), 'the author keeps playing Two');

  // 3) V purga la copia de «One» cuando el autor ya no la tiene: ya nadie usa esos mensajes → se borran
  const pV1 = await purgeNow(V, [c1.beatId]);
  assert.equal(pV1.cleanup.deleted, 1);
  assert.equal(m.server.messages().length, msgs0 - 2);
  assert.deepEqual((await objectStates(V.userId)).filter((s) => s === 'DELETED').length, 1);
  // y otra vez guardable: una copia liberada no cuenta como ya guardada
  const again = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: two, doorToken: link.doorToken });
  assert.notEqual(again.beatId, c2.beatId);
}));

test('hacer públicos todos los beats: la copia guardada se queda privada y los propios sí cambian', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Haze');
  const saved = await m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: (await linkFor(m, A, beat)).doorToken });
  const mine = await seedBeat(pool, m, V, 'Mine');
  const set = await m.q.createQuerySet({ userId: V.userId, query: {}, consumer: { id: 'tab', kind: 'SELECTION' } });
  while ((await m.q.stepQuerySet({ userId: V.userId, setId: set.setId, batch: 240 })).status === 'BUILDING');
  const sel = await m.cmd.createSelection({ ...hdrOf(V), setId: set.setId, sort: 'manual', defaultSelected: true, consumerId: 'tab' });
  const op = await m.cmd.createOperation({ ...hdrOf(V), idempotencyKey: key(), kind: 'BULK_PATCH', selectionId: sel.selectionId, selectionVersion: '0', sharing: { privacy: 'PUBLIC' } });
  let step;
  do step = await m.cmd.stepOperation({ ...hdrOf(V), operationId: op.operationId }); while (['QUEUED', 'RUNNING'].includes(step.status));
  assert.deepEqual([step.status, step.progress.confirmed, step.progress.notExecuted], ['PARTIAL', 1, 1]);
  const skipped = (await pool.query("SELECT beat_id, detail FROM catalog_operation_batch_items WHERE user_id = $1 AND operation_id = $2 AND result = 'NOT_EXECUTED'", [V.userId, op.operationId])).rows;
  assert.deepEqual(skipped, [{ beat_id: saved.beatId, detail: 'COPY_NOT_SHAREABLE' }]);
  const open = (await pool.query("SELECT beat_id FROM catalog_beat_sharing WHERE owner_user_id = $1 AND privacy = 'PUBLIC'", [V.userId])).rows;
  assert.deepEqual(open, [{ beat_id: mine }]);
  const version = (await pool.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [V.userId, saved.beatId])).rows[0].v;
  await rejects(m.cmd.patchBeat({ ...hdrOf(V), idempotencyKey: key(), beatId: saved.beatId, expectedVersion: version, sharing: { privacy: 'PUBLIC' } }), 'COPY_NOT_SHAREABLE');
}));
