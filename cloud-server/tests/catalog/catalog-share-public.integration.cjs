'use strict';
// Ola 3 · S3 — la API pública /share/v1 (share-public + shared-media.issueSharedAccessMany) contra PostgreSQL real aislado
// (`node scripts/catalog-check.cjs T14`). Beats sembrados como el navegador (Direct B sobre el Telegram FAKE); las puertas PACK y LINK se
// insertan en SQL tal como las dejará el almacén del dueño (S2), y la resolución del token y los arriendos de visitante (S4) son dobles.
// Cubre el SQL propio: página (beats ACTIVE en orden, título, MASTER descargable solo con descargas), puerta viva o 404 (PAUSED, caducada,
// REVOKED, dueño en cuarentena), acceso por ítem, contador de reproducciones, y el token fuera de los logs. Etiqueta FAKE.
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
const { createCatalogWorker } = require('../../catalog/worker.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const { createDirectSeeder } = require('../helpers/catalog-direct-seeder.cjs');
const mediaMod = require('../../catalog/media.js');
const { createFakeTelegramServer } = require('../helpers/catalog-fake-mtproto.cjs');
const { seedDrawer, testDrawers, testFileKeys, testKeyring, withTestKeys } = require('../helpers/catalog-file-keys.cjs');
const { buildDoors } = require('../../catalog/shared-media.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createSharePublic } = require('../../catalog/share-public.js');
const { publicNameOf } = require('../../identity-accounts.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const H = sha('x');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;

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
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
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
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch };
}
const hdrOf = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
// Un beat con MASTER y FILES:0, subido como el navegador y confirmado.
async function seedBeat(pool, m, lib, name) {
  const hdr = hdrOf(lib);
  const master = crypto.randomBytes(5000); const wav = crypto.randomBytes(7000);
  const part = (partKey, slotKey, role, bytes, filename, mime) => ({ partKey, slotKey, role, partIndex: 0, size: bytes.length, sha256: sha(bytes), filename, mime });
  const op = await m.ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'IMPORT',
    parts: [part('m0', 'MASTER', 'MASTER', master, 'beat.mp3', 'audio/mpeg'), part('w0', 'FILES:0', 'WAV', wav, 'beat.wav', 'audio/wav')], metadata: { name } } });
  for (const [k, bytes] of [['m0', master], ['w0', wav]]) {
    const cap = await m.transport.issueUploadCapability({ ...hdr, operationId: op.operationId, partKey: k });
    assert.equal((await m.transport.uploadPart({ ...hdr, token: cap.token, stream: Readable.from([bytes]) })).status, 200);
  }
  for (let i = 0; i < 6; i++) { await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [lib.userId]); await m.worker.runOnce({ kinds: ['TRANSFER_VERIFY'] }); }
  assert.equal((await m.ops.commitOperation({ ...hdr, operationId: op.operationId })).status, 200);
  return op.beatId;
}
const beatVersion = async (pool, lib, beatId) => (await pool.query('SELECT version::text AS version FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId])).rows[0].version;
// Una puerta con token como la dejará el almacén del dueño (S2): solo el hash del token y la versión de la clave que lo derivó.
async function tokenDoor(pool, lib, { kind, rights = 'LISTEN', beatIds, title = null }) {
  const token = crypto.randomBytes(16).toString('base64url');
  const doorId = `door-${crypto.randomUUID()}`;
  await pool.query(`INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, token_kek_version) VALUES ($1, $2, $3, 'OPEN', $4, $5, 1)`,
    [lib.userId, doorId, kind, rights, sha(token)]);
  if (title) await pool.query('INSERT INTO access_door_packs(owner_user_id, door_id, title) VALUES ($1, $2, $3)', [lib.userId, doorId, title]);
  await pool.query(`INSERT INTO access_door_beats(owner_user_id, door_id, beat_id, position) SELECT $1, $2, b.id, (b.ord - 1)::int FROM unnest($3::text[]) WITH ORDINALITY AS b(id, ord)`,
    [lib.userId, doorId, beatIds]);
  return { token, doorId };
}
// door-store.resolveToken (S2) mínimo: el dueño, la puerta y el tipo del hash, en cualquier estado.
const resolveToken = async (queryable, tokenHash) => {
  const r = (await queryable.query('SELECT owner_user_id, door_id, kind FROM access_doors WHERE token_hash = $1', [tokenHash])).rows[0];
  return r ? { ownerId: r.owner_user_id, doorId: r.door_id, kind: r.kind } : null;
};
function spyConsole() {
  const lines = []; const saved = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  const text = (x) => { if (x instanceof Error) return `${x.message} ${x.stack}`; try { return JSON.stringify(x); } catch { return String(x); } };
  for (const k of Object.keys(saved)) console[k] = (...a) => lines.push(a.map(text).join(' '));
  return { lines, restore: () => Object.assign(console, saved) };
}
const rejects404 = (p, label) => assert.rejects(p, (e) => { assert.deepEqual([e.code, e.status, e.detail], ['NOT_FOUND', 404, {}], label); return true; }, label);

test('S3 /share/v1 contra PostgreSQL: página, acceso por ítem, played, puerta apagada/caducada/borrada y cuarentena; el token fuera de los logs', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  const m = modules(pool);
  const b1 = await seedBeat(pool, m, A, 'Alpha');
  const b2 = await seedBeat(pool, m, A, 'Beta');
  const b3 = await seedBeat(pool, m, A, 'Gamma');
  const foreign = await seedBeat(pool, m, B, 'Other');
  await m.cmd.trashBeats({ ...hdrOf(A), idempotencyKey: key(), items: [{ beatId: b2, expectedVersion: await beatVersion(pool, A, b2) }] });
  const pack = await tokenDoor(pool, A, { kind: 'PACK', beatIds: [b3, b2, b1], title: 'Night Pack' });
  const link = await tokenDoor(pool, A, { kind: 'LINK', rights: 'LISTEN_DOWNLOAD', beatIds: [b1] });

  const { sharedMedia } = buildDoors({ enabled: true, keyring: testKeyring(), resolveAccess: async () => ({}), pool, authority: m.a, fileKeys: m.fileKeys });
  // El nombre público del dueño es la lectura real de la autoridad de cuentas (identity-accounts.publicNameOf) sobre esta base.
  await pool.query("UPDATE users SET username = 'purp' WHERE id = $1", [A.userId]);
  const ownerNameOf = (id) => publicNameOf((sql, values) => pool.query(sql, values), id);
  assert.equal(await ownerNameOf(B.userId), null, 'without a username there is no public name');
  const leases = [];
  const visitorDirect = {
    async reserve(a) { leases.push(a); return { session_id: 'ds-v', lease_state: 'RESERVED', drawers: [] }; },
    async session(a) { leases.push(a); return { session_id: 'ds-v', lease_state: 'RESERVED', drawers: [] }; },
    async stop() { return { released: true }; },
    async reportFlood() { return { accepted: true }; },
  };
  const share = createSharePublic({ doorStore: { resolveToken }, pool, sharedMedia, libraryTx: createLibraryTx({ pool, authority: m.a, variant: 'share' }), visitorDirect,
    ownerNameOf, keyring: testKeyring() });
  const visitor = crypto.randomBytes(32).toString('base64url');
  let ipN = 0;
  const as = (token, over = {}) => ({ token, visitor, ip: `192.0.2.${++ipN % 250}`, ...over });
  const owner = await m.media.issueAccess({ userId: A.userId, fileId: (await pool.query("SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'MASTER'", [A.userId, b1])).rows[0].file_id });

  const spy = spyConsole();
  try {
    // 1) la página: beats ACTIVE en el orden de la puerta, sin ids de usuario ni de puerta; un beat PRIVATE (sin fila de compartir) suena
    const opened = await share.open(as(pack.token));
    assert.deepEqual(opened.page.beats.map((b) => [b.beatId, b.name, b.files.length]), [[b3, 'Gamma', 0], [b1, 'Alpha', 0]]);
    assert.deepEqual([opened.page.kind, opened.page.title, opened.page.ownerName, opened.page.expiresAt, opened.page.downloads], ['PACK', 'Night Pack', 'purp', null, false]);
    assert.deepEqual(opened.prefetch.map((i) => [i.beatId, i.slot]), [[b3, 'MASTER']]);
    assert.equal(opened.session.lease_state, 'RESERVED');
    assert.equal(leases[0].doorId, pack.doorId);
    const json = JSON.stringify(opened);
    for (const id of [A.userId, pack.doorId, pack.token]) assert.equal(json.includes(id), false, 'no owner, door or token in the answer');

    // 2) el enlace con descarga activada: título = nombre del beat y solo el MASTER en files, con su tamaño en claro
    const toggle = async (downloadable) => m.cmd.patchBeat({ ...hdrOf(A), idempotencyKey: key(), beatId: b1,
      expectedVersion: await beatVersion(pool, A, b1), sharing: { downloadable } });
    assert.equal((await share.open(as(link.token))).page.downloads, false);
    await toggle(true);
    const linked = await share.open(as(link.token));
    assert.deepEqual([linked.page.kind, linked.page.title, linked.page.downloads], ['LINK', 'Alpha', true]);
    assert.deepEqual(linked.page.beats[0].files, [{ slot: 'MASTER', filename: 'beat.mp3', mime: 'audio/mpeg', plainSize: owner.plainSize }]);

    await toggle(false);
    assert.deepEqual((await share.open(as(link.token))).page.beats[0].files, []);
    await toggle(true);

    // 3) acceso por ítem: la misma clave y referencias que el dueño; fuera de la puerta, en la papelera, PROJECT o FILES:n → null
    const items = [[b1, 'MASTER'], [b1, 'FILES:0'], [b1, 'PROJECT'], [b2, 'MASTER'], [foreign, 'MASTER'], ['b-missing', 'MASTER']].map(([beatId, slot]) => ({ beatId, slot }));
    const got = await share.access(as(pack.token, { items }));
    assert.deepEqual(got.items.map((i) => i.access !== null), [true, false, false, false, false, false]);
    const a = got.items[0].access;
    assert.deepEqual(a.encryption, owner.encryption);
    assert.equal(a.cacheKey, `${owner.encryption.keyId}:${owner.revision}`);
    assert.ok(!('epoch' in a) && !('revisionLibrary' in a));

    // 4) played: una vez por visitante y beat; un beat fuera de la puerta o en la papelera → 404
    assert.deepEqual(await share.played(as(pack.token, { beatId: b1 })), { counted: true });
    assert.deepEqual(await share.played(as(pack.token, { beatId: b1 })), { counted: false });
    assert.deepEqual(await share.played(as(pack.token, { beatId: b3, visitor: crypto.randomBytes(32).toString('base64url') })), { counted: true });
    await rejects404(share.played(as(pack.token, { beatId: b2 })), 'played a trashed beat');
    await rejects404(share.played(as(pack.token, { beatId: foreign })), 'played a beat of another door');
    const stats = (await pool.query('SELECT plays::int AS plays, last_played_at FROM access_door_stats WHERE owner_user_id = $1 AND door_id = $2', [A.userId, pack.doorId])).rows[0];
    assert.equal(stats.plays, 2); assert.ok(stats.last_played_at);
    // 4b) downloaded: solo donde la puerta deja descargar (el enlace con descarga; el pack de solo escucha no cuenta), aparte de played
    assert.deepEqual(await share.downloaded(as(pack.token, { beatId: b1 })), { counted: false });
    assert.deepEqual(await share.downloaded(as(link.token, { beatId: b1 })), { counted: true });
    assert.deepEqual(await share.downloaded(as(link.token, { beatId: b1 })), { counted: false });
    const counters = async (doorId) => (await pool.query('SELECT plays::int AS plays, downloads::int AS downloads, saves::int AS saves FROM access_door_stats WHERE owner_user_id = $1 AND door_id = $2', [A.userId, doorId])).rows[0];
    assert.deepEqual([await counters(link.doorId), await counters(pack.doorId)], [{ plays: 0, downloads: 1, saves: 0 }, { plays: 2, downloads: 0, saves: 0 }]);

    // 5) apagada (PAUSED), caducada y de nuevo encendida
    await pool.query("UPDATE access_doors SET state = 'PAUSED' WHERE door_id = $1", [pack.doorId]);
    await rejects404(share.open(as(pack.token)), 'paused open');
    await rejects404(share.access(as(pack.token, { items: items.slice(0, 1) })), 'paused access');
    await rejects404(share.session(as(pack.token)), 'paused session');
    await rejects404(share.played(as(pack.token, { beatId: b3 })), 'paused played');
    await pool.query("UPDATE access_doors SET state = 'ACTIVE', expires_at = now() - interval '1 minute' WHERE door_id = $1", [pack.doorId]);
    await rejects404(share.open(as(pack.token)), 'expired open');
    await rejects404(share.access(as(pack.token, { items: items.slice(0, 1) })), 'expired access');
    await pool.query('UPDATE access_doors SET expires_at = NULL WHERE door_id = $1', [pack.doorId]);
    assert.equal((await share.open(as(pack.token))).page.title, 'Night Pack');

    // 6) dueño en cuarentena: 404 como todo lo demás
    await pool.query("INSERT INTO control_plane_flush_quarantine(user_id, field, value_sha256) VALUES ($1, 'telegram_chat_id', $2)", [A.userId, H]);
    await rejects404(share.open(as(pack.token)), 'owner quarantined');
    await rejects404(share.access(as(pack.token, { items: items.slice(0, 1) })), 'owner quarantined access');
    await pool.query("UPDATE control_plane_flush_quarantine SET resolved_at = now(), resolution = 'REBIND' WHERE user_id = $1", [A.userId]);

    // 7) borrada (REVOKED): 404 para siempre
    await pool.query("UPDATE access_doors SET state = 'REVOKED', revoked_at = now() WHERE door_id = $1", [pack.doorId]);
    await rejects404(share.open(as(pack.token)), 'revoked');
    await rejects404(share.open(as(crypto.randomBytes(16).toString('base64url'))), 'unknown token');
  } finally { spy.restore(); }
  const text = spy.lines.join('\n');
  for (const secret of [pack.token, link.token, visitor]) assert.equal(text.includes(secret), false, 'no token or visitor secret in logs');
}));
