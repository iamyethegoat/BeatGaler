'use strict';
// Ola 2 · claves de archivo BGE1 (ADR-0005). El Cloud solo guarda la clave de cada archivo envuelta con su KEK (el anillo de claves del
// servidor, el mismo que envuelve los demás secretos) y ligada a key_id y dueño por la AAD. Nunca guarda ni registra una clave en claro y nunca
// ve bytes de archivos.
//  - createFileKeys({ keyring }): envolver y desenvolver (solo CPU). Se desenvuelve solo después del COMMIT, nunca dentro de una transacción
//    ni en el worker. Un fallo al desenvolver es FILE_KEY_UNAVAILABLE, sin detalle.
//  - stageOperationKeys / installKeysAtCommit / loadFileKey: solo SQL (el worker los usa sin anillo). La clave preparada queda en SQL con la
//    operación, antes de cualquier envío (C7.8), y se copia tal cual a catalog_file_keys en el commit: la AAD no lleva operación ni archivo.
//  - Purgar no destruye claves (D10): destruirlas equivale a borrar y va con la limpieza real.
//  - Ola 5 · retenciones (catalog_key_holds): una copia guardada conserva la key_id y la clave del autor (la AAD de cada trozo BGE1 lleva la
//    key_id), envuelta de nuevo para el receptor con su propio enlace (holdAad). loadFileKey cae a la retención cuando el archivo no tiene
//    fila propia, y unwrapKeyRow elige el enlace: el del dueño o el de la retención, que solo se desenvuelve para su receptor. Destruir la
//    clave del autor no toca las retenciones; liberar una retención borra su envoltura.
// Ningún error de estas sentencias lleva texto de PostgreSQL: su DETAIL podría contener la clave envuelta.
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope');
const { CatalogQueryError } = require('./cursor');

const SCHEME = 'BGE1';
const KEY_BYTES = 32;
const PLAIN_CHUNK_BYTES = 65_520; // trozo BGE1: 65.536 bytes cifrados = 65.520 en claro + etiqueta de 16
const TAG_BYTES = 16;
const KEY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_B64U_RE = /^[A-Za-z0-9_-]{43}$/;

// Réplica exacta de catalog_bge1_cipher_size (0052) y de cipherSizeOf (catalogFileCipher.ts).
const cipherSizeOf = (plain) => plain + TAG_BYTES * Math.ceil(plain / PLAIN_CHUNK_BYTES);
const keyAad = (keyId, ownerId) => `bg-file-key:v1|${keyId}|${ownerId}|${SCHEME}`;
const holdAad = (keyId, holderId, reason) => `bg-file-key-hold:v1|${keyId}|${holderId}|${reason}|${SCHEME}`;
const HOLD_REASONS = new Set(['SAVED', 'PURCHASED']);
const isKeyId = (v) => typeof v === 'string' && KEY_ID_RE.test(v);
// 32 bytes en base64url canónico (sin relleno); null si no lo es.
function decodeRawKey(v) {
  if (typeof v !== 'string' || !KEY_B64U_RE.test(v)) return null;
  const raw = Buffer.from(v, 'base64url');
  return raw.length === KEY_BYTES && raw.toString('base64url') === v ? raw : null;
}

const keyUnavailable = () => new CatalogQueryError('FILE_KEY_UNAVAILABLE', 500, 'the file key could not be unwrapped', {});
const keyMissing = (detail = {}) => new CatalogQueryError('FILE_KEY_MISSING', 500, 'the file has no usable key', detail);
const keyIdTaken = () => new CatalogQueryError('KEY_ID_TAKEN', 409, 'the key id is already in use', {});
const noKeyring = () => new CatalogQueryError('FILE_KEY_UNAVAILABLE', 503, 'file keys are not configured', { reason: 'NO_KEYRING' });

function createFileKeys({ keyring = null } = {}) {
  if (!keyring || !Buffer.isBuffer(keyring.encryptKey) || typeof keyring.resolveKey !== 'function' || !Number.isInteger(keyring.activeKeyVersion)) {
    throw new Error('createFileKeys requires the server keyring { activeKeyVersion, encryptKey, resolveKey }');
  }
  function wrap(raw, aad) {
    const s = encryptSecretForStorage(raw.toString('base64url'), { key: keyring.encryptKey, keyVersion: keyring.activeKeyVersion, aad });
    return { wrappedKey: `${s.nonce.toString('base64url')}.${s.ciphertext.toString('base64url')}`, kekVersion: s.keyVersion };
  }
  function unwrap(wrappedKey, kekVersion, aad) {
    let raw = null;
    try {
      const [nonce, ciphertext, extra] = String(wrappedKey).split('.');
      if (extra !== undefined || !nonce || !ciphertext) throw new Error('malformed');
      raw = decodeRawKey(decryptSecretFromStorage({ nonce: Buffer.from(nonce, 'base64url'), ciphertext: Buffer.from(ciphertext, 'base64url'), keyVersion: Number(kekVersion) },
        { resolveKey: keyring.resolveKey, aad }));
    } catch { raw = null; }
    if (!raw) throw keyUnavailable();
    return raw;
  }
  function wrapFileKey({ keyId, ownerId, raw } = {}) {
    if (!isKeyId(keyId) || typeof ownerId !== 'string' || !ownerId || !Buffer.isBuffer(raw) || raw.length !== KEY_BYTES) throw new TypeError('wrapFileKey requires keyId, ownerId and a 32-byte key');
    return wrap(raw, keyAad(keyId, ownerId));
  }
  function unwrapFileKey({ keyId, ownerId, wrappedKey, kekVersion } = {}) {
    return unwrap(wrappedKey, kekVersion, keyAad(keyId, ownerId));
  }
  // Clave de un archivo de la biblioteca de userId tal como la devuelve loadFileKey: la propia (enlace del dueño) o una retención, que solo
  // desenvuelve su receptor.
  function unwrapKeyRow(key, { userId } = {}) {
    if (!key || typeof userId !== 'string' || !userId) throw keyUnavailable();
    if (!key.holder) return unwrap(key.wrappedKey, key.kekVersion, keyAad(key.keyId, userId));
    if (key.holder.userId !== userId) throw keyUnavailable();
    return unwrap(key.wrappedKey, key.kekVersion, holdAad(key.keyId, userId, key.holder.reason));
  }
  // La misma clave envuelta de nuevo para holderUserId (solo CPU). La clave en claro se pone a cero antes de volver.
  function rewrapForHolder({ key, ownerId, holderUserId, reason } = {}) {
    if (typeof holderUserId !== 'string' || !holderUserId || holderUserId === ownerId || !HOLD_REASONS.has(reason)) throw new TypeError('rewrapForHolder requires another holder and a hold reason');
    const raw = unwrapKeyRow(key, { userId: ownerId });
    try { return wrap(raw, holdAad(key.keyId, holderUserId, reason)); } finally { raw.fill(0); }
  }
  return Object.freeze({ wrapFileKey, unwrapFileKey, unwrapKeyRow, rewrapForHolder });
}

// Sentencia que toca claves envueltas: el error conserva solo el SQLSTATE y la restricción.
async function keyQuery(client, sql, params) {
  try { return await client.query(sql, params); } catch (error) {
    throw Object.assign(new Error('file key statement failed'), { code: error && error.code, constraint: error && error.constraint });
  }
}

// Un key_id no se reutiliza nunca: ni en otra operación, ni en una clave instalada, ni en un MAIN.
async function assertKeyIdsFree(client, keyIds) {
  const r = await keyQuery(client, `SELECT 1 FROM catalog_operation_keys WHERE key_id = ANY($1::uuid[])
    UNION ALL SELECT 1 FROM catalog_file_keys WHERE key_id = ANY($1::uuid[])
    UNION ALL SELECT 1 FROM catalog_prefix_packs WHERE key_id = ANY($1::uuid[])
    UNION ALL SELECT 1 FROM catalog_profile_images WHERE key_id = ANY($1::uuid[]) LIMIT 1`, [keyIds]);
  if (r.rows.length) throw keyIdTaken();
}
// El índice único resuelve la carrera entre dos peticiones con el mismo key_id.
const takenOr = (error) => (error && error.code === '23505' ? keyIdTaken() : error);

// En la transacción que crea la operación (C7.8 extendido: la clave preparada queda en SQL antes de cualquier ticket).
async function stageOperationKeys(client, { userId, operationId, keys } = {}) {
  await assertKeyIdsFree(client, keys.map((k) => k.keyId));
  try {
    await keyQuery(client, `INSERT INTO catalog_operation_keys(user_id, operation_id, slot_key, key_id, scheme, wrapped_key, kek_version, plain_sha256)
      SELECT $1, $2, k.slot_key, k.key_id, '${SCHEME}', k.wrapped_key, k.kek_version, k.plain_sha256
      FROM jsonb_to_recordset($3::jsonb) AS k(slot_key text, key_id uuid, wrapped_key text, kek_version integer, plain_sha256 text)`,
    [userId, operationId, JSON.stringify(keys.map((k) => ({ slot_key: k.slotKey, key_id: k.keyId, wrapped_key: k.wrappedKey, kek_version: k.kekVersion, plain_sha256: k.plainSha256 })))]);
  } catch (error) { throw takenOr(error); }
}

// En la transacción del commit: cada slot instalado recibe la clave que se preparó con su operación. Un slot sin clave no se instala.
async function installKeysAtCommit(client, { userId, operationId, generationId, files } = {}) {
  const r = await keyQuery(client, `INSERT INTO catalog_file_keys(key_id, user_id, generation_id, file_id, beat_id, scheme, wrapped_key, kek_version, plain_sha256)
    SELECT k.key_id, k.user_id, $3, f.file_id, f.beat_id, k.scheme, k.wrapped_key, k.kek_version, k.plain_sha256
    FROM catalog_operation_keys k JOIN jsonb_to_recordset($4::jsonb) AS f(slot_key text, file_id text, beat_id text) ON f.slot_key = k.slot_key
    WHERE k.user_id = $1 AND k.operation_id = $2 RETURNING key_id`,
  [userId, operationId, generationId, JSON.stringify(files.map((f) => ({ slot_key: f.slotKey, file_id: f.fileId, beat_id: f.beatId })))]);
  if (r.rows.length !== files.length) throw keyMissing({ reason: 'NOT_STAGED' });
}

// La clave del archivo: la propia o, si no tiene, la de su retención (copia guardada) con scheme y plain_sha256 de la clave del autor.
// `holder` es null en la propia; en una retención, `state` es el de la retención (la clave del autor puede estar DESTROYED).
async function loadFileKey(queryable, { userId, generationId, fileId, ownOnly = false } = {}) {
  const params = [userId, generationId, fileId];
  const own = (await keyQuery(queryable, `SELECT key_id::text AS key_id, scheme, wrapped_key, kek_version, plain_sha256, state
    FROM catalog_file_keys WHERE user_id = $1 AND generation_id = $2 AND file_id = $3`, params)).rows[0];
  if (!own && ownOnly) return null;
  const k = own || (await keyQuery(queryable, `SELECT h.key_id::text AS key_id, k.scheme, h.wrapped_key, h.kek_version, k.plain_sha256, h.state, h.reason
    FROM catalog_key_holds h JOIN catalog_file_keys k ON k.key_id = h.key_id
    WHERE h.holder_user_id = $1 AND h.holder_generation_id = $2 AND h.holder_file_id = $3`, params)).rows[0];
  return k ? { keyId: k.key_id, scheme: k.scheme, wrappedKey: k.wrapped_key, kekVersion: k.kek_version, plainSha256: k.plain_sha256, state: k.state,
    holder: own ? null : { userId, reason: k.reason } } : null;
}

// En la transacción que instala la copia: una retención ACTIVE por archivo del receptor, con la clave ya envuelta para él (rewrapForHolder).
async function insertHolds(client, { holderUserId, generationId, reason, holds } = {}) {
  await keyQuery(client, `INSERT INTO catalog_key_holds(key_id, holder_user_id, holder_generation_id, holder_file_id, reason, wrapped_key, kek_version)
    SELECT h.key_id, $1, $2, h.file_id, $3, h.wrapped_key, h.kek_version
    FROM jsonb_to_recordset($4::jsonb) AS h(key_id uuid, file_id text, wrapped_key text, kek_version integer)`,
  [holderUserId, generationId, reason, JSON.stringify(holds.map((h) => ({ key_id: h.keyId, file_id: h.fileId, wrapped_key: h.wrappedKey, kek_version: h.kekVersion })))]);
}

// Al purgar la copia: sus retenciones pasan a RELEASED y pierden la envoltura (la clave del autor ya no queda fijada por ellas). → filas liberadas
async function releaseHolds(client, { holderUserId, generationId, fileIds } = {}) {
  return (await keyQuery(client, `UPDATE catalog_key_holds SET state = 'RELEASED', released_at = now(), wrapped_key = NULL, kek_version = NULL
    WHERE holder_user_id = $1 AND holder_generation_id = $2 AND holder_file_id = ANY($3::text[]) AND state = 'ACTIVE'`, [holderUserId, generationId, fileIds])).rowCount;
}

module.exports = {
  SCHEME, KEY_BYTES, PLAIN_CHUNK_BYTES, cipherSizeOf, keyAad, isKeyId, decodeRawKey, keyMissing, noKeyring,
  createFileKeys, assertKeyIdsFree, stageOperationKeys, installKeysAtCommit, loadFileKey, insertHolds, releaseHolds,
};
