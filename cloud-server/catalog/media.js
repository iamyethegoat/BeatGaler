'use strict';
// Acceso a medios por referencia SQL. SOLO metadatos y autorización:
//  - `issueAccess(fileId)` (dueño): autoriza por tenant + generación activa + beat ACTIVE (TRASH/PURGING/tombstone → 403 ACCESS_DENIED) + archivo
//    vigente en su slot con versión VERIFIED + ubicaciones KNOWN con objeto PRESENT. Devuelve la clave BGE1 del archivo y, por parte, tamaños
//    en claro y cifrado, hash cifrado y la referencia directa (cajón, mensaje y documento) para que el NAVEGADOR lea y descifre los bytes de
//    Telegram por Direct B, con la clave de caché `(epoch, beat, fileId, revision)`. Sin clave no hay acceso: nunca una lectura en claro.
//    La clave se desenvuelve después del COMMIT de la lectura.
//  - `confirmBytes`: el navegador atestigua el hash de los bytes (cifrados) que recibió.
//  - `loadAccessRow` / `toAccessDto` / `validateSlot`: la fila y la forma de la respuesta, compartidas con el acceso de visitantes (puertas).
//  El Cloud no transmite bytes: no hay concesiones por token, URLs de medios ni gateway de lectura. Multipart: todas las partes en orden.
// Solo SQL + desenvolver la clave.

const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { requireMatch } = require('./inputs');
const { createLibraryTx } = require('./library-tx');
const { loadFileKey, cipherSizeOf, keyMissing, noKeyring } = require('./file-keys');

const ACCESS_TTL_MS = 15 * 60_000; // validez orientativa de la respuesta en la caché del cliente (las referencias cambian con la versión)
const FILE_ID_RE = /^[A-Za-z0-9._:@+-]{1,256}$/;

function validateSlot(slotKey) {
  if (slotKey === 'MASTER' || slotKey === 'ARTWORK') return true;
  if (slotKey === 'PROJECT' || /^FILES:[0-9]{1,6}$/.test(String(slotKey))) return true;
  throw new TypeError('unknown slot');
}

// Por fileId, el beat es el del archivo; por (beatId, slotKey), el beat pedido (un archivo puede estar vigente en varios beats).
const BY_FILE = { beat: 'fv.beat_id', where: 'fv.file_id = $3' };
const BY_SLOT = { beat: 'cf.beat_id', where: 'cf.beat_id = $3 AND cf.slot_key = $4' };
const FILE_SQL = ({ beat, where }) => `SELECT fv.file_id, fv.size_bytes, b.beat_id, fv.role,
  fv.revision::text AS revision, fv.filename, fv.mime, fv.status,
  b.state AS beat_state, cf.slot_key,
  EXISTS (SELECT 1 FROM catalog_tombstones t
    WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id) AS tombstone
  FROM catalog_file_versions fv
  LEFT JOIN catalog_current_files cf ON cf.user_id = fv.user_id AND cf.generation_id = fv.generation_id
    AND cf.file_id = fv.file_id
  JOIN catalog_beats b ON b.user_id = fv.user_id AND b.generation_id = fv.generation_id AND b.beat_id = ${beat}
  WHERE fv.user_id = $1 AND fv.generation_id = $2 AND ${where} LIMIT 1`;
const PARTS_SQL = `SELECT p.part_index, p.size_bytes::text AS size_bytes, p.plain_size::text AS plain_size,
  coalesce(p.verified_sha256, p.declared_sha256) AS sha256, l.object_id, l.verification_level,
  o.status AS object_status, o.chat_id, o.message_id::text AS message_id, o.document_id
  FROM catalog_file_parts p
  LEFT JOIN catalog_part_locations l ON l.user_id = p.user_id AND l.generation_id = p.generation_id
    AND l.file_id = p.file_id AND l.part_index = p.part_index AND l.location = 'PRIMARY'
    AND l.reference_class = 'KNOWN'
  LEFT JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id
  WHERE p.user_id = $1 AND p.generation_id = $2 AND p.file_id = $3 ORDER BY p.part_index`;

// Primer motivo por el que el archivo no se puede servir, o null. ACCESS_DENIED lleva su razón; FILE_KEY_MISSING es un fallo de integridad.
function problemOf(fv, parts, key, archived) {
  const denied = (reason, detail = {}) => ({ code: 'ACCESS_DENIED', reason, detail });
  if (fv.tombstone || fv.beat_state === 'PURGING' || fv.beat_state === 'PURGED') return denied('PURGE_PENDING', { state: fv.beat_state });
  if (fv.beat_state !== 'ACTIVE') return denied('BEAT_NOT_ACTIVE', { state: fv.beat_state });
  if (!fv.slot_key) return denied('FILE_NOT_CURRENT', { status: fv.status });
  if (fv.status !== 'VERIFIED' && !(archived && fv.status === 'RETIRED')) return denied('FILE_NOT_VERIFIED', { status: fv.status });
  if (!parts.length) return denied('NO_PARTS');
  for (const p of parts) {
    if (!p.object_id) return denied('PART_OPAQUE', { part_index: p.part_index }); // referencia OPAQUE: no hay ubicación conocida que servir
    if (p.object_status !== 'PRESENT') return denied('OBJECT_NOT_PRESENT', { part_index: p.part_index, status: p.object_status });
    if (!p.size_bytes) return denied('PART_SIZE_UNKNOWN', { part_index: p.part_index });
  }
  if (!key) return { code: 'FILE_KEY_MISSING', reason: 'NO_KEY' };
  if (key.state !== 'ACTIVE') return { code: 'FILE_KEY_MISSING', reason: 'KEY_DESTROYED' };
  if (parts.some((p) => !p.plain_size)) return { code: 'FILE_KEY_MISSING', reason: 'NO_PLAIN_SIZE' };
  // Un archivo cifrado solo se sirve con el documento que fijó la verificación en cada parte: el lector lo compara (0055 lo exige en SQL).
  const unpinned = parts.find((p) => !p.document_id);
  if (unpinned) return denied('PART_DOCUMENT_UNKNOWN', { part_index: unpinned.part_index });
  if (
    parts.some(
      (p, i) =>
        p.part_index !== i ||
        !Number.isSafeInteger(Number(p.size_bytes)) ||
        !Number.isSafeInteger(Number(p.plain_size)) ||
        Number(p.size_bytes) <= 0 ||
        Number(p.plain_size) < 0,
    )
  )
    return denied('PART_INVALID');
  if (
    archived &&
    parts.some((p) => cipherSizeOf(Number(p.plain_size)) !== Number(p.size_bytes) || !/^-?[1-9][0-9]{0,19}$/.test(p.document_id))
  )
    return denied('PART_INVALID');
  if ((archived || fv.size_bytes !== undefined) && parts.reduce((sum, p) => sum + Number(p.size_bytes), 0) !== Number(fv.size_bytes))
    return denied('PART_SIZE_MISMATCH');
  return null;
}

// Fila de acceso de un archivo del dueño en su generación activa, por fileId o por (beatId, slotKey); null si no existe. Lleva `problem`
// (null si se puede servir). Se llama dentro de la lectura del dueño; la clave sigue envuelta.
async function loadAccessRow(client, { ownerId, fileId = null, beatId = null, slotKey = null } = {}) {
  const lib = (await client.query('SELECT active_generation_id FROM catalog_libraries WHERE user_id = $1', [ownerId])).rows[0];
  if (!lib || !lib.active_generation_id) return null;
  const gen = lib.active_generation_id;
  const fv =
    fileId !== null
      ? (await client.query(FILE_SQL(BY_FILE), [ownerId, gen, fileId])).rows[0]
      : (await client.query(FILE_SQL(BY_SLOT), [ownerId, gen, beatId, slotKey])).rows[0];
  if (!fv) return null;
  return loadParts(client, ownerId, gen, fv, false);
}

// Internal reader only. A historical slot must come from its own immutable map.
async function loadHistoricalSlot(client, ownerId, gen, beatId, historyId, slotKey) {
  const fv = (
    await client.query(
      `SELECT f.file_id,f.beat_id,f.role,f.revision::text,f.filename,f.mime,f.status,
          f.size_bytes,h.slot_key,b.state AS beat_state
        FROM catalog_history_files h JOIN catalog_file_versions f USING(user_id,generation_id,beat_id,file_id)
        JOIN catalog_beats b USING(user_id,generation_id,beat_id)
        WHERE h.user_id=$1 AND h.generation_id=$2 AND h.beat_id=$3 AND h.history_id=$4 AND h.slot_key=$5
          AND b.state='ACTIVE' AND NOT EXISTS (SELECT FROM catalog_tombstones t
            WHERE t.user_id=$1 AND t.generation_id=$2 AND t.beat_id=$3)`,
      [ownerId, gen, beatId, historyId, slotKey],
    )
  ).rows[0];
  return fv ? loadParts(client, ownerId, gen, fv, true) : null;
}

async function loadParts(client, ownerId, gen, fv, archived) {
  const parts = (await client.query(PARTS_SQL, [ownerId, gen, fv.file_id])).rows;
  const key = await loadFileKey(client, { userId: ownerId, generationId: gen, fileId: fv.file_id, ownOnly: archived });
  if (fv.slot_key) validateSlot(fv.slot_key);
  return {
    ownerId,
    generationId: gen,
    fileId: fv.file_id,
    beatId: fv.beat_id,
    role: fv.role,
    slotKey: fv.slot_key,
    revision: fv.revision,
    filename: fv.filename,
    mime: fv.mime,
    parts,
    key,
    problem: problemOf(fv, parts, key, archived),
  };
}

// Respuesta de acceso con la clave ya desenvuelta. Un visitante la recibe sin `epoch` ni `revisionLibrary`.
function toAccessDto(row, { rawKey, cacheKey, epoch, revisionLibrary, ttlMs = ACCESS_TTL_MS } = {}) {
  const parts = row.parts.map((p) => ({
    partIndex: p.part_index,
    plainSize: Number(p.plain_size),
    cipherSize: Number(p.size_bytes),
    cipherSha256: p.sha256 ?? null,
    documentId: String(p.document_id),
    chatId: String(p.chat_id),
    messageId: Number(p.message_id),
    bytesVerified: p.verification_level === 'BYTES',
  }));
  return {
    fileId: row.fileId,
    beatId: row.beatId,
    role: row.role,
    slotKey: row.slotKey,
    revision: row.revision,
    filename: row.filename,
    mime: row.mime,
    plainSize: parts.reduce((n, p) => n + p.plainSize, 0),
    plainSha256: row.key.plainSha256 ?? null,
    cacheKey,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(revisionLibrary !== undefined ? { revisionLibrary } : {}),
    ttlMs,
    encryption: { scheme: row.key.scheme, keyId: row.key.keyId, key: rawKey.toString('base64url'), parts },
  };
}

function createCatalogMedia({ pool = null, authority = null, fileKeys = null, accessTtlMs = ACCESS_TTL_MS } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createCatalogMedia requires a pool');
  if (!authority || typeof authority.availability !== 'function') throw new Error('createCatalogMedia requires the catalog authority');
  const metrics = { accesses: 0, denied: 0 };

  const libraryTx = createLibraryTx({ pool, authority, variant: 'media' });
  const { translateError: sqlError } = libraryTx;
  const denied = (reason, extra = {}) => {
    metrics.denied++;
    return new CatalogQueryError('ACCESS_DENIED', 403, `media access denied (${reason})`, { ...extra, reason });
  };

  // ---------- POST /files/:fileId/access ----------
  async function issueAccess({ userId, fileId, epoch = null } = {}) {
    requireMatch(fileId, FILE_ID_RE, 'FILE_ID');
    if (!fileKeys) throw noKeyring();
    const { row, lib, uid } = await libraryTx.read(userId, async ({ client, ctx, uid: owner }) => {
      if (epoch !== null && String(epoch) !== ctx.authority_epoch)
        throw new CatalogQueryError('CATALOG_EPOCH_STALE', 409, 'client epoch differs from the library epoch', {
          current_epoch: ctx.authority_epoch,
        });
      const found = await loadAccessRow(client, { ownerId: owner, fileId });
      if (!found) throw notFound('file');
      if (found.problem)
        throw found.problem.code === 'ACCESS_DENIED'
          ? denied(found.problem.reason, found.problem.detail)
          : keyMissing({ reason: found.problem.reason });
      return { row: found, lib: ctx, uid: owner };
    });
    const rawKey = fileKeys.unwrapKeyRow(row.key, { userId: uid }); // En una copia guardada, la retención del receptor
    try {
      metrics.accesses++;
      return toAccessDto(row, {
        rawKey,
        cacheKey: `${uid}:${lib.authority_epoch}:${row.beatId}:${fileId}:${row.revision}`,
        epoch: lib.authority_epoch,
        revisionLibrary: lib.revision,
        ttlMs: accessTtlMs,
      });
    } finally {
      rawKey.fill(0);
    }
  }

  // ---------- POST /files/:fileId/parts/:partIndex/bytes (Direct B) ----------
  // El navegador descargó la parte de Telegram y calculó su SHA-256 con los bytes REALES recibidos (cifrados). Si coincide con el hash declarado,
  // la ubicación sube a nivel BYTES (atestiguado por el lector; el servidor no leyó los bytes). Una discrepancia no cambia
  // ningún estado: se devuelve 409 BYTES_MISMATCH para que el cliente avise y no reproduzca/exporte como íntegro.
  async function confirmBytes({ userId, fileId, partIndex, sha256, size } = {}) {
    requireMatch(fileId, FILE_ID_RE, 'FILE_ID');
    if (!Number.isSafeInteger(partIndex) || partIndex < 0) throw inputInvalid('PART_INDEX');
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw inputInvalid('SHA256');
    if (!Number.isSafeInteger(size) || size <= 0) throw inputInvalid('SIZE');
    const row = await libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const found =
        (
          await client.query(
            `SELECT p.size_bytes::text AS size_bytes, coalesce(p.verified_sha256, p.declared_sha256) AS expected,
              l.verification_level, fv.status, b.state AS beat_state
              FROM catalog_file_parts p
              JOIN catalog_file_versions fv ON fv.user_id = p.user_id AND fv.generation_id = p.generation_id
                AND fv.file_id = p.file_id
              JOIN catalog_beats b ON b.user_id = fv.user_id AND b.generation_id = fv.generation_id AND b.beat_id = fv.beat_id
              JOIN catalog_part_locations l ON l.user_id = p.user_id AND l.generation_id = p.generation_id
                AND l.file_id = p.file_id AND l.part_index = p.part_index AND l.location = 'PRIMARY'
                AND l.reference_class = 'KNOWN'
              WHERE p.user_id = $1 AND p.generation_id = $2 AND p.file_id = $3 AND p.part_index = $4`,
            [uid, lib.active_generation_id, fileId, partIndex],
          )
        ).rows[0] || null;
      return found ? { ...found, uid, gen: lib.active_generation_id } : null;
    });
    if (!row) throw notFound('file part');
    if (row.status !== 'VERIFIED') throw denied('FILE_NOT_VERIFIED', { status: row.status });
    if (String(size) !== row.size_bytes || (row.expected && row.expected !== sha256)) {
      metrics.bytesMismatch = (metrics.bytesMismatch || 0) + 1;
      throw new CatalogQueryError('BYTES_MISMATCH', 409, 'the downloaded bytes do not match the declared size or hash', {
        partIndex,
        expected_size: row.size_bytes,
        hash_known: Boolean(row.expected),
      });
    }
    // sin hash declarado no hay contra qué atestiguar
    if (!row.expected) return { partIndex, level: row.verification_level || 'PROVIDER', bytesVerified: false, reason: 'NO_DECLARED_HASH' };
    if (row.verification_level === 'BYTES') return { partIndex, level: 'BYTES', bytesVerified: true, replay: true };
    try {
      await pool.query(
        `UPDATE catalog_part_locations
          SET verification_level = 'BYTES', checksum_sha256 = $5, verified_at = now()
          WHERE user_id = $1 AND file_id = $2 AND part_index = $3 AND location = 'PRIMARY' AND generation_id = $4
            AND verification_level IS DISTINCT FROM 'BYTES'`,
        [row.uid, fileId, partIndex, row.gen, sha256],
      );
    } catch (error) {
      throw sqlError(error);
    }
    metrics.bytesConfirmed = (metrics.bytesConfirmed || 0) + 1;
    return { partIndex, level: 'BYTES', bytesVerified: true };
  }
  return Object.freeze({ issueAccess, confirmBytes, metrics, limits: Object.freeze({ ACCESS_TTL_MS: accessTtlMs }) });
}

function buildCatalogMedia(options = null) {
  return options && options.pool && options.authority ? createCatalogMedia(options) : null;
}

module.exports = { ACCESS_TTL_MS, validateSlot, loadAccessRow, loadHistoricalSlot, toAccessDto, createCatalogMedia, buildCatalogMedia };
