'use strict';
// Ola 5 — laboratorio de copias guardadas sobre un PostgreSQL ya migrado: bibliotecas nativas, beats subidos como el navegador (Direct B sobre el
// Telegram FAKE) y las piezas reales (door-store, saved-copies, file-keys, media, queries, purge, Inbox). Lo comparten la suite del catálogo
// (catalog-saved-copies.integration.cjs) y el recorrido por HTTP (catalog-copies-http.integration.cjs). Etiqueta FAKE: sin proveedor real.
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');
const authority = require('../../catalog/authority.js');
const operations = require('../../catalog/operations.js');
const queries = require('../../catalog/queries.js');
const commands = require('../../catalog/commands.js');
const purgeMod = require('../../catalog/purge.js');
const { createCatalogWorker } = require('../../catalog/worker.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const journalMod = require('../../catalog-deletion-journal.js');
const { createDirectSeeder } = require('./catalog-direct-seeder.cjs');
const mediaMod = require('../../catalog/media.js');
const { createFakeTelegramServer } = require('./catalog-fake-mtproto.cjs');
const { seedDrawer, testFileKeys, testKeyring, keyedOperations } = require('./catalog-file-keys.cjs');
const { buildDoors } = require('../../catalog/shared-media.js');
const { insertDoorInTx } = require('../../catalog/door-store.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { catalogLimits } = require('../../access-runtime.js');
const { createSavedCopies } = require('../../catalog/saved-copies.js');
const { createInbox } = require('../../social/inbox.js');

const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
const sdk = { Api, bigInt };
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;

// What a fresh database needs before any library: the lab bot, the native activation and an open drawer.
async function prepareLab(pool) {
  await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
  await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
  await seedDrawer(pool);
}
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
function modules(pool, { maxCopies = null } = {}) {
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
  const { doorStore, shares } = buildDoors({ enabled: true, pool, authority: a, fileKeys, keyring: testKeyring(), resolveAccess: async () => catalogLimits(null) });
  const copies = createSavedCopies({ pool, authority: auth(pool), fileKeys, resolveAccess: async () => ({ maxBeats: maxCopies }), inbox: createInbox({ pool }) });
  return { a, fileKeys, ops, q, cmd, transport, worker, purge, media, doorStore, shares, copies, server };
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
const sharing = (pool, lib, beatId, privacy) => pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ($1, $2, $3)
  ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET privacy = EXCLUDED.privacy, version = catalog_beat_sharing.version + 1`, [lib.userId, beatId, privacy]);
const openDoor = (m, lib, beatId, over) => m.doorStore.createDoor({ ...hdrOf(lib), idempotencyKey: key(), mode: 'OPEN', beatIds: [beatId], ...over });
// Una puerta PURCHASE como la escribiría un módulo del servidor: el dueño ya no puede abrirla a mano (door-store responde KIND_MANAGED), pero
// la regla de acceso de ese tipo sigue en doors.js y se sigue probando.
async function purchaseDoor(pool, m, lib, beatId, memberUserIds) {
  return createLibraryTx({ pool, authority: m.a, variant: 'test' }).mutate(lib.userId, { era: lib.era, epoch: lib.epoch }, async ({ client, uid }) => {
    const door = await insertDoorInTx(client, uid, { kind: 'PURCHASE', mode: 'RESTRICTED', beatIds: [beatId] });
    await client.query('INSERT INTO access_door_members(owner_user_id, door_id, member_user_id) SELECT $1, $2, unnest($3::text[])', [uid, door.doorId, memberUserIds]);
    return door;
  });
}
// Ola 3: los enlaces y los packs los crea share-store (door-store responde KIND_MANAGED); el token sale de su ruta /l/<token> o /p/<token>.
const tokenOf = (share) => share.path.split('/').pop();
const linkFor = async (m, lib, beatId) => { const { link } = await m.shares.linkForBeat({ ...hdrOf(lib), idempotencyKey: key(), beatId }); return { ...link, doorToken: tokenOf(link) }; };
const packFor = async (m, lib, beatIds) => { const { pack } = await m.shares.createPack({ ...hdrOf(lib), idempotencyKey: key(), title: 'Pack', beatIds, expires: 'never' }); return { ...pack, doorToken: tokenOf(pack) }; };
const currentFile = async (pool, uid, beatId, slot) => (await pool.query('SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = $3', [uid, beatId, slot])).rows[0].file_id;

module.exports = { prepareLab, auth, modules, nativeLibrary, hdrOf, drain, seedBeat, sharing, openDoor, purchaseDoor, tokenOf, linkFor, packFor, currentFile, key, sha };
