'use strict';
// Ola 4 · S7 foto de perfil (DISENO-OLA4 §2.7, M4-4 = 0073): el camino del MAIN (prefix-packs.js) para un único objeto por cuenta.
//  - El NAVEGADOR reduce la foto (WebP 512×512), la cifra con BGE1 y una clave nueva y la sube por Direct B a un cajón. El Cloud nunca ve sus
//    bytes: persiste la identidad del envío y la clave envuelta ANTES del efecto (STAGED, C7.8), comprueba el mensaje en el proveedor (solo
//    metadatos: tamaño cifrado y marcador `catalog:v1 image=…`) y publica.
//  - Una foto PUBLISHED por cuenta; la anterior pasa a SUPERSEDED en la misma transacción. Una subida a la vez (STAGED caduca sola).
//    FAILED: cancelada, caducada o rechazada; nunca se sirve. En el proveedor no se borra nada.
//  - Acceso: el dueño siempre (access); cualquiera por el @ (publicAccess) salvo con una retirada PROFILE activa o el perfil sin resolver: 404
//    sin distinguir. La clave se desenvuelve después del COMMIT y nunca va a logs; la caché del cliente se ata a pf-…, nunca a usr_….
const crypto = require('crypto');
const { requireUserId } = require('./contract');
const { CatalogAuthorityError } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { imageCaptionFor, storedDocumentFor } = require('./transport-gateway');
const fileKeysMod = require('./file-keys');

const IMAGE_PLAIN_MAX = 1024 * 1024; // 0073: como mucho 1 MiB en claro (el cliente la deja en ≤ 200 KB)
const IMAGE_UPLOAD_TTL_MS = 10 * 60_000; // una subida STAGED más antigua se da por abandonada
const ACCESS_TTL_MS = 5 * 60_000;
const IMAGE_ID_RE = /^pi-[0-9a-f-]{36}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MIME = 'image/webp';

const IMAGE_COLUMNS = `image_id, chat_id, message_id::text AS message_id, document_id, size_bytes::text AS size_bytes, sha256, plain_size::text AS plain_size,
  key_id::text AS key_id, scheme, wrapped_key, kek_version, published_at`;
// La foto en uso de la cuenta $1; con $2 = true, solo si no hay una retirada PROFILE activa.
const PUBLISHED_SQL = `SELECT ${IMAGE_COLUMNS} FROM catalog_profile_images i WHERE i.user_id = $1 AND i.status = 'PUBLISHED'
  AND NOT ($2::boolean AND EXISTS (SELECT 1 FROM moderation_holds h WHERE h.target_owner_id = i.user_id AND h.target_kind = 'PROFILE' AND h.state = 'ACTIVE'))`;

// Lo que el perfil dice de su foto (S2/S5): { imageId, revision } | null. La revisión cambia con cada publicación.
const imageRef = (row) => (row ? { imageId: row.image_id, revision: String(new Date(row.published_at).getTime()) } : null);
async function loadPublishedImage(queryable, userId) {
  return imageRef((await queryable.query(PUBLISHED_SQL, [userId, false])).rows[0] || null);
}

// drawers: { writeDrawerFor, recordStored, leaseForTicket } (drawers.js); fileKeys: createFileKeys; profiles: { resolveHandle } (S2).
// Sin cajones, verificador o anillo: 503, como el MAIN.
function createProfileImages({ pool = null, authority = null, gateway = null, drawers = null, fileKeys = null, profiles = null, uploadTtlMs = IMAGE_UPLOAD_TTL_MS, accessTtlMs = ACCESS_TTL_MS, randomUUID = () => crypto.randomUUID(), randomBytes = crypto.randomBytes } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createProfileImages requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function') throw new Error('createProfileImages requires the catalog authority');
  if (drawers && ['writeDrawerFor', 'recordStored', 'leaseForTicket'].some((f) => typeof drawers[f] !== 'function')) throw new Error('createProfileImages drawers require writeDrawerFor, recordStored and leaseForTicket');
  if (profiles && typeof profiles.resolveHandle !== 'function') throw new Error('createProfileImages profiles require resolveHandle');
  const metrics = { tickets: 0, published: 0, cancelled: 0, verifyFailed: 0, accesses: 0 };
  const canVerify = () => Boolean(gateway && typeof gateway.verifyMessage === 'function');
  const requireDrawers = () => { if (!drawers) throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not configured', { reason: 'NO_DRAWERS' }); return drawers; };
  const requireFileKeys = () => { if (!fileKeys) throw fileKeysMod.noKeyring(); return fileKeys; };
  const requireVerifier = () => { if (!canVerify()) throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'the provider verifier is not configured', { reason: 'NO_VERIFIER' }); };
  const imageIdOf = (v) => { if (typeof v !== 'string' || !IMAGE_ID_RE.test(v)) throw inputInvalid('IMAGE_ID'); return v; };

  const libraryTx = createLibraryTx({ pool, authority, variant: 'profileImages', timeoutMs: 5000 });
  const { translateError: sqlError } = libraryTx;

  // ---------- POST /catalog/v1/profile-images ----------
  // Ticket: identidad del envío y clave envuelta persistidas ANTES del efecto (C7.8), en el cajón de writeDrawerFor y con el bot del arriendo.
  async function begin({ userId, webSessionHash, sessionId, era, epoch, plainSize, sizeBytes, sha256, keyId, key } = {}) {
    if (!Number.isSafeInteger(plainSize) || plainSize <= 0 || plainSize > IMAGE_PLAIN_MAX) throw inputInvalid('PLAIN_SIZE', { max: IMAGE_PLAIN_MAX });
    if (!Number.isSafeInteger(sizeBytes) || !SHA_RE.test(String(sha256))) throw inputInvalid('DOCUMENT');
    if (sizeBytes !== fileKeysMod.cipherSizeOf(plainSize)) throw inputInvalid('CIPHER_SIZE');
    if (!fileKeysMod.isKeyId(keyId)) throw inputInvalid('KEY_ID');
    const raw = fileKeysMod.decodeRawKey(key);
    if (!raw) throw inputInvalid('KEY_BYTES');
    requireVerifier();
    const { writeDrawerFor, leaseForTicket } = requireDrawers();
    const owner = requireUserId(userId);
    let wrapped;
    try { wrapped = requireFileKeys().wrapFileKey({ keyId, ownerId: owner, raw }); } finally { raw.fill(0); }
    const imageId = `pi-${randomUUID()}`;
    const caption = imageCaptionFor(imageId);
    const out = await libraryTx.mutate(owner, { era, epoch }, async ({ client, uid }) => {
      const lease = await leaseForTicket(client, { userId: uid, webSessionHash, sessionId });
      await client.query(`UPDATE catalog_profile_images SET status = 'FAILED', last_error = 'UPLOAD_EXPIRED' WHERE user_id = $1 AND status = 'STAGED' AND created_at <= now() - ($2::bigint * interval '1 millisecond')`, [uid, uploadTtlMs]);
      const busy = (await client.query(`SELECT (extract(epoch FROM (created_at + ($2::bigint * interval '1 millisecond') - now())) * 1000)::bigint::text AS left_ms FROM catalog_profile_images WHERE user_id = $1 AND status = 'STAGED'`, [uid, uploadTtlMs])).rows[0];
      if (busy) throw new CatalogQueryError('IMAGE_UPLOAD_IN_PROGRESS', 409, 'another profile image upload is in progress', { retryAfterMs: Math.max(1000, Number(busy.left_ms)) });
      await fileKeysMod.assertKeyIdsFree(client, [keyId]);
      const { chatId } = await writeDrawerFor(client);
      const randomId = randomBytes(8).readBigInt64BE(0).toString();
      try {
        await client.query(`INSERT INTO catalog_profile_images(user_id, image_id, status, random_id, bot_id, chat_id, size_bytes, sha256, plain_size, key_id, scheme, wrapped_key, kek_version)
          VALUES ($1,$2,'STAGED',$3,$4,$5,$6::bigint,$7,$8::bigint,$9::uuid,'${fileKeysMod.SCHEME}',$10,$11)`,
        [uid, imageId, randomId, String(lease.botId), String(chatId), sizeBytes, sha256, plainSize, keyId, wrapped.wrappedKey, wrapped.kekVersion]);
      } catch (error) {
        // Sin texto de PostgreSQL: su DETAIL llevaría la clave envuelta.
        if (error && error.code === '23505' && error.constraint === 'catalog_profile_images_key_id_key') throw new CatalogQueryError('KEY_ID_TAKEN', 409, 'the key id is already in use', {});
        if (error && error.code === '23505') throw new CatalogQueryError('IMAGE_UPLOAD_IN_PROGRESS', 409, 'another profile image upload is in progress', { retryAfterMs: 1000 });
        throw Object.assign(new Error('profile image insert failed'), { code: error && error.code });
      }
      return { imageId, attempt: 1, randomId, caption, chatId: String(chatId), botId: String(lease.botId), sessionId: lease.sessionId, ...storedDocumentFor({ operationId: imageId, partKey: 'image' }), size: sizeBytes, plainSize, expiresInMs: uploadTtlMs };
    });
    metrics.tickets++;
    return out;
  }

  const loadImage = async (uid, imageId) => (await pool.query(`SELECT status, chat_id, size_bytes::text AS size_bytes, message_id::text AS message_id, published_at
    FROM catalog_profile_images WHERE user_id = $1 AND image_id = $2`, [uid, imageId]).catch((e) => { throw sqlError(e); })).rows[0] || null;

  // ---------- POST /catalog/v1/profile-images/:imageId/publish ----------
  // Comprobación en el proveedor (solo metadatos, fuera de SQL) y publicación atómica: la foto anterior pasa a SUPERSEDED.
  async function publish({ userId, era, epoch, imageId, receipt } = {}) {
    const uid = requireUserId(userId);
    imageIdOf(imageId);
    const messageId = Number(receipt && receipt.messageId);
    if (!Number.isSafeInteger(messageId) || messageId <= 0) throw inputInvalid('RECEIPT');
    const image = await loadImage(uid, imageId);
    if (!image) throw notFound('profile image');
    if (image.status === 'PUBLISHED' && Number(image.message_id) === messageId) return { image: imageRef({ image_id: imageId, published_at: image.published_at }), replay: true };
    if (image.status !== 'STAGED') throw new CatalogQueryError('IMAGE_STATE_CONFLICT', 409, `profile image is ${image.status}`, { status: image.status });
    requireVerifier();
    const { recordStored } = requireDrawers();
    const fail = (code) => pool.query("UPDATE catalog_profile_images SET status = 'FAILED', last_error = $3 WHERE user_id = $1 AND image_id = $2 AND status = 'STAGED'", [uid, imageId, String(code).slice(0, 1000)]).catch(() => {});
    let evidence;
    try { evidence = await gateway.verifyMessage({ chatId: String(image.chat_id), messageId, imageId }); } catch (error) {
      if (error && error.transient === false) { metrics.verifyFailed++; await fail(error.code || 'IMAGE_VERIFY_FAILED'); throw new CatalogQueryError('IMAGE_VERIFY_FAILED', 409, 'the published message is not this profile image', { code: error.code || null }); }
      throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'the provider could not be reached to verify the profile image', { code: (error && error.code) || null, retry: true });
    }
    if (!evidence || evidence.size !== Number(image.size_bytes)) { metrics.verifyFailed++; await fail('IMAGE_SIZE_MISMATCH'); throw new CatalogQueryError('IMAGE_VERIFY_FAILED', 409, 'the published message has a different size', { code: 'IMAGE_SIZE_MISMATCH' }); }
    const out = await libraryTx.mutate(uid, { era, epoch }, async ({ client }) => {
      const st = (await client.query('SELECT status FROM catalog_profile_images WHERE user_id = $1 AND image_id = $2 FOR UPDATE', [uid, imageId])).rows[0];
      if (!st || st.status !== 'STAGED') throw new CatalogQueryError('IMAGE_STATE_CONFLICT', 409, `profile image is ${st ? st.status : 'missing'}`, {});
      const previous = (await client.query("UPDATE catalog_profile_images SET status = 'SUPERSEDED', superseded_at = now() WHERE user_id = $1 AND status = 'PUBLISHED' RETURNING image_id", [uid])).rows[0];
      const row = (await client.query("UPDATE catalog_profile_images SET status = 'PUBLISHED', message_id = $3::bigint, document_id = $4, published_at = now() WHERE user_id = $1 AND image_id = $2 RETURNING image_id, published_at",
        [uid, imageId, messageId, evidence.documentId ?? null])).rows[0];
      await recordStored(client, [{ chatId: String(image.chat_id), objects: 1, bytes: Number(image.size_bytes) }]);
      return { image: imageRef(row), superseded: previous ? previous.image_id : null, replay: false };
    });
    metrics.published++;
    return out;
  }

  // ---------- POST /catalog/v1/profile-images/:imageId/cancel ----------
  // El navegador informa de que NO hubo efecto (fallo antes de enviar o rechazo explícito): libera la subida en curso. Idempotente.
  async function cancel({ userId, era, epoch, imageId, code = null } = {}) {
    imageIdOf(imageId);
    const n = await libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => (await client.query("UPDATE catalog_profile_images SET status = 'FAILED', last_error = $3 WHERE user_id = $1 AND image_id = $2 AND status = 'STAGED' RETURNING image_id",
      [uid, imageId, `CANCELLED:${String(code || 'CLIENT').replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 80)}`])).rows.length);
    if (n) metrics.cancelled++;
    return { cancelled: n === 1 };
  }

  // DTO de acceso con la forma del MAIN (una parte); la clave se desenvuelve aquí, después del COMMIT de la lectura.
  function accessDto(ownerId, cacheScope, row) {
    const rawKey = requireFileKeys().unwrapFileKey({ keyId: row.key_id, ownerId, wrappedKey: row.wrapped_key, kekVersion: row.kek_version });
    try {
      const plainSize = Number(row.plain_size);
      const { imageId, revision } = imageRef(row);
      metrics.accesses++;
      return { imageId, revision, mime: MIME, plainSize, cacheKey: `${cacheScope}:${row.key_id}`, ttlMs: accessTtlMs,
        encryption: { scheme: row.scheme, keyId: row.key_id, key: rawKey.toString('base64url'),
          parts: [{ partIndex: 0, plainSize, cipherSize: Number(row.size_bytes), cipherSha256: row.sha256, documentId: row.document_id ?? null, chatId: String(row.chat_id), messageId: Number(row.message_id), bytesVerified: false }] } };
    } finally { rawKey.fill(0); }
  }

  // ---------- la foto del dueño (también con una retirada: solo la ve él) ----------
  async function access({ userId } = {}) {
    requireFileKeys();
    const { uid, row } = await libraryTx.read(userId, async ({ client, uid: owner }) => ({ uid: owner, row: (await client.query(PUBLISHED_SQL, [owner, false])).rows[0] || null }));
    if (!row) throw notFound('profile image');
    return accessDto(uid, uid, row);
  }

  // ---------- GET /catalog/v1/public/profiles/:handle/image/access ----------
  // Por el @: 404 idéntico si el @ no resuelve, el perfil tiene una retirada PROFILE, no hay foto o la biblioteca del dueño no está disponible.
  async function publicAccess({ handle } = {}) {
    if (!profiles) throw notFound('profile image');
    requireFileKeys();
    if (typeof handle !== 'string' || !handle || handle.length > 64) throw notFound('profile image');
    const resolved = await profiles.resolveHandle(pool, handle).catch((e) => { throw sqlError(e); });
    if (!resolved) throw notFound('profile image');
    let row;
    try {
      row = await libraryTx.read(resolved.ownerId, async ({ client, uid }) => (await client.query(PUBLISHED_SQL, [uid, true])).rows[0] || null);
    } catch (error) {
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) throw notFound('profile image');
      throw error;
    }
    if (!row) throw notFound('profile image');
    return accessDto(resolved.ownerId, resolved.profileId, row);
  }

  return Object.freeze({ begin, publish, cancel, access, publicAccess, metrics, limits: Object.freeze({ IMAGE_PLAIN_MAX, IMAGE_UPLOAD_TTL_MS: uploadTtlMs }) });
}

module.exports = { IMAGE_PLAIN_MAX, createProfileImages, loadPublishedImage };
