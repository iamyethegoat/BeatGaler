'use strict';
// Ola 4 · S7 foto de perfil sobre PostgreSQL real aislado y Telegram FAKE (`node scripts/catalog-check.cjs T12`). El «navegador» cifra la foto
// con BGE1 y la envía por Direct B a un cajón; el Cloud (catalog/profile-images.js real) solo persiste la identidad del envío y la clave
// envuelta, comprueba el mensaje (marcador y tamaño) y publica. Prueba: un PUBLISHED, SUPERSEDED, una subida a la vez, caducidad, cancelación,
// verificación, KEY_ID_TAKEN, 404 con retirada PROFILE y que el gateway del servidor no envía ni descarga un solo byte. No es G2.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const g = require('../../catalog/transport-gateway.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const { createProfileImages, loadPublishedImage, IMAGE_PLAIN_MAX } = require('../../catalog/profile-images.js');
const { cipherSizeOf } = require('../../catalog/file-keys.js');
const { createFakeTelegramServer } = require('../helpers/catalog-fake-mtproto.cjs');
const { DRAWER_CHAT, seedDrawer, testDrawers, testFileKeys, bge1Encrypt, bge1ReadPlain } = require('../helpers/catalog-file-keys.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const SESSION = { webSessionHash: 'a'.repeat(64), sessionId: 'ds-00000000-0000-4000-8000-000000000001' };
let seq = 0;

async function withDb(fn) {
  const h = await db.createCatalogTestDb(); const pool = new Pool({ ...h.config, max: 8 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
    await seedDrawer(pool);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
const resolvePeer = async (chatId) => ({ peer: peerOf(chatId), channel: true });
const authOf = (pool) => authority.createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' });
// Doble de profiles.resolveHandle (contrato §2.2; la retirada PROFILE la comprueba también profile-images).
const profiles = { async resolveHandle(q, handle) { const r = (await q.query('SELECT user_id, profile_id, handle FROM catalog_public_profiles WHERE handle = $1', [handle])).rows[0]; return r ? { ownerId: r.user_id, profileId: r.profile_id, handle: r.handle, moved: false } : null; } };
function modules(pool, options = {}) {
  const server = createFakeTelegramServer();
  const serverGw0 = telegramOp.createOperatorTelegram({ client: server.session({ selfId: '20' }), sdk, senderId: '20', botId: 'Bot20', resolvePeer });
  const cloud = { sendPart: 0, downloadPart: 0, verifyMessage: 0 };
  const serverGw = { ...serverGw0, sendPart: async (x) => { cloud.sendPart++; return serverGw0.sendPart(x); }, downloadPart: async (x) => { cloud.downloadPart++; return serverGw0.downloadPart(x); }, verifyMessage: async (x) => { cloud.verifyMessage++; return serverGw0.verifyMessage(x); } };
  const browserClient = server.session({ selfId: '20' });
  const browserGw = telegramOp.createOperatorTelegram({ client: browserClient, sdk, senderId: '20', botId: 'Bot20', resolvePeer });
  const images = createProfileImages({ pool, authority: authOf(pool), gateway: serverGw, drawers: testDrawers(), fileKeys: testFileKeys(), profiles, ...options });
  return { pool, images, server, cloud, browserClient, browserGw };
}
async function owner(pool, { profile = true } = {}) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await authOf(pool).provisionLibrary({ userId: id })).context;
  const lib = { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch, handle: null, profileId: null };
  if (profile) {
    const doorId = `door-${crypto.randomUUID()}`;
    await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights) VALUES ($1, $2, 'PROFILE', 'OPEN', 'LISTEN_DOWNLOAD')", [id, doorId]);
    lib.handle = `user${seq}.1234`; lib.profileId = `pf-${crypto.randomUUID()}`;
    await pool.query('INSERT INTO catalog_public_profiles(user_id, profile_id, handle, profile_door_id) VALUES ($1, $2, $3, $4)', [id, lib.profileId, lib.handle, doorId]);
  }
  return lib;
}
const hdr = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
const webp = (n, salt) => { const out = Buffer.alloc(n); const b = crypto.createHash('sha256').update(String(salt)).digest(); for (let i = 0; i < n; i += 32) b.copy(out, i, 0, Math.min(32, n - i)); out.write('RIFF', 0, 'ascii'); return out; };
// El navegador: cifra con una clave nueva, pide el ticket y envía el documento con el marcador del ticket.
async function browserUpload(m, lib, plain, { stop = null, keyId = crypto.randomUUID(), tamper = null } = {}) {
  const raw = crypto.randomBytes(32); const cipher = bge1Encrypt(raw, keyId, plain);
  const ticket = await m.images.begin({ ...hdr(lib), ...SESSION, plainSize: plain.length, sizeBytes: cipher.length, sha256: sha(cipher), keyId, key: raw.toString('base64url') });
  if (stop === 'afterTicket') return { ticket, cipher, raw, keyId };
  const body = tamper ? tamper(cipher) : cipher;
  const inputFile = await m.browserClient.uploadFile({ file: { name: ticket.filename, size: body.length, buffer: body }, workers: 1 });
  const request = telegramOp.buildSendMedia(sdk, { peer: peerOf(ticket.chatId), inputFile, mimeType: ticket.mime, fileName: ticket.filename, caption: ticket.caption, randomId: ticket.randomId });
  const { messageId } = g.receiptFromUpdates(await m.browserClient.invoke(request), { randomId: ticket.randomId });
  if (stop === 'afterSend') return { ticket, cipher, raw, keyId, messageId };
  const published = await m.images.publish({ ...hdr(lib), imageId: ticket.imageId, receipt: { messageId } });
  return { ticket, cipher, raw, keyId, messageId, published };
}
async function decrypt(m, dto) {
  const p = dto.encryption.parts[0];
  const read = async (offset, limit) => { const chunks = []; for await (const c of await m.browserGw.downloadPart({ chatId: p.chatId, messageId: p.messageId, offset, limit })) chunks.push(Buffer.from(c)); return Buffer.concat(chunks).subarray(0, limit); };
  return bge1ReadPlain(Buffer.from(dto.encryption.key, 'base64url'), dto.encryption.keyId, p.plainSize, 0, p.plainSize, read, p.partIndex);
}
const code = (c, status) => (e) => { assert.equal(e && e.code, c, e && e.message); if (status) assert.equal(e.status, status); return true; };
const statuses = async (pool, lib) => (await pool.query('SELECT status, count(*)::int AS n FROM catalog_profile_images WHERE user_id = $1 GROUP BY status ORDER BY status', [lib.userId])).rows;

test('S7: el navegador sube la foto por Direct B y el Cloud solo publica metadatos; una PUBLISHED, la anterior SUPERSEDED; el dueño y el @ la descifran', () => withDb(async (pool) => {
  const m = modules(pool); const lib = await owner(pool);
  const photo1 = webp(150_000, 'p1');
  const r1 = await browserUpload(m, lib, photo1);
  assert.deepEqual([r1.ticket.chatId, r1.ticket.botId, r1.ticket.caption, r1.ticket.size, r1.ticket.plainSize], [DRAWER_CHAT, 'Bot20', `catalog:v1 image=${r1.ticket.imageId}`, cipherSizeOf(photo1.length), photo1.length]);
  assert.equal(r1.published.replay, false); assert.equal(r1.published.superseded, null);
  assert.deepEqual(await loadPublishedImage(pool, lib.userId), r1.published.image);
  const row = (await pool.query('SELECT status, key_id::text AS key_id, wrapped_key, size_bytes = catalog_bge1_cipher_size(plain_size) AS coherent FROM catalog_profile_images WHERE image_id = $1', [r1.ticket.imageId])).rows[0];
  assert.deepEqual([row.status, row.key_id, row.coherent, row.wrapped_key.includes(r1.raw.toString('base64url'))], ['PUBLISHED', r1.keyId, true, false], 'solo la clave envuelta');
  assert.equal((await pool.query('SELECT objects_count::int AS n FROM transport_drawers WHERE chat_id = $1', [DRAWER_CHAT])).rows[0].n, 1, 'la foto cuenta en el cajón');
  assert.deepEqual(await m.images.publish({ ...hdr(lib), imageId: r1.ticket.imageId, receipt: { messageId: r1.messageId } }), { image: r1.published.image, replay: true });

  const mine = await m.images.access({ userId: lib.userId });
  assert.deepEqual([mine.imageId, mine.mime, mine.plainSize, mine.encryption.scheme, mine.encryption.keyId], [r1.ticket.imageId, 'image/webp', photo1.length, 'BGE1', r1.keyId]);
  assert.ok((await decrypt(m, mine)).equals(photo1), 'el dueño descifra la foto');
  const pub = await m.images.publicAccess({ handle: lib.handle });
  assert.ok((await decrypt(m, pub)).equals(photo1), 'el visitante la descifra por el @');
  assert.equal(pub.cacheKey, `${lib.profileId}:${r1.keyId}`);
  assert.doesNotMatch(JSON.stringify(pub), new RegExp(`${lib.userId}\\b`), 'nunca usr_ ni el id de la cuenta');

  // Segunda foto: la primera pasa a SUPERSEDED en la misma transacción; el acceso da la nueva con su revisión.
  const photo2 = webp(90_000, 'p2');
  const r2 = await browserUpload(m, lib, photo2);
  assert.equal(r2.published.superseded, r1.ticket.imageId);
  assert.notEqual(r2.published.image.revision, undefined);
  assert.deepEqual(await statuses(pool, lib), [{ status: 'PUBLISHED', n: 1 }, { status: 'SUPERSEDED', n: 1 }]);
  assert.ok((await decrypt(m, await m.images.publicAccess({ handle: lib.handle }))).equals(photo2));
  assert.equal(m.cloud.sendPart, 0); assert.equal(m.cloud.downloadPart, 0); assert.equal(m.cloud.verifyMessage, 2); assert.equal(m.server.counters().deletes, 0, 'nada se borra en el proveedor');
}));

test('S7: una subida a la vez, caducidad y cancelación; marcador o tamaño distintos → FAILED; KEY_ID_TAKEN; entradas inválidas', () => withDb(async (pool) => {
  const m = modules(pool); const lib = await owner(pool); const other = await owner(pool);
  const photo = webp(40_000, 'q');
  const t1 = await browserUpload(m, lib, photo, { stop: 'afterTicket' });
  await assert.rejects(browserUpload(m, lib, photo, { stop: 'afterTicket' }), (e) => e.code === 'IMAGE_UPLOAD_IN_PROGRESS' && e.detail.retryAfterMs > 0);
  assert.deepEqual(await m.images.cancel({ ...hdr(other), imageId: t1.ticket.imageId }), { cancelled: false }, 'otra cuenta no la cancela');
  assert.deepEqual(await m.images.cancel({ ...hdr(lib), imageId: t1.ticket.imageId, code: 'FLOOD_WAIT_5' }), { cancelled: true });
  assert.deepEqual(await m.images.cancel({ ...hdr(lib), imageId: t1.ticket.imageId }), { cancelled: false });
  await assert.rejects(m.images.publish({ ...hdr(lib), imageId: t1.ticket.imageId, receipt: { messageId: 1 } }), code('IMAGE_STATE_CONFLICT', 409));

  const t2 = await browserUpload(m, lib, photo, { stop: 'afterTicket' });
  await pool.query("UPDATE catalog_profile_images SET created_at = now() - interval '11 minutes' WHERE image_id = $1", [t2.ticket.imageId]);
  const ok = await browserUpload(m, lib, photo);
  assert.equal((await pool.query('SELECT last_error FROM catalog_profile_images WHERE image_id = $1', [t2.ticket.imageId])).rows[0].last_error, 'UPLOAD_EXPIRED');

  // Recibo que apunta a otro mensaje (la foto anterior): el marcador no es el de esta foto.
  const t3 = await browserUpload(m, lib, photo, { stop: 'afterTicket' });
  await assert.rejects(m.images.publish({ ...hdr(lib), imageId: t3.ticket.imageId, receipt: { messageId: ok.messageId } }), code('IMAGE_VERIFY_FAILED', 409));
  // Marcador correcto, otro tamaño.
  const t4 = await browserUpload(m, lib, photo, { stop: 'afterSend', tamper: (c) => c.subarray(0, c.length - 10) });
  await assert.rejects(m.images.publish({ ...hdr(lib), imageId: t4.ticket.imageId, receipt: { messageId: t4.messageId } }), code('IMAGE_VERIFY_FAILED', 409));
  assert.deepEqual((await pool.query("SELECT last_error FROM catalog_profile_images WHERE image_id = ANY($1) ORDER BY created_at", [[t3.ticket.imageId, t4.ticket.imageId]])).rows.map((r) => r.last_error), ['PROVIDER_CAPTION_MISMATCH', 'IMAGE_SIZE_MISMATCH']);
  assert.equal((await m.images.access({ userId: lib.userId })).imageId, ok.ticket.imageId, 'los fallos no cambian la foto en uso');

  // El key_id no se repite con otra foto ni con un MAIN o un archivo.
  await assert.rejects(browserUpload(m, lib, photo, { stop: 'afterTicket', keyId: ok.keyId }), code('KEY_ID_TAKEN', 409));
  await assert.rejects(browserUpload(m, other, photo, { stop: 'afterTicket', keyId: ok.keyId }), code('KEY_ID_TAKEN', 409));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_profile_images WHERE status = 'STAGED'")).rows[0].n, 0);

  const k = { keyId: crypto.randomUUID(), key: crypto.randomBytes(32).toString('base64url') };
  const good = { ...hdr(lib), ...SESSION, plainSize: 1000, sizeBytes: cipherSizeOf(1000), sha256: sha('c'), ...k };
  for (const bad of [{ plainSize: IMAGE_PLAIN_MAX + 1, sizeBytes: cipherSizeOf(IMAGE_PLAIN_MAX + 1) }, { plainSize: 0 }, { sizeBytes: 1000 }, { sha256: 'x' }, { keyId: 'nope' }, { key: 'short' }]) {
    await assert.rejects(m.images.begin({ ...good, ...bad }), code('INPUT_INVALID', 400), JSON.stringify(bad));
  }
  await assert.rejects(m.images.begin({ ...good, sessionId: undefined }), code('SESSION_LEASE_INVALID'));
  await assert.rejects(m.images.publish({ ...hdr(lib), imageId: 'pi-nope', receipt: { messageId: 1 } }), code('INPUT_INVALID', 400));
  await assert.rejects(m.images.publish({ ...hdr(other), imageId: ok.ticket.imageId, receipt: { messageId: ok.messageId } }), code('NOT_FOUND', 404), 'la foto de otra cuenta no existe para mí');
  const noVerifier = createProfileImages({ pool, authority: authOf(pool), gateway: null, drawers: testDrawers(), fileKeys: testFileKeys(), profiles });
  await assert.rejects(noVerifier.begin({ ...good, keyId: crypto.randomUUID() }), code('TRANSFER_UNAVAILABLE', 503));
  assert.equal(m.cloud.sendPart, 0); assert.equal(m.cloud.downloadPart, 0);
}));

test('S7: por el @ 404 idéntico sin perfil, sin foto, @ desconocido o con retirada PROFILE; el dueño sigue viendo la suya', () => withDb(async (pool) => {
  const m = modules(pool); const lib = await owner(pool); const bare = await owner(pool);
  await assert.rejects(m.images.publicAccess({ handle: lib.handle }), code('NOT_FOUND', 404), 'sin foto');
  await assert.rejects(m.images.access({ userId: lib.userId }), code('NOT_FOUND', 404));
  await browserUpload(m, lib, webp(10_000, 'r'));
  for (const handle of ['nobody.0000', bare.handle, '', 'x'.repeat(200)]) await assert.rejects(m.images.publicAccess({ handle }), code('NOT_FOUND', 404), handle.slice(0, 20));
  const holdId = `mh-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id) VALUES ($1, $2, 'PROFILE', $3)", [holdId, lib.userId, lib.profileId]);
  await assert.rejects(m.images.publicAccess({ handle: lib.handle }), code('NOT_FOUND', 404), 'retirada PROFILE');
  assert.equal((await m.images.access({ userId: lib.userId })).encryption.scheme, 'BGE1', 'el dueño no pierde su foto');
  await pool.query("UPDATE moderation_holds SET state = 'LIFTED', lifted_at = now() WHERE hold_id = $1", [holdId]);
  assert.equal((await m.images.publicAccess({ handle: lib.handle })).mime, 'image/webp');
}));
