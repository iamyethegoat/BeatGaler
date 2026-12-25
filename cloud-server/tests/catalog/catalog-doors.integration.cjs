'use strict';
// Puertas contra PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`): dueño A, visitante V y otro dueño B, archivos
// sembrados como el navegador (Direct B sobre el Telegram FAKE) y las piezas reales: door-store (hechos y órdenes) y shared-media (acceso).
// Cubre: beat PRIVATE sin puerta, LINK con token bueno y malo, PACK, PROFILE con beat público y privado, descarga
// o la puerta (COWORK, PACK), puerta revocada, caducada, aún no abierta y apagada (PACK y LINK por share-store), miembro quitado, puerta de otro dueño ignorada, papelera, cuarentena del
// dueño (404 al visitante, 409 al dueño), idempotencia, versión, guardia BGN04 y la clave ausente de errores y logs. Etiqueta FAKE: sin
// proveedor real.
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
const selectionMod = require('../../catalog/selection.js');
const { createCatalogWorker } = require('../../catalog/worker.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const { createDirectSeeder } = require('../helpers/catalog-direct-seeder.cjs');
const mediaMod = require('../../catalog/media.js');
const { createFakeTelegramServer } = require('../helpers/catalog-fake-mtproto.cjs');
const { seedDrawer, testDrawers, testFileKeys, testKeyring, withTestKeys } = require('../helpers/catalog-file-keys.cjs');
const graph = require('../../social/graph');
const { createCowork } = require('../../catalog/cowork');
const { createCoworkEdits } = require('../../catalog/cowork-edits');
const { createHistory } = require('../../catalog/history');
const { requireCoworkEditInTx, requirePlan } = require('../../catalog/cowork-access');
const { createInbox } = require('../../social/inbox');
const { createFolders } = require('../../catalog/folders');
const catalogConfig = { historyEnabled: true, coworkEnabled: true };
const { buildDoors } = require('../../catalog/shared-media.js');
const { loadDoorKinds, doorCommands, insertDoorInTx } = require('../../catalog/door-store.js');
const { ensureProfileInTx } = require('../../catalog/profiles.js');
const { DOOR_KINDS } = require('../../catalog/doors.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createShareStore } = require('../../catalog/share-store.js');
const { createDoorTokens } = require('../../catalog/door-tokens.js');
const { catalogLimits } = require('../../access-runtime.js');
const { purchaseDoor } = require('../helpers/catalog-copies-lab.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const H = sha('x');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;
const newToken = () => crypto.randomBytes(16).toString('base64url');
// PACK y LINK los crea share-store (door-store responde KIND_MANAGED); el token sale de la ruta /p/<token> o /l/<token>.
function sharesOf(pool, a) {
  const libraryTx = createLibraryTx({ pool, authority: a, variant: 'doors' });
  return createShareStore({ libraryTx, doorCommands: doorCommands(libraryTx), tokens: createDoorTokens({ keyring: testKeyring() }),
    resolveAccess: async () => catalogLimits(null), selections: selectionMod.selectedBeatIdsInTx });
}
const tokenOf = (path) => path.slice(3);

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 10 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
    await seedDrawer(pool);
    return await fn(pool, h);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool });
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
function modules(pool) {
  const a = auth(pool);
  const fileKeys = testFileKeys();
  const client = createFakeTelegramServer().session({ selfId: '20' });
  const gateway = { ...telegramOp.createOperatorTelegram({ client, sdk, senderId: '20', botId: 'Bot20', resolvePeer: async (chatId) => ({ peer: peerOf(chatId), channel: true }) }), client };
  const ops = withTestKeys(operations.createCatalogOperations({ pool, authority: a, resolveAccess: async () => ({ maxBeats: null }), drawers: testDrawers(), fileKeys }));
  const q = queries.createCatalogQueries({ pool, authority: a, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const cmd = commands.createCatalogCommands({ pool, authority: a });
  const transport = createDirectSeeder({ pool, authority: a, operations: ops, browser: gateway });
  const worker = createCatalogWorker({ pool, operations: ops, queries: q, commands: cmd, transport: gateway, owner: 'w', options: { globalConcurrency: 2, renewEveryMs: 100_000 } });
  const media = mediaMod.createCatalogMedia({ pool, authority: a, fileKeys });
  return { a, fileKeys, ops, cmd, transport, worker, media };
}
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch, generationId: ctx.generation_id };
}
const hdrOf = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
// Un beat con MASTER (el MP3, que abre cualquier puerta) y FILES:0 (stems: solo compra o colaboración), subido como el navegador y confirmado.
async function seedBeat(pool, m, lib, name, { artwork = false } = {}) {
  const hdr = hdrOf(lib);
  const master = crypto.randomBytes(5000); const wav = crypto.randomBytes(7000);
  const part = (partKey, slotKey, role, bytes, filename, mime) => ({ partKey, slotKey, role, partIndex: 0, size: bytes.length, sha256: sha(bytes), filename, mime });
  const parts = [part('m0', 'MASTER', 'MASTER', master, 'beat.mp3', 'audio/mpeg'), part('w0', 'FILES:0', 'WAV', wav, 'beat.wav', 'audio/wav')];
  const files = [['m0', master], ['w0', wav]];
  if (artwork) {
    const art = crypto.randomBytes(2000);
    parts.push(part('a0', 'ARTWORK', 'ARTWORK', art, 'cover.png', 'image/png'));
    files.push(['a0', art]);
  }
  const op = await m.ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'IMPORT', parts, metadata: { name } } });
  for (const [k, bytes] of files) {
    const cap = await m.transport.issueUploadCapability({ ...hdr, operationId: op.operationId, partKey: k });
    assert.equal((await m.transport.uploadPart({ ...hdr, token: cap.token, stream: Readable.from([bytes]) })).status, 200);
  }
  for (let i = 0; i < 6; i++) { await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [lib.userId]); await m.worker.runOnce({ kinds: ['TRANSFER_VERIFY'] }); }
  assert.equal((await m.ops.commitOperation({ ...hdr, operationId: op.operationId })).status, 200);
  return op.beatId;
}
const beatVersion = async (pool, lib, beatId) => (await pool.query('SELECT version::text AS version FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId])).rows[0].version;
const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
function spyConsole() {
  const lines = []; const saved = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  const text = (x) => { if (x instanceof Error) return `${x.message} ${x.stack}`; try { return JSON.stringify(x); } catch { return String(x); } };
  for (const k of Object.keys(saved)) console[k] = (...a) => lines.push(a.map(text).join(' '));
  return { lines, restore: () => Object.assign(console, saved) };
}

test('S7: PATCH del invitado comparte CAS, protege la portada anterior y deduplica después de autorizar', () => withDb(async (pool) => {
  const owner = await nativeLibrary(pool);
  const guest = await nativeLibrary(pool);
  const otherGuest = await nativeLibrary(pool);
  const m = modules(pool);
  const beatId = await seedBeat(pool, m, owner, 'Edit', { artwork: true });
  const hdr = hdrOf(owner);
  const resolveAccess = async () => catalogLimits(null);
  const libraryTx = createLibraryTx({ pool, authority: m.a, variant: 'cowork-edits' });
  const ports = { pool, libraryTx, catalogConfig, resolveAccess };
  const { doorStore } = buildDoors({ ...ports, enabled: true, authority: m.a, keyring: testKeyring(), fileKeys: m.fileKeys });
  const cowork = createCowork({ ...ports, graph, inbox: createInbox({ pool }) });
  // Solo carpetas (decisión del propietario, 19-dic-2026): el beat se comparte por su carpeta.
  const { folder: shared } = await createFolders({ libraryTx }).create({ ...hdr, idempotencyKey: key(), name: 'Edit', beatIds: [beatId] });
  const acceptFor = async (friendId) => {
    await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES(least($1::text,$2::text),greatest($1::text,$2::text))', [owner.userId, friendId]);
    const { grantId } = await cowork.invite({ ...hdr, friendId, folderId: shared.folderId, idempotencyKey: key() });
    const { version: grantVersion } = await cowork.accept({ ...hdr, userId: friendId, grantId, ifMatch: '"1"', idempotencyKey: key() });
    return { grantId, grantVersion };
  };
  const { grantId, grantVersion } = await acceptFor(guest.userId);
  const otherGrant = await acceptFor(otherGuest.userId);
  await pool.query('UPDATE catalog_beats SET version=12 WHERE user_id=$1 AND beat_id=$2', [owner.userId, beatId]);
  const [cover] = (await pool.query("SELECT file_id FROM catalog_current_files WHERE user_id=$1 AND beat_id=$2 AND slot_key='ARTWORK'", [owner.userId, beatId])).rows;
  const { rows: [{ revision }] } = await pool.query('SELECT revision::text FROM catalog_libraries WHERE user_id=$1', [owner.userId]);
  const input = { ...hdr, userId: guest.userId, beatId, grantId, grantVersion, ifMatch: '"12"', idempotencyKey: key(),
    patch: { tags: ['night'], artwork: null } };
  const edits = createCoworkEdits({ ...ports, doorStore, lockUsers: graph.lockUsers });
  for (const override of [
    { sharing: { privacy: 'PUBLIC' } }, { items: [{ beatId }] }, { kind: 'BULK_PATCH' },
    { patch: { sharing: null } }, { patch: { rating: 5 } }, { patch: { folderId: 'elsewhere' } },
  ]) await rejects(edits.patchBeat({ ...input, ...override }), 'INPUT_INVALID');
  await rejects(edits.patchBeat({ ...input, ifMatch: undefined }), 'PRECONDITION_REQUIRED');
  await rejects(edits.patchBeat({ ...input, ifMatch: 'W/"12"' }), 'INPUT_INVALID');
  await rejects(edits.patchBeat({ ...input, grantVersion: '1' }), 'VERSION_CONFLICT');
  for (const flag of ['historyEnabled', 'coworkEnabled']) {
    const off = createCoworkEdits({ ...ports, catalogConfig: { ...catalogConfig, [flag]: false } });
    await rejects(off.patchBeat(input), 'NOT_FOUND');
  }

  // The guest holds the library lock while the owner starts a mutation on another connection.
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const contender = Promise.withResolvers();
  const racing = createCoworkEdits({ ...ports, doorStore, async lockUsers(client, ...ids) {
    await graph.lockUsers(client, ...ids);
    entered.resolve(client);
    await resume.promise;
  } });
  const cmd = commands.createCatalogCommands({ pool, catalogConfig, authority: { ...m.a, requireLibraryForMutation(client, headers) {
    contender.resolve(client);
    return m.a.requireLibraryForMutation(client, headers);
  } } });
  const ownerPatch = { ...hdr, beatId, idempotencyKey: input.idempotencyKey, expectedVersion: '12', patch: { name: 'Owner retry' } };
  const first = racing.patchBeat(input);
  const guestConnection = await Promise.race([entered.promise, first]);
  const second = cmd.patchBeat(ownerPatch);
  const ownerConflict = rejects(second, 'VERSION_CONFLICT', e => e.detail.current_version === '13');
  try {
    assert.notEqual(await Promise.race([contender.promise, second]), guestConnection);
  } finally { resume.resolve(); }
  const [effect] = await Promise.all([first, ownerConflict]);
  assert.deepEqual(effect, { beatId, version: '13', revision: String(BigInt(revision) + 1n), noop: false, replay: false });
  assert.equal(await beatVersion(pool, owner, beatId), '13');
  assert.deepEqual(await edits.patchBeat(input), { ...effect, replay: true });
  await rejects(edits.patchBeat({ ...input, patch: { name: 'Changed request' } }), 'IDEMPOTENCY_MISMATCH');
  const noOp = { ...input, ifMatch: '"13"', idempotencyKey: key() };
  const unchanged = { ...effect, noop: true };
  assert.deepEqual(await edits.patchBeat(noOp), unchanged);
  assert.deepEqual(await edits.patchBeat(noOp), { ...unchanged, replay: true });
  const otherNoOp = { ...noOp, ...otherGrant, userId: otherGuest.userId };
  assert.deepEqual(await edits.patchBeat(otherNoOp), unchanged);
  assert.deepEqual(await edits.patchBeat(otherNoOp), { ...unchanged, replay: true });

  const history = await pool.query(`SELECT h.history_id, h.beat_version::text AS version, h.changed_json, f.file_id, v.status
    FROM catalog_beat_history h JOIN catalog_history_files f USING(user_id,generation_id,beat_id,history_id)
    JOIN catalog_file_versions v USING(user_id,generation_id,beat_id,file_id)
    WHERE h.user_id=$1 AND h.beat_id=$2 AND f.slot_key='ARTWORK'`, [owner.userId, beatId]);
  assert.equal(history.rowCount, 1);
  const [snapshot] = history.rows;
  assert.deepEqual([snapshot.version, snapshot.file_id, snapshot.status], ['12', cover.file_id, 'RETIRED']);
  assert.deepEqual(JSON.parse(snapshot.changed_json), { fields: ['tags'], slots: ['ARTWORK'] });
  const audit = () => pool.query('SELECT actor_id, from_version::text, to_version::text FROM catalog_edit_audit WHERE user_id=$1 AND beat_id=$2 ORDER BY to_version', [owner.userId, beatId]);
  assert.deepEqual((await audit()).rows, [{ actor_id: guest.userId, from_version: '12', to_version: '13' }]);
  const events = await pool.query("SELECT version::text FROM catalog_events WHERE user_id=$1 AND beat_id=$2 AND kind='BEAT_PATCHED' AND version>=12", [owner.userId, beatId]);
  assert.deepEqual(events.rows, [{ version: '13' }]);
  const current = await pool.query("SELECT slot_key FROM catalog_current_files WHERE user_id=$1 AND beat_id=$2 ORDER BY slot_key", [owner.userId, beatId]);
  assert.deepEqual(current.rows.map(r => r.slot_key), ['FILES:0', 'MASTER']);
  const facets = await pool.query("SELECT beat_count::text FROM catalog_facets WHERE user_id=$1 AND scope='ACTIVE' AND norm_key='night'", [owner.userId]);
  assert.deepEqual(facets.rows, [{ beat_count: '1' }]);

  const updated = await cmd.patchBeat({ ...ownerPatch, expectedVersion: '13' });
  assert.equal(updated.beat.version, '14', 'el dueño puede reutilizar la misma clave');
  const other = { ...hdrOf(guest), idempotencyKey: key() };
  const trash = { items: [{ beatId, expectedVersion: '14' }] };
  await rejects(cmd.trashBeats({ ...other, ...trash }), 'VERSION_CONFLICT');
  await rejects(createHistory({ libraryTx, catalogConfig }).restore({ ...other, beatId, historyId: snapshot.history_id, ifMatch: '"14"' }), 'NOT_FOUND');
  await cmd.trashBeats({ ...hdr, ...trash, idempotencyKey: key() });
  await rejects(cmd.restoreBeats({ ...other, items: [{ beatId, expectedVersion: '15' }] }), 'VERSION_CONFLICT');
  await rejects(edits.patchBeat(input), 'NOT_FOUND');
  await cowork.revoke({ ...hdr, grantId, ifMatch: '"2"', idempotencyKey: key() });
  await cmd.restoreBeats({ ...hdr, items: [{ beatId, expectedVersion: '15' }], idempotencyKey: key() });
  await rejects(edits.patchBeat(input), 'NOT_FOUND');
}));

test('S6b acceso compartido: token, pack, perfil, descarga, revocada, caducada, otro dueño, papelera, cuarentena; la clave fuera de logs', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  const m = modules(pool);
  const beatA = await seedBeat(pool, m, A, 'Shared');
  const beatB = await seedBeat(pool, m, B, 'Other');
  const beatA2 = await seedBeat(pool, m, A, 'Shared too'); // un Quick Pack lleva 2 o más beats
  const { doorStore: ds, sharedMedia: sm } = buildDoors({ catalogConfig, enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a, fileKeys: m.fileKeys });
  assert.deepEqual(Object.fromEntries(await loadDoorKinds(pool)), DOOR_KINDS, 'the store reads the kinds of DOOR_KINDS from SQL');

  const ask = (over = {}) => sm.issueSharedAccess({ viewerId: V.userId, ownerId: A.userId, beatId: beatA, slotKey: 'MASTER', ...over });
  let denyMessage = null;
  const hidden = (over, label) => rejects(ask(over), 'NOT_FOUND', (e) => {
    denyMessage ??= e.message;
    assert.deepEqual([e.status, e.detail, e.message], [404, {}, denyMessage], label);
    return true;
  });
  const create = (lib, over) => ds.createDoor({ ...hdrOf(lib), idempotencyKey: key(), mode: 'OPEN', beatIds: [beatA], ...over });
  const shares = sharesOf(pool, m.a);
  const linkFor = (lib, beatId) => shares.linkForBeat({ ...hdrOf(lib), idempotencyKey: key(), beatId });
  const pack = (over = {}) => shares.createPack({ ...hdrOf(A), idempotencyKey: key(), title: 'Pack', beatIds: [beatA, beatA2], expires: 'never', ...over });
  const sharing = (privacy) => pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ($1, $2, $3)
    ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET privacy = EXCLUDED.privacy, version = catalog_beat_sharing.version + 1`, [A.userId, beatA, privacy]);

  const spy = spyConsole();
  let grantedKey; let tLink; let tPack; let tDownload;
  try {
    // 1) PRIVATE (sin fila de compartir) y sin puertas: nadie, con o sin sesión; el dueño no entra por aquí
    await hidden({}, 'private beat, no door');
    await hidden({ viewerId: null }, 'anonymous, no door');
    await hidden({ slotKey: 'FILES:0' }, 'download slot, no door');
    await hidden({ viewerId: A.userId }, 'the owner uses /files/:fileId/access');
    await hidden({ ownerId: 'u-nobody' }, 'unknown owner');
    await hidden({ beatId: 'b-missing' }, 'unknown beat');

    // 2) LINK abierto de escucha: con su token sí (con o sin sesión); con otro token o sin token, no
    const link = await linkFor(A, beatA);
    tLink = tokenOf(link.link.path);
    assert.deepEqual([link.link.state, link.link.version, link.created, link.replay], ['ON', '1', true, false]);
    const got = await ask({ doorToken: tLink });
    grantedKey = got.encryption.key;
    const owner = await m.media.issueAccess({ userId: A.userId, fileId: got.fileId });
    assert.deepEqual(got.encryption, owner.encryption, 'the same key and drawer references the owner gets');
    assert.deepEqual([got.beatId, got.slotKey, got.role, got.plainSize, got.plainSha256], [beatA, 'MASTER', 'MASTER', owner.plainSize, owner.plainSha256]);
    assert.equal(got.cacheKey, `${A.userId}:${owner.encryption.keyId}:${owner.revision}`);
    assert.ok(!('epoch' in got) && !('revisionLibrary' in got));
    assert.equal((await ask({ viewerId: null, doorToken: tLink })).fileId, got.fileId, 'an OPEN link opens to an anonymous visitor too');
    await hidden({ doorToken: newToken() }, 'wrong token');
    await hidden({}, 'link without its token');
    await hidden({ doorToken: tLink, slotKey: 'FILES:0' }, 'a link opens the MP3, never the stems');

    // 3) Otro dueño: su token no abre los beats de A; no ve ni toca las puertas de A; su PROFILE no abre los beats públicos de A
    const tB = tokenOf((await linkFor(B, beatB)).link.path);
    assert.equal((await sm.issueSharedAccess({ viewerId: V.userId, ownerId: B.userId, beatId: beatB, slotKey: 'MASTER', doorToken: tB })).beatId, beatB, 'control: B opens B');
    await hidden({ doorToken: tB }, "B's token on A's beat");
    const facts = await ds.loadFacts(pool, { ownerId: A.userId, beatId: beatA, viewerId: V.userId, doorTokenHash: sha(tB) });
    assert.deepEqual(facts.doors.map((d) => [d.doorId, d.ownerId, d.tokenMatch]), [[link.link.linkId, A.userId, false]], 'only doors of the beat owner are facts');
    await rejects(ds.revokeDoor({ ...hdrOf(B), idempotencyKey: key(), doorId: link.link.linkId, expectedVersion: '1' }), 'NOT_FOUND');
    await rejects(ds.addMember({ ...hdrOf(B), idempotencyKey: key(), doorId: link.link.linkId, memberUserId: V.userId, expectedVersion: '1' }), 'NOT_FOUND');
    await rejects(linkFor(B, beatA), 'NOT_FOUND', () => true); // beatA is not B's
    await create(B, { kind: 'PROFILE', beatIds: [] });

    // 4) PROFILE: solo la puerta del perfil (catalog_public_profiles.profile_door_id); beat público sí; privado no; revocada no
    await sharing('PUBLIC');
    await hidden({ viewerId: null }, "public beat, only B's PROFILE door");
    const stray = await create(A, { kind: 'PROFILE', beatIds: [] });
    assert.equal(stray.beatCount, 0);
    await hidden({ viewerId: null }, 'a PROFILE door that is not the door of a profile');
    await createLibraryTx({ pool, authority: m.a, variant: 'test' }).mutate(A.userId, { era: A.era, epoch: A.epoch }, ({ client, uid }) => ensureProfileInTx(client, { uid, insertDoorInTx }));
    const profile = { door: { doorId: (await pool.query('SELECT profile_door_id FROM catalog_public_profiles WHERE user_id = $1', [A.userId])).rows[0].profile_door_id } };
    assert.equal((await ask({ viewerId: null })).fileId, got.fileId, 'public beat behind the PROFILE door');
    assert.equal((await ask()).fileId, got.fileId);
    await hidden({ slotKey: 'FILES:0' }, 'the public profile opens the MP3, never the stems');
    await sharing('PRIVATE');
    await hidden({ viewerId: null }, 'private beat behind a PROFILE door');
    await hidden({ slotKey: 'FILES:0' }, 'private beat');
    await sharing('PUBLIC');
    const revoked = await ds.revokeDoor({ ...hdrOf(A), idempotencyKey: key(), doorId: profile.door.doorId, expectedVersion: '1' });
    assert.deepEqual([revoked.door.state, revoked.door.version, revoked.changed, typeof revoked.door.revokedAt], ['REVOKED', '2', true, 'string']);
    await hidden({ viewerId: null }, 'revoked PROFILE door');
    await sharing('PRIVATE');

    // 5) PACK con su token: un beat PRIVATE dentro de un pack abierto se escucha; sin el token, no
    tPack = tokenOf((await pack()).pack.path);
    assert.equal((await ask({ doorToken: tPack })).beatId, beatA);
    await hidden({}, 'pack without its token');

    // 6) Ventana: caducado y aún no abierto (un pack no tiene inicio: se pone en SQL); apagado (PAUSED) y vuelto a encender
    const expiring = (await pack({ expires: '7d' })).pack;
    const tExpired = tokenOf(expiring.path);
    assert.equal((await ask({ doorToken: tExpired })).beatId, beatA);
    await pool.query("UPDATE access_doors SET expires_at = now() - interval '1 hour' WHERE owner_user_id = $1 AND door_id = $2", [A.userId, expiring.packId]);
    await hidden({ doorToken: tExpired }, 'expired pack');
    const later = (await pack()).pack;
    await pool.query("UPDATE access_doors SET starts_at = now() + interval '1 day' WHERE owner_user_id = $1 AND door_id = $2", [A.userId, later.packId]);
    await hidden({ doorToken: tokenOf(later.path) }, 'pack not open yet');
    const off = await shares.updateLink({ ...hdrOf(A), idempotencyKey: key(), linkId: link.link.linkId, expectedVersion: '1', linkOn: false });
    assert.deepEqual([off.link.state, off.link.path], ['OFF', link.link.path], 'the same link, turned off');
    await hidden({ doorToken: tLink }, 'paused link');
    assert.equal((await linkFor(A, beatA)).link.state, 'ON', 'asking for the link turns it on again');
    assert.equal((await ask({ doorToken: tLink })).beatId, beatA);

    tDownload = tokenOf((await pack()).pack.path);
    await hidden({ doorToken: tDownload, slotKey: 'FILES:0' }, 'a pack opens the MP3, never the stems');
    await hidden({ doorToken: tPack, slotKey: 'FILES:0' }, 'nor an older pack');
    await rejects(create(A, { kind: 'COWORK', mode: 'RESTRICTED' }), 'INPUT_INVALID',
      e => e.detail.reason === 'KIND_MANAGED');
    const libraryTx = createLibraryTx({ pool, authority: m.a, variant: 'doors' });
    const inbox = createInbox({ pool });
    const services = { graph, pool, libraryTx, catalogConfig, inbox, resolveAccess: async () => catalogLimits(null) };
    const cw = createCowork(services);
    const folders = createFolders({ libraryTx });
    const header = () => ({ ...hdrOf(A), idempotencyKey: key() });
    // Solo carpetas (decisión del propietario, 19-dic-2026): el permiso de este recorrido es el de la carpeta Studio, con beatA dentro.
    const { folder: studio } = await folders.create({ ...header(), name: 'Studio', beatIds: [beatA] });
    const invite = { ...hdrOf(A), friendId: V.userId, folderId: studio.folderId, idempotencyKey: key() };
    await rejects(cw.invite(invite), 'NOT_FRIENDS');
    const friend = () => pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES(least($1::text,$2::text),greatest($1,$2))', [A.userId,V.userId]);
    await friend();
    const expired = (await pool.query(`INSERT INTO catalog_cowork(user_id,generation_id,guest_id,folder_id,expires_at)
      VALUES ($1,$2,$3,$4,now()-interval '1 day') RETURNING grant_id`, [A.userId,A.generationId,V.userId,studio.folderId])).rows[0];
    await rejects(cw.accept({ ...hdrOf(A), userId: V.userId, grantId: expired.grant_id,
      ifMatch: '"1"', idempotencyKey: key() }), 'NOT_FOUND');
    const { grantId } = await cw.invite(invite);
    assert.equal((await pool.query('SELECT reason FROM catalog_cowork WHERE grant_id=$1', [expired.grant_id])).rows[0].reason, 'EXPIRED');
    assert.equal((await cw.invite(invite)).replay, true);
    await rejects(cw.invite({ ...invite, idempotencyKey: key() }), 'COWORK_EXISTS');
    assert.equal((await pool.query("SELECT FROM social_notifications WHERE kind='COWORK_INVITE'")).rowCount, 1);
    await hidden({ grantId, slotKey: 'FILES:0' }, 'pending');
    const reply = { ...hdrOf(A), userId: V.userId, grantId, ifMatch: '"1"', idempotencyKey: key() };
    await rejects(cw.accept({ ...reply, userId: B.userId }), 'NOT_FOUND');
    await rejects(cw.accept({ ...reply, ifMatch: '"2"' }), 'VERSION_CONFLICT');
    assert.equal((await cw.accept(reply)).version, '2');
    assert.equal((await cw.accept(reply)).replay, true);
    const doorId = (await pool.query('SELECT door_id FROM catalog_cowork WHERE grant_id=$1', [grantId])).rows[0].door_id;
    for (const method of ['addMember','revokeMember','revokeDoor']) {
      await rejects(ds[method]({ ...hdrOf(A), idempotencyKey: key(), doorId, memberUserId: V.userId, expectedVersion: '1' }), 'NOT_FOUND');
    }
    await hidden({}, 'no implicit grant');
    const wav = await ask({ grantId, slotKey: 'FILES:0' });
    assert.deepEqual([wav.slotKey, wav.role, wav.encryption.scheme], ['FILES:0', 'WAV', 'BGE1'], 'a collaborator gets the stems');
    assert.notEqual(wav.encryption.keyId, got.encryption.keyId, 'each file has its own key');
    assert.equal((await ask({ grantId })).slotKey, 'MASTER');
    await hidden({ doorToken: tLink, slotKey: 'FILES:0' }, 'without its grant, the link still opens only the MP3');
    await hidden({ viewerId: null, doorToken: tLink, slotKey: 'FILES:0' }, 'anonymous with the link: still only the MP3');
    await hidden({ grantId, viewerId: B.userId, slotKey: 'FILES:0' }, 'cowork, not a member');
    await hidden({ grantId, viewerId: null }, 'cowork, anonymous');

    await m.cmd.trashBeats({ ...hdrOf(A), idempotencyKey: key(), items: [{ beatId: beatA, expectedVersion: await beatVersion(pool, A, beatA) }] });
    await hidden({ grantId }, 'trashed beat, member');
    await hidden({ doorToken: tLink }, 'trashed beat, link');
    await m.cmd.restoreBeats({ ...hdrOf(A), idempotencyKey: key(), items: [{ beatId: beatA, expectedVersion: await beatVersion(pool, A, beatA) }] });
    await hidden({ grantId }, 'restored outside its folder'); // la papelera lo sacó de Studio
    await folders.addItems({ ...header(), folderId: studio.folderId, beatIds: [beatA] });
    assert.equal((await ask({ grantId })).beatId, beatA);

    const { folder } = await folders.create({ ...header(), name: 'Later' });
    const folderId = folder.folderId;
    const folderInvite = () => cw.invite({ ...header(), folderId, friendId: V.userId });
    const respond = grant => ({ ...reply, grantId: grant.grantId, idempotencyKey: key() });
    const pending = await folderInvite();
    await libraryTx.mutate(A.userId, hdrOf(A), ({ client }) => inbox.retract(client, { kind: 'COWORK_INVITE', refId: pending.grantId }));
    assert.equal((await cw.list({ userId: V.userId, side: 'received', grantId: pending.grantId })).items[0].name, 'Later');
    await cw.accept(respond(pending));
    const via = { grantId: pending.grantId };
    const plan = await requirePlan(async () => catalogLimits(null), A.userId);
    const edit = () => libraryTx.mutate(A.userId, hdrOf(A), tx => requireCoworkEditInTx(tx,
      { doorStore: ds, lockUsers: graph.lockUsers, plan, actorId: V.userId, beatId: beatA, ...via, grantVersion: '2' }));
    await hidden(via, 'empty folder despite access through another one');
    await folders.addItems({ ...header(), folderId, beatIds: [beatA] }); // un beat está en una sola carpeta: sale de Studio
    await hidden({ grantId }, 'moved out of Studio');
    assert.equal((await edit()).grantId, via.grantId);
    assert.equal((await ask(via)).beatId, beatA);
    const hold = 'mh-' + crypto.randomUUID();
    await pool.query("INSERT INTO moderation_holds(hold_id,target_owner_id,target_kind,target_id) VALUES ($1,$2,'BEAT',$3)",
      [hold,A.userId,beatA]);
    await hidden(via, 'moderation hold');
    await rejects(edit(), 'NOT_FOUND');
    await pool.query("UPDATE moderation_holds SET state='LIFTED',lifted_at=now() WHERE hold_id=$1", [hold]);
    const copyId = await seedBeat(pool, m, A, 'Copy');
    await pool.query(`INSERT INTO catalog_beat_copies(user_id,generation_id,beat_id,source_owner_id,source_beat_id,source_version,via_kind,via_door_id)
      VALUES ($1,$2,$3,$4,$5,1,'LINK',$6)`, [A.userId,A.generationId,copyId,B.userId,beatB,link.link.linkId]);
    await folders.addItems({ ...header(), folderId, beatIds: [copyId] });
    await hidden({ ...via, beatId: copyId }, 'copy inside shared folder');
    await rejects(cw.invite({ ...hdrOf(A), friendId: V.userId, beatId: copyId, idempotencyKey: key() }), 'INPUT_INVALID', (e) => e.detail.reason === 'SCOPE_FOLDER_ONLY');
    await folders.removeItems({ ...header(), folderId, beatIds: [beatA] });
    await rejects(edit(), 'NOT_FOUND');
    await hidden(via, 'moved out');
    await hidden({ grantId }, 'in no folder');
    await folders.addItems({ ...header(), folderId: studio.folderId, beatIds: [beatA] });
    assert.equal((await ask({ grantId })).beatId, beatA);
    await folders.addItems({ ...header(), folderId, beatIds: [beatA] });
    await folders.remove({ ...header(), folderId, expectedVersion: folder.version });
    await hidden(via, 'folder deleted');
    assert.equal((await pool.query('SELECT state FROM catalog_cowork WHERE grant_id=$1', [via.grantId])).rows[0].state, 'CLOSED');

    // A purchase (the sale flow is a later wave): the buyer gets the stems; anyone else, not even the MP3.
    await purchaseDoor(pool, m, A, beatA, [V.userId]);
    assert.equal((await ask({ slotKey: 'FILES:0' })).fileId, wav.fileId, 'a buyer gets the stems');
    assert.equal((await ask()).slotKey, 'MASTER');
    await hidden({ viewerId: B.userId, slotKey: 'FILES:0' }, 'purchase, not the buyer');
    await hidden({ viewerId: B.userId }, 'purchase, not the buyer, listen');
    await pool.query("UPDATE access_doors SET state = 'REVOKED', revoked_at = now() WHERE owner_user_id = $1 AND kind = 'PURCHASE'", [A.userId]);

    await folders.addItems({ ...header(), folderId: studio.folderId, beatIds: [beatA] });
    assert.equal((await ask({ grantId })).beatId, beatA, 'back in Studio');
    await cw.revoke({ ...header(), grantId, ifMatch: '"2"' });
    await hidden({ grantId, slotKey: 'FILES:0' }, 'member removed, download');
    await hidden({ grantId }, 'member removed, listen');
    await hidden({ grantId, doorToken: tLink }, 'no token fallback');
    const again = () => cw.invite({ ...invite, idempotencyKey: key() });
    await cw.decline(respond(await again()));
    await cw.cancel({ ...header(), grantId: (await again()).grantId, ifMatch: '"1"' });
    const leaving = await cw.accept(respond(await again()));
    await cw.leave({ ...respond(leaving), ifMatch: '"2"' });
    const last = await cw.accept(respond(await again()));
    const offStore = buildDoors({ enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a }).doorStore;
    assert.deepEqual((await offStore.loadFacts(pool, { ownerId: A.userId, viewerId: V.userId, beatId: beatA, grantId: last.grantId })).doors, []);
    const social = graph.createSocialGraph({ pool, inbox, limits: { consume: async () => {} } });
    const pair = { userId: V.userId, otherId: A.userId };
    await social.unfriend(pair);
    await friend();
    await hidden({ grantId: last.grantId }, 'friendship alone never restores cowork');

    // A second connection commits unfriend after accept has locked the library but before it locks the pair.
    const racing = createCowork({ ...services, graph: { ...graph, async lockUsers(client, ...ids) {
      await social.unfriend(pair);
      await graph.lockUsers(client, ...ids);
    } } });
    const interrupted = await again();
    await rejects(racing.accept(respond(interrupted)), 'VERSION_CONFLICT');
    await friend();
    await hidden({ grantId: interrupted.grantId }, 'pending grant closed during acceptance');
    const blocked = await cw.accept(respond(await again()));
    await social.block(pair);
    await hidden({ grantId: blocked.grantId }, 'blocked owner');
    await rejects(again(), 'NOT_FRIENDS');
    // 10) Cuarentena del dueño: el visitante ve el mismo 404; el dueño, 409 en sus órdenes
    await pool.query("INSERT INTO control_plane_flush_quarantine(user_id, field, value_sha256) VALUES ($1, 'telegram_chat_id', $2)", [A.userId, H]);
    await hidden({ doorToken: tLink }, 'owner quarantined');
    await rejects(linkFor(A, beatA), 'VAULT_QUARANTINED', (e) => e.status === 409);
    await pool.query("UPDATE control_plane_flush_quarantine SET resolved_at = now(), resolution = 'REBIND' WHERE user_id = $1", [A.userId]);
    assert.equal((await ask({ doorToken: tLink })).beatId, beatA);

    // 11) Otro anillo de claves: la clave existe pero no se desenvuelve; el error no lleva material de la clave
    const elsewhere = buildDoors({ enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a, fileKeys: testFileKeys(testKeyring({ 2: crypto.randomBytes(32) }, 2)) });
    await rejects(elsewhere.sharedMedia.issueSharedAccess({ viewerId: V.userId, ownerId: A.userId, beatId: beatA, slotKey: 'MASTER', doorToken: tLink }), 'FILE_KEY_UNAVAILABLE',
      (e) => e.status === 500 && !`${e.message} ${JSON.stringify(e)}`.includes(grantedKey));
    assert.ok(sm.metrics.accesses >= 10 && sm.metrics.denied >= 20);
  } finally { spy.restore(); }
  for (const secret of [grantedKey, tLink, tPack, tDownload]) assert.equal(spy.lines.some((l) => l.includes(secret)), false, 'no key and no token in the logs');
  // Solo se guarda el hash del token; ni el token ni la clave están en ninguna fila de puertas ni de solicitudes
  const rows = JSON.stringify((await pool.query('SELECT d.*, r.result_json FROM access_doors d LEFT JOIN access_door_requests r ON r.owner_user_id = d.owner_user_id')).rows);
  for (const secret of [grantedKey, tLink, tPack, tDownload]) assert.equal(rows.includes(secret), false);
  assert.ok(rows.includes(sha(tLink)));
}));

test('S6b órdenes del dueño: idempotencia, versión, guardia BGN04 de cada tipo, PACK y LINK solo por share-store, aislamiento y época', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  const m = modules(pool);
  const beatA = await seedBeat(pool, m, A, 'Owner');
  const { doorStore: ds } = buildDoors({ enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a, fileKeys: m.fileKeys });
  const base = { ...hdrOf(A), mode: 'RESTRICTED', beatIds: [beatA] };
  const doorsOf = async (lib) => (await pool.query('SELECT count(*)::int AS n FROM access_doors WHERE owner_user_id = $1', [lib.userId])).rows[0].n;

  // Idempotencia: misma clave y mismo contenido → el mismo resultado sin otra puerta; otro contenido → 409. Un tipo sin token no guarda hash.
  const k1 = key();
  const first = await ds.createDoor({ ...base, idempotencyKey: k1, kind: 'INBOX' });
  assert.match(first.door.doorId, /^door-[0-9a-f-]{36}$/);
  assert.deepEqual((await pool.query('SELECT token_hash, token_kek_version FROM access_doors WHERE door_id = $1', [first.door.doorId])).rows, [{ token_hash: null, token_kek_version: null }]);
  const again = await ds.createDoor({ ...base, idempotencyKey: k1, kind: 'INBOX' });
  assert.deepEqual([again.replay, again.door, again.beatCount, 'doorToken' in again], [true, first.door, 1, false]);
  await rejects(ds.createDoor({ ...base, idempotencyKey: k1, kind: 'INBOX', expiresAt: new Date(Date.now() + 86400000).toISOString() }), 'IDEMPOTENCY_MISMATCH', (e) => e.status === 409);
  assert.equal(await doorsOf(A), 1);
  assert.deepEqual((await pool.query('SELECT beat_id, position FROM access_door_beats WHERE door_id = $1', [first.door.doorId])).rows, [{ beat_id: beatA, position: 0 }]);

  // Reglas de cada tipo en la guardia de 0054 (BGN04 → 409) y en la tabla de tipos (400); PACK y LINK son de share-store y PURCHASE de la tienda (KIND_MANAGED)
  await rejects(ds.createDoor({ ...base, idempotencyKey: key(), kind: 'INBOX', mode: 'OPEN' }), 'CATALOG_NATIVE_RULE', (e) => e.status === 409 && e.detail.sqlstate === 'BGN04');
  await rejects(ds.createDoor({ ...base, idempotencyKey: key(), kind: 'VIP' }), 'INPUT_INVALID', (e) => e.detail.reason === 'KIND');
  await rejects(ds.createDoor({ ...base, idempotencyKey: key(), kind: 'PROFILE', mode: 'OPEN' }), 'INPUT_INVALID', (e) => e.detail.reason === 'BEAT_IDS');
  for (const kind of ['PACK', 'LINK', 'COWORK', 'PURCHASE']) for (const mode of ['OPEN', 'RESTRICTED']) await rejects(ds.createDoor({ ...base, idempotencyKey: key(), kind, mode }), 'INPUT_INVALID', (e) => e.detail.reason === 'KIND_MANAGED');
  await rejects(ds.createDoor({ ...base, idempotencyKey: key(), kind: 'INBOX', beatIds: [beatA, 'b-missing'] }), 'NOT_FOUND');
  assert.deepEqual([await doorsOf(A), await doorsOf(B)], [1, 0], 'nothing half-written');

  // Miembros y versión de la puerta (If-Match)
  const cow = await ds.createDoor({ ...base, idempotencyKey: key(), kind: 'INBOX', mode: 'RESTRICTED' });
  const member = (over) => ({ ...hdrOf(A), idempotencyKey: key(), doorId: cow.door.doorId, memberUserId: B.userId, ...over });
  await rejects(ds.addMember(member({ expectedVersion: '2' })), 'VERSION_CONFLICT', (e) => e.status === 409 && e.detail.current_version === '1');
  const km = key();
  const added = await ds.addMember(member({ idempotencyKey: km, expectedVersion: '1' }));
  assert.deepEqual([added.door.version, added.changed, added.replay], ['2', true, false]);
  assert.deepEqual([(await ds.addMember(member({ idempotencyKey: km, expectedVersion: '1' }))).replay], [true], 'replay of the same request');
  const same = await ds.addMember(member({ expectedVersion: '2' }));
  assert.deepEqual([same.door.version, same.changed], ['2', false], 'already a member: no change, no new version');
  const out = await ds.revokeMember(member({ expectedVersion: '2' }));
  assert.deepEqual([out.door.version, out.changed, out.member.state], ['3', true, 'REVOKED']);
  assert.deepEqual([(await ds.revokeMember(member({ expectedVersion: '3' }))).changed], [false]);
  await rejects(ds.revokeMember(member({ memberUserId: 'u-never', expectedVersion: '3' })), 'NOT_FOUND');
  const back = await ds.addMember(member({ expectedVersion: '3' }));
  assert.deepEqual([back.door.version, back.changed], ['4', true], 'a revoked member comes back');
  assert.deepEqual((await pool.query('SELECT state, revoked_at FROM access_door_members WHERE door_id = $1', [cow.door.doorId])).rows, [{ state: 'ACTIVE', revoked_at: null }], 'one row per member');

  // Revocar la puerta es definitivo
  const closed = await ds.revokeDoor({ ...hdrOf(A), idempotencyKey: key(), doorId: cow.door.doorId, expectedVersion: '4' });
  assert.deepEqual([closed.door.state, closed.door.version, closed.changed], ['REVOKED', '5', true]);
  assert.deepEqual([(await ds.revokeDoor({ ...hdrOf(A), idempotencyKey: key(), doorId: cow.door.doorId, expectedVersion: '5' })).changed], [false]);
  await rejects(ds.addMember(member({ memberUserId: 'u-late', expectedVersion: '5' })), 'NOT_FOUND');

  // Aislamiento y época
  await rejects(ds.revokeDoor({ ...hdrOf(B), idempotencyKey: key(), doorId: first.door.doorId, expectedVersion: '1' }), 'NOT_FOUND');
  await rejects(ds.createDoor({ ...base, epoch: '999', idempotencyKey: key(), kind: 'INBOX' }), 'CATALOG_EPOCH_STALE');
  assert.equal((await pool.query("SELECT state FROM access_doors WHERE door_id = $1", [first.door.doorId])).rows[0].state, 'ACTIVE', "B did not touch A's door");
  const requests = (await pool.query('SELECT owner_user_id, count(*)::int AS n FROM access_door_requests GROUP BY owner_user_id')).rows;
  assert.deepEqual(requests, [{ owner_user_id: A.userId, n: 9 }], 'one stored result per applied command; none for rejected ones');
}));

test('INBOX: atomic notice and door, replay, lost friendship and renewed friendship', () => withDb(async pool => {
  const A = await nativeLibrary(pool), B = await nativeLibrary(pool);
  const m = modules(pool);
  const beatId = await seedBeat(pool, m, A, 'Haze');
  const { doorStore } = buildDoors({ enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a, fileKeys: m.fileKeys });
  const { createInboxSend } = require('../../catalog/inbox-send');
  const { lockUsers, areFriends } = require('../../social/graph');
  const inbox = require('../../social/inbox').createInbox({ pool });
  const make = box => createInboxSend({ doorStore, inbox: box, limits: { consume: async () => {} }, recipientsPerSend: 10, lockUsers, areFriends });
  const send = make(inbox);
  const args = { ...hdrOf(A), beatIds: [beatId], toUserIds: [B.userId], idempotencyKey: key() };
  const counts = async () => (await pool.query(`SELECT (SELECT count(*)::int FROM access_doors WHERE kind='INBOX') AS doors,
    (SELECT count(*)::int FROM social_notifications WHERE kind='BEAT_RECEIVED') AS notices`)).rows[0];
  await assert.rejects(send(args), e => e.code === 'NOT_FRIENDS' && e.status === 409);
  assert.deepEqual(await counts(), { doors: 0, notices: 0 });
  const pair = [A.userId, B.userId].sort();
  const connect = () => pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES ($1,$2)', pair);
  await connect();
  await assert.rejects(make({ ...inbox, notify: async (...params) => { await inbox.notify(...params); throw Error('broken'); } })(args), e => e.code === 'CATALOG_UNAVAILABLE'); // library-tx oculta el error interno; lo que importa es deshacer
  assert.deepEqual(await counts(), { doors: 0, notices: 0 });
  assert.equal((await send(args)).replay, false);
  assert.equal((await send(args)).replay, true);
  await assert.rejects(send({ ...args, beatIds: [beatId + "-other"] }), e => e.code === 'IDEMPOTENCY_MISMATCH');
  assert.deepEqual(await counts(), { doors: 1, notices: 1 });
  const canAccess = async () => require('../../catalog/doors').decideAccess({
    ...await doorStore.loadFacts(pool, { ownerId: A.userId, viewerId: B.userId, beatId }), viewerId: B.userId, now: Date.now(),
  }).allowed;
  await send({ ...args, idempotencyKey: key() });
  assert.equal(await canAccess(), true);
  await pool.query('DELETE FROM social_friendships WHERE user_a=$1 AND user_b=$2', pair);
  assert.equal(await canAccess(), false);
  await connect();
  assert.equal(await canAccess(), true);
  const graph = require('../../social/graph').createSocialGraph({ pool, inbox, limits: { consume: async () => {} } });
  await graph.block({ userId: B.userId, otherId: A.userId });
  assert.equal(await canAccess(), false);
  assert.deepEqual(await counts(), { doors: 2, notices: 0 });
}));

// ---------- transferencias de un colaborador (Cowork) ----------
test('S8 Cowork REPLACE: sesión y bot del colaborador sobre la operación del dueño, C7.8, portada retirada con el reemplazo, caída tras el envío, conflicto de versión, plan del dueño y permiso retirado', () => withDb(async (pool) => {
  const { keyedIntent, TEST_SESSION, DRAWER_CHAT } = require('../helpers/catalog-file-keys.cjs');
  const { createCatalogDirect } = require('../../catalog/direct.js');
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  const m = modules(pool);
  const beatId = await seedBeat(pool, m, A, 'Original');
  let planOk = true; let maxBytes = 1000; const projectOwners = []; const lessees = [];
  const resolveAccess = async () => (planOk ? catalogLimits(null) : null);
  const libraryTx = createLibraryTx({ pool, authority: m.a, variant: 'doors' });
  const { doorStore } = buildDoors({ catalogConfig, enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a, fileKeys: m.fileKeys });
  const cw = createCowork({ graph, pool, libraryTx, catalogConfig, inbox: createInbox({ pool }), resolveAccess: async () => catalogLimits(null) });
  await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES(least($1::text,$2::text),greatest($1,$2))', [A.userId, V.userId]);
  // Solo carpetas (decisión del propietario, 19-dic-2026): el beat llega por su carpeta.
  const { folder: shared } = await createFolders({ libraryTx }).create({ ...hdrOf(A), idempotencyKey: key(), name: 'Session', beatIds: [beatId] });
  const { grantId } = await cw.invite({ ...hdrOf(A), friendId: V.userId, folderId: shared.folderId, idempotencyKey: key() });
  // h: el colaborador V con el contexto (era y época) de la biblioteca del dueño A y su propia sesión Direct.
  const h = { ...hdrOf(A), userId: V.userId, grantId, ...TEST_SESSION };
  await cw.accept({ ...h, ifMatch: '"1"', idempotencyKey: key() });

  const drawers = testDrawers();
  const ops = operations.createCatalogOperations({ pool, authority: m.a, catalogConfig, cowork: { doorStore, lockUsers: graph.lockUsers }, resolveAccess, drawers, fileKeys: m.fileKeys });
  const direct = createCatalogDirect({ pool, authority: m.a, operations: ops,
    drawers: { ...drawers, async leaseForTicket(client, args) { lessees.push(args.userId); return drawers.leaseForTicket(client, args); } },
    resolveProjectAccess: async (uid) => { projectOwners.push(uid); return { maxBytes }; } });
  const api = direct.cowork;
  let searches = 0;
  const worker = createCatalogWorker({ pool, operations: ops, owner: 'w8', transport: {
    verifyMessage: async (a) => ({ size: a.declaredSize, documentId: String(a.messageId), sha256: a.declaredSha256 }),
    searchByRandomId: async (a) => { searches++; assert.equal(a.senderId, 'Bot20'); return [{ messageId: 9100 + searches, documentId: String(9100 + searches), size: a.declaredSize, sha256: a.declaredSha256 }]; },
    proveUniqueMatch: async () => true,
  } });
  const drain = async (kind) => { for (let i = 0; i < 3; i++) { await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [A.userId]); await worker.runOnce({ kinds: [kind] }); } };
  const part = (slotKey, role = slotKey) => ({ partKey: 'p', slotKey, role, size: 100, sha256: H });
  const request = async (parts, extra = {}) => ({ ...h, grantVersion: '2', ifMatch: `"${await beatVersion(pool, A, beatId)}"`, idempotencyKey: key(), intent: keyedIntent({ kind: 'REPLACE', beatId, parts, ...extra }, key()) });
  const prepare = async (req) => {
    const created = await ops.cowork.createOperation(req);
    const again = await ops.cowork.createOperation(req);
    assert.deepEqual([created.created, again.replay, again.operationId], [true, true, created.operationId]);
    return { ...h, operationId: created.operationId, partKey: 'p' };
  };
  const receipt = (messageId) => ({ messageId, chatId: DRAWER_CHAT, size: 100, documentId: String(messageId) });
  const statusOf = async (t) => (await pool.query('SELECT status FROM catalog_transfer_operations WHERE user_id = $1 AND operation_id = $2', [A.userId, t.operationId])).rows[0].status;
  const partOf = async (t) => (await pool.query('SELECT dispatch_state, sender_id, random_id FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2', [A.userId, t.operationId])).rows[0];
  const send = async (target, messageId) => {
    const { attempt } = await api.issueSendTicket(target);
    await api.submitReceipt({ ...target, attempt, receipt: receipt(messageId) });
    await drain('TRANSFER_VERIFY');
    assert.equal((await ops.cowork.getOperation(target)).status, 'READY');
  };
  const count = async (sql, args) => (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`, args)).rows[0].n;

  // --- crear: solo REPLACE con los campos del colaborador, con If-Match y el permiso exacto; el dueño sin banderas no cambia
  await rejects(ops.cowork.createOperation(await request([part('MASTER')], { metadata: { rating: 1 } })), 'INPUT_INVALID');
  await rejects(ops.cowork.createOperation(await request([part('FILES:1', 'STEMS')])), 'INPUT_INVALID');
  await rejects(ops.cowork.createOperation(await request([part('ARTWORK')], { metadata: { artwork: null } })), 'INPUT_INVALID');
  await rejects(ops.cowork.createOperation({ ...await request([part('MASTER')]), ifMatch: undefined }), 'PRECONDITION_REQUIRED');
  await rejects(ops.cowork.createOperation({ ...await request([part('MASTER')]), userId: B.userId }), 'NOT_FOUND');
  await rejects(ops.cowork.createOperation({ ...await request([part('MASTER')]), grantVersion: '1' }), 'VERSION_CONFLICT');
  await rejects(m.ops.createOperation({ ...hdrOf(A), idempotencyKey: key(), intent: { kind: 'REPLACE', beatId, expectedVersion: await beatVersion(pool, A, beatId), parts: [part('MASTER')], metadata: { artwork: null } } }), 'INPUT_INVALID');
  assert.equal(await count('catalog_transfer_operations WHERE user_id = $1 AND kind = $2', [A.userId, 'REPLACE']), 0);

  // --- portada nueva: ticket con el arriendo del colaborador; nadie más avanza la operación; reintento con la misma identidad
  const v0 = Number(await beatVersion(pool, A, beatId));
  const art = await prepare(await request([part('ARTWORK')]));
  assert.deepEqual([(await partOf(art)).sender_id, (await partOf(art)).dispatch_state], ['UNBOUND', 'PENDING']);
  await rejects(api.issueSendTicket({ ...art, userId: B.userId }), 'NOT_FOUND');
  await rejects(api.issueSendTicket({ ...art, partKey: 'other' }), 'NOT_FOUND');
  await rejects(direct.issueSendTicket({ ...art, userId: A.userId }), 'NOT_FOUND');
  await rejects(ops.commitOperation({ ...hdrOf(A), operationId: art.operationId }), 'NOT_FOUND');
  await rejects(ops.cancelOperation({ ...hdrOf(A), operationId: art.operationId }), 'NOT_FOUND');
  await rejects(ops.putReceipt({ ...hdrOf(A), operationId: art.operationId, partKey: 'p', receipt: receipt(9000) }), 'NOT_FOUND');
  assert.deepEqual(lessees, []); // para el dueño y para un tercero la parte delegada no existe: ni siquiera se consulta un arriendo
  const first = await api.issueSendTicket(art);
  // Al volver el ticket la identidad de envío (bot del colaborador y random_id) y el despacho ya están persistidos.
  assert.deepEqual([first.botId, first.attempt, lessees.at(-1), await partOf(art)], ['Bot20', 1, V.userId, { dispatch_state: 'DISPATCHED', sender_id: 'Bot20', random_id: first.randomId }]);
  assert.equal(JSON.stringify(first).includes('token'), false);
  assert.equal((await api.reportSend({ ...art, attempt: 1, outcome: 'REJECTED' })).retry, 'SAME_IDENTITY');
  const second = await api.issueSendTicket(art);
  assert.deepEqual([second.attempt, second.randomId], [2, first.randomId]);
  await api.submitReceipt({ ...art, attempt: 2, receipt: receipt(9001) });
  await rejects(api.submitReceipt({ ...art, attempt: 2, receipt: receipt(9002) }), 'RECEIPT_CONFLICT');
  await drain('TRANSFER_VERIFY');
  await drain('TRANSFER_COMMIT'); // el worker instala con el actor y el permiso persistidos
  assert.equal((await ops.cowork.getOperation(art)).status, 'COMMITTED');
  assert.equal(await beatVersion(pool, A, beatId), String(v0 + 1));
  assert.equal(await count("catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'ARTWORK'", [A.userId, beatId]), 1);
  // Todo queda en la biblioteca del dueño: el colaborador no gana operaciones ni archivos.
  assert.equal(await count('catalog_transfer_operations WHERE user_id = $1', [V.userId]) + await count('catalog_file_versions WHERE user_id = $1', [V.userId]), 0);

  // --- retirar la portada y reemplazar el audio a la vez; la pestaña cae tras enviar: sin reenvío, la reconciliación lo recupera una vez
  const master = await prepare(await request([part('MASTER')], { metadata: { name: 'New', artwork: null } }));
  await api.issueSendTicket(master);
  await rejects(api.issueSendTicket(master), 'PART_UNCERTAIN');
  await rejects(api.issueSendTicket(master), 'PART_UNCERTAIN');
  await drain('TRANSFER_RECONCILE');
  await drain('TRANSFER_COMMIT');
  assert.equal(searches, 1);
  assert.equal((await ops.cowork.commitOperation(master)).operation.result.version, String(v0 + 2)); // repetir el commit devuelve el mismo resultado
  assert.deepEqual((await pool.query('SELECT name_display, has_artwork FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [A.userId, beatId])).rows[0], { name_display: 'New', has_artwork: false });
  assert.equal(await count("catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'ARTWORK'", [A.userId, beatId]), 0);
  assert.equal(await count("catalog_history_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'ARTWORK'", [A.userId, beatId]), 1);
  assert.equal(await count("catalog_edit_audit WHERE user_id = $1 AND beat_id = $2 AND actor_id = $3 AND action = 'REPLACE'", [A.userId, beatId, V.userId]), 2);

  // --- PROJECT: el tope es el del plan del dueño, antes del ticket; sin envío, cancelar deja la operación CANCELED
  const project = await prepare(await request([part('PROJECT')]));
  maxBytes = 99;
  await rejects(api.issueSendTicket(project), 'PROJECT_TOO_LARGE');
  assert.equal(projectOwners.at(-1), A.userId);
  maxBytes = 1000;
  assert.equal((await ops.cowork.cancelOperation(project)).status, 'CANCELED');

  // --- dos reemplazos desde la misma versión: el primero gana, el segundo recibe VERSION_CONFLICT y no se instala
  const winner = await prepare(await request([part('MASTER')]));
  const loser = await prepare(await request([part('MASTER')]));
  await send(winner, 9003);
  assert.equal((await ops.cowork.commitOperation(winner)).status, 200);
  await send(loser, 9004);
  await rejects(ops.cowork.commitOperation(loser), 'VERSION_CONFLICT');
  assert.deepEqual([await statusOf(loser), await beatVersion(pool, A, beatId)], ['CONFLICT', String(v0 + 3)]);

  // --- el dueño se queda sin plan: ni ticket ni instalación, y la operación espera sin cerrarse
  const unsent = await prepare(await request([part('MASTER')]));
  const lost = await prepare(await request([part('MASTER')]));
  const waiting = await prepare(await request([part('MASTER')]));
  await send(waiting, 9005);
  planOk = false;
  await rejects(api.issueSendTicket(unsent), 'PLAN_REQUIRED');
  await rejects(ops.cowork.commitOperation(waiting), 'PLAN_REQUIRED');
  planOk = true;
  assert.deepEqual([await statusOf(unsent), await statusOf(waiting)], ['PREPARED', 'READY']);

  // --- el colaborador cerró la pestaña durante el envío: pasado el plazo la operación se cierra, con lo enviado en reconciliación
  const closedTab = await prepare(await request([part('MASTER')]));
  await api.issueSendTicket(closedTab);
  assert.equal((await ops.expireAbandoned()).expired, 0);
  await pool.query('ALTER TABLE catalog_transfer_operations DISABLE TRIGGER USER');
  await pool.query("UPDATE catalog_transfer_operations SET updated_at = now() - interval '3 hours' WHERE operation_id = $1", [closedTab.operationId]);
  await pool.query('ALTER TABLE catalog_transfer_operations ENABLE TRIGGER USER');
  await pool.query('ALTER TABLE catalog_operation_parts DISABLE TRIGGER USER');
  await pool.query("UPDATE catalog_operation_parts SET dispatched_at = now() - interval '3 hours' WHERE operation_id = $1", [closedTab.operationId]);
  await pool.query('ALTER TABLE catalog_operation_parts ENABLE TRIGGER USER');
  await pool.query("UPDATE catalog_transfer_capabilities SET redeemed_at = now() - interval '3 hours' WHERE operation_id = $1", [closedTab.operationId]);
  assert.deepEqual(await ops.expireAbandoned(), { expired: 1, skipped: 0, failed: 0 });
  assert.equal(await statusOf(closedTab), 'FAILED');
  assert.equal(await count("catalog_jobs WHERE operation_id = $1 AND kind = 'TRANSFER_RECONCILE'", [closedTab.operationId]), 1);
  await pool.query("UPDATE catalog_jobs SET state = 'DONE', completed_at = now() WHERE operation_id = $1", [closedTab.operationId]);

  // --- permiso retirado antes del ticket, entre el envío y el recibo, y antes del commit
  const lostTicket = await api.issueSendTicket(lost);
  await cw.revoke({ ...hdrOf(A), grantId, ifMatch: '"2"', idempotencyKey: key() });
  await rejects(api.issueSendTicket(unsent), 'NOT_FOUND');
  await rejects(api.submitReceipt({ ...lost, attempt: lostTicket.attempt, receipt: receipt(9006) }), 'NOT_FOUND');
  await rejects(ops.cowork.commitOperation(waiting), 'NOT_FOUND');
  await rejects(ops.cowork.getOperation(winner), 'NOT_FOUND');
  await rejects(ops.cowork.createOperation(await request([part('MASTER')])), 'NOT_FOUND');
  assert.deepEqual([await statusOf(unsent), await statusOf(lost), await statusOf(waiting), await statusOf(winner)], ['FAILED', 'FAILED', 'FAILED', 'COMMITTED']);
  // Lo que pudo enviarse se reconcilia por dentro: queda registrado y verificado, nunca instalado ni reenviado.
  await drain('TRANSFER_RECONCILE');
  await drain('TRANSFER_COMMIT');
  assert.deepEqual([searches, (await partOf(lost)).dispatch_state, await statusOf(lost)], [2, 'VERIFIED', 'FAILED']);
  assert.equal(await count('catalog_media_objects WHERE user_id = $1 AND message_id = ANY($2::bigint[])', [A.userId, [9004, 9005, 9102]]), 0);
  assert.equal(await beatVersion(pool, A, beatId), String(v0 + 3));
  assert.equal(await count("catalog_edit_audit WHERE user_id = $1 AND beat_id = $2 AND actor_id = $3 AND action = 'REPLACE'", [A.userId, beatId, V.userId]), 3);
}));

test('S6b enlace para colaborar: un solo uso, caducidad, carrera, bloqueo, dueño, ya colaborador, cancelar, amistad y 404 uniforme', () => withDb(async (pool) => {
  const [A, V, C, E, D] = [await nativeLibrary(pool), await nativeLibrary(pool), await nativeLibrary(pool), await nativeLibrary(pool), await nativeLibrary(pool)];
  const m = modules(pool);
  const beatId = await seedBeat(pool, m, A, 'Open session');
  const libraryTx = createLibraryTx({ pool, authority: m.a, variant: 'cowork' });
  const inbox = createInbox({ pool });
  const tokens = createDoorTokens({ keyring: testKeyring() });
  const ports = { pool, libraryTx, catalogConfig, resolveAccess: async () => catalogLimits(null) };
  const { doorStore } = buildDoors({ ...ports, enabled: true, authority: m.a, keyring: testKeyring(), fileKeys: m.fileKeys });
  const cw = createCowork({ ...ports, graph, inbox, tokens });
  const social = graph.createSocialGraph({ pool, inbox, limits: { consume: async () => {} } });
  const header = () => ({ ...hdrOf(A), idempotencyKey: key() });
  const tokenOfLink = (link) => link.path.slice('/collab#'.length);
  const accept = (lib, token, over = {}) => cw.acceptLink({ ...header(), userId: lib.userId, token, ...over });
  // Solo carpetas (decisión del propietario, 19-dic-2026): el enlace es el de la carpeta «Open session», con el beat dentro.
  const { folder: session } = await createFolders({ libraryTx }).create({ ...header(), name: 'Open session', beatIds: [beatId] });
  const folderId = session.folderId;
  let refusal = null;
  const refused = (p, label) => rejects(p, 'NOT_FOUND', (e) => {
    refusal ??= e.message;
    assert.deepEqual([e.status, e.detail, e.message], [404, {}, refusal], label);
    return true;
  });
  const gone = async (lib, token, label) => {
    await refused(cw.previewLink({ userId: lib.userId, token }), `${label}, preview`);
    await refused(accept(lib, token), `${label}, accept`);
  };
  const grantRow = async (grantId) => (await pool.query('SELECT * FROM catalog_cowork WHERE grant_id=$1', [grantId])).rows[0];
  const friends = async (a, b) => graph.areFriends(pool, a.userId, b.userId);
  const reaches = async (lib, grantId) => (await doorStore.loadFacts(pool, { ownerId: A.userId, viewerId: lib.userId, beatId, grantId })).doors.length === 1;

  // The table accepts a grant without a guest only as an open link.
  await assert.rejects(pool.query('INSERT INTO catalog_cowork(user_id,generation_id,folder_id) VALUES ($1,$2,$3)', [A.userId, A.generationId, folderId]), { code: '23514' });

  // 1) Expired: it stops working at its time and asking again replaces it.
  const oldId = crypto.randomUUID();
  const old = tokens.tokenFor({ ownerId: A.userId, doorId: oldId });
  await pool.query(`INSERT INTO catalog_cowork(user_id,generation_id,folder_id,grant_id,token_hash,token_kek_version,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,now()-interval '1 minute')`, [A.userId, A.generationId, folderId, oldId, old.tokenHash, old.kekVersion]);
  await gone(C, old.token, 'expired link');
  await rejects(cw.inviteLink({ ...header(), folderId: `fo-${crypto.randomUUID()}` }), 'NOT_FOUND');
  await rejects(cw.inviteLink({ ...header(), beatId }), 'INPUT_INVALID', (e) => e.detail.reason === 'SCOPE_FOLDER_ONLY');
  const ask = { ...header(), folderId };
  const link = await cw.inviteLink(ask);
  const token = tokenOfLink(link);
  assert.deepEqual([link.state, link.version, link.replay, token === old.token], ['PENDING', '1', false, false]);
  assert.ok(Date.parse(link.expiresAt) - Date.now() > 6.9 * 86400e3 && Date.parse(link.expiresAt) - Date.now() < 7.1 * 86400e3, 'seven days');
  assert.equal((await grantRow(oldId)).reason, 'EXPIRED');
  assert.deepEqual(await cw.inviteLink(ask), { ...link, replay: true });
  const same = await cw.inviteLink({ ...header(), folderId });
  assert.deepEqual([same.grantId, same.path, same.replay], [link.grantId, link.path, false], 'asking again returns the open link');
  await assert.rejects(pool.query(`INSERT INTO catalog_cowork(user_id,generation_id,folder_id,token_hash,token_kek_version) VALUES ($1,$2,$3,$4,1)`,
    [A.userId, A.generationId, folderId, sha('second')]), { code: '23505' }, 'one open link per target');
  const mine = (await cw.list({ userId: A.userId, side: 'mine' })).items;
  assert.deepEqual(mine.map((g) => [g.grantId, g.state, g.guestId, g.target, g.name, g.targetId]), [[link.grantId, 'PENDING', null, 'FOLDER', 'Open session', folderId]],
    'the owner sees the target of a pending grant');

  // 2) Before accepting: the minimum to decide. Every refusal is the same 404.
  const { owner: card, ...preview } = await cw.previewLink({ userId: C.userId, token });
  assert.deepEqual(preview, { state: 'PENDING', ownerId: A.userId, era: String(A.era), epoch: String(A.epoch),
    target: 'FOLDER', name: 'Open session', expiresAt: link.expiresAt, grantId: null, alreadyFriends: false });
  assert.deepEqual(Object.keys(card).sort(), ['displayName', 'handle', 'userId']);
  assert.equal(card.userId, A.userId, 'the preview names its owner, no more than a card');
  await gone(C, newToken(), 'unknown token');
  await gone(C, 'not-a-token', 'malformed token');
  await gone(A, token, 'the owner');
  await rejects(cw.accept({ ...header(), userId: C.userId, grantId: link.grantId, ifMatch: '"1"' }), 'NOT_FOUND');
  await social.block({ userId: D.userId, otherId: A.userId });
  await gone(D, token, 'guest blocked the owner');
  await social.unblock({ userId: D.userId, otherId: A.userId });
  await social.block({ userId: A.userId, otherId: D.userId });
  await gone(D, token, 'owner blocked the guest');
  assert.equal((await grantRow(link.grantId)).state, 'PENDING', 'refusals do not spend the link');
  await rejects(accept(C, token, { epoch: String(BigInt(A.epoch) + 1n) }), 'CATALOG_EPOCH_STALE');

  // 3) Someone who already collaborates there keeps that grant and the link stays open.
  await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES(least($1::text,$2::text),greatest($1::text,$2::text))', [A.userId, V.userId]);
  const invited = await cw.invite({ ...header(), friendId: V.userId, folderId });
  const viaInvite = await accept(V, token);
  assert.deepEqual([viaInvite.grantId, viaInvite.state, viaInvite.version], [invited.grantId, 'ACTIVE', '2'], 'the invitation pending for them is the one accepted');
  assert.equal((await pool.query("SELECT FROM social_notifications WHERE kind='COWORK_INVITE'")).rowCount, 0);
  assert.equal((await accept(V, token)).grantId, invited.grantId, 'already a collaborator');
  assert.deepEqual([(await grantRow(link.grantId)).state, (await grantRow(link.grantId)).guest_id], ['PENDING', null]);
  assert.equal((await pool.query("SELECT FROM catalog_cowork WHERE guest_id=$1 AND state<>'CLOSED'", [V.userId])).rowCount, 1, 'nothing duplicated');

  // 4) Two people accept at once: one wins. They become friends and a request pending between them is settled.
  const requestOf = async (from) => {
    const id = `fr-${crypto.randomUUID()}`;
    await pool.query('INSERT INTO social_friend_requests(request_id,from_user_id,to_user_id) VALUES ($1,$2,$3)', [id, from.userId, A.userId]);
    return id;
  };
  const asked = { [C.userId]: await requestOf(C), [E.userId]: await requestOf(E) };
  const winKey = { [C.userId]: key(), [E.userId]: key() };
  const race = await Promise.allSettled([C, E].map((lib) => accept(lib, token, { idempotencyKey: winKey[lib.userId] })));
  assert.deepEqual(race.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const [winner, loser] = race[0].status === 'fulfilled' ? [C, E] : [E, C];
  const won = race.find((r) => r.status === 'fulfilled').value;
  await refused(Promise.reject(race.find((r) => r.status === 'rejected').reason), 'the second acceptance');
  assert.deepEqual(won, { grantId: link.grantId, state: 'ACTIVE', version: '2', replay: false });
  const active = await grantRow(link.grantId);
  assert.deepEqual([active.guest_id, active.state, active.door_id !== null, active.token_hash === sha(token)], [winner.userId, 'ACTIVE', true, true]);
  assert.deepEqual([await friends(A, winner), await friends(A, loser)], [true, false]);
  const requestState = async (id) => (await pool.query('SELECT state FROM social_friend_requests WHERE request_id=$1', [id])).rows[0].state;
  assert.deepEqual([await requestState(asked[winner.userId]), await requestState(asked[loser.userId])], ['ACCEPTED', 'PENDING']);
  assert.deepEqual([await reaches(winner, link.grantId), await reaches(loser, link.grantId)], [true, false]);
  assert.equal((await pool.query("SELECT actor_id FROM catalog_edit_audit WHERE grant_id=$1 AND action='ACCEPT'", [link.grantId])).rows[0].actor_id, winner.userId);

  // 5) Used: its guest gets the same answer again; for anyone else it no longer exists. The owner's next link is a new one.
  assert.deepEqual(await accept(winner, token, { idempotencyKey: winKey[winner.userId] }), { ...won, replay: true });
  assert.deepEqual(await accept(winner, token), won);
  assert.equal((await cw.previewLink({ userId: winner.userId, token })).grantId, link.grantId);
  assert.equal((await cw.previewLink({ userId: winner.userId, token })).alreadyFriends, true, 'accepting made them friends');
  await gone(loser, token, 'used link');
  await gone(D, token, 'used link, blocked');
  // Replaying the first request describes the link as it is now: no path to copy once someone used it.
  assert.deepEqual(await cw.inviteLink(ask), { grantId: link.grantId, state: 'ACTIVE', version: '2', expiresAt: link.expiresAt, path: null, replay: true });
  const nextAsk = { ...header(), folderId };
  const next = await cw.inviteLink(nextAsk);
  assert.notEqual(next.grantId, link.grantId);
  assert.notEqual(next.path, link.path);
  assert.deepEqual(await cw.inviteLink(nextAsk), { ...next, replay: true }, 'still open: the same link');

  // 6) Cancelled like any pending invitation.
  await rejects(cw.cancel({ ...header(), userId: loser.userId, grantId: next.grantId, ifMatch: '"1"' }), 'NOT_FOUND');
  await assert.rejects(pool.query("UPDATE catalog_cowork SET state='CLOSED',reason='X',closed_at=now(),version=2,guest_id=$2 WHERE grant_id=$1",
    [next.grantId, loser.userId]), { code: 'BGN04' }, 'a link gets its guest only by becoming active');
  assert.equal((await cw.cancel({ ...header(), grantId: next.grantId, ifMatch: '"1"' })).state, 'CLOSED');
  assert.deepEqual([(await grantRow(next.grantId)).reason, (await grantRow(next.grantId)).guest_id], ['CANCEL', null]);
  await gone(loser, tokenOfLink(next), 'cancelled link');
  assert.deepEqual(await cw.inviteLink(nextAsk), { grantId: next.grantId, state: 'CLOSED', version: '2', expiresAt: next.expiresAt, path: null, replay: true },
    'a cancelled link is not handed out again by a replay');
  assert.equal((await cw.list({ userId: A.userId, side: 'mine', grantId: next.grantId })).items.length, 0);

  // 7) A folder link, and the end of the friendship closes what the link opened.
  const { folder } = await createFolders({ libraryTx }).create({ ...header(), name: 'Sessions' });
  const folderLink = await cw.inviteLink({ ...header(), folderId: folder.folderId });
  assert.equal((await cw.previewLink({ userId: loser.userId, token: tokenOfLink(folderLink) })).target, 'FOLDER');
  assert.equal((await accept(loser, tokenOfLink(folderLink))).state, 'ACTIVE');
  assert.deepEqual((await cw.list({ userId: loser.userId, side: 'received' })).items.map((g) => [g.grantId, g.state, g.name, g.targetId]),
    [[folderLink.grantId, 'ACTIVE', 'Sessions', folder.folderId]]);
  const spare = await cw.inviteLink({ ...header(), folderId }); // open while they were still friends
  await social.unfriend({ userId: winner.userId, otherId: A.userId });
  assert.deepEqual([(await grantRow(link.grantId)).state, (await grantRow(link.grantId)).reason, await reaches(winner, link.grantId)], ['CLOSED', 'UNFRIEND', false]);
  await gone(winner, token, 'closed grant');
  // An old open link is no way back for the ex-friend: it closed with the friendship (0093). A new friendship needs another invitation.
  assert.deepEqual([(await grantRow(spare.grantId)).state, (await grantRow(spare.grantId)).reason], ['CLOSED', 'UNFRIEND']);
  await gone(winner, tokenOfLink(spare), 'open link from before the unfriend');
  assert.equal(await friends(A, winner), false, 'refusing the old link does not make them friends');
  assert.equal((await accept(loser, tokenOfLink(folderLink))).state, 'ACTIVE', 'other friendships keep their grants');
  const fresh = await cw.inviteLink({ ...header(), folderId });
  assert.deepEqual([(await accept(winner, tokenOfLink(fresh))).state, await friends(A, winner)], ['ACTIVE', true], 'a new link is a new invitation');

  // Only the hash is stored: no token in the grants nor in the saved results.
  const stored = JSON.stringify([(await pool.query('SELECT * FROM catalog_cowork')).rows, (await pool.query('SELECT * FROM catalog_cowork_requests')).rows]);
  for (const secret of [token, tokenOfLink(next), tokenOfLink(folderLink), tokenOfLink(spare), tokenOfLink(fresh)]) assert.equal(stored.includes(secret), false);
}));
