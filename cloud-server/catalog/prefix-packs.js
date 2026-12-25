'use strict';
// MAIN de prefijos de audio: coordinación SOLO de metadatos. El Cloud nunca lee ni envía bytes de MP3 ni de paquetes.
//  - Un único MAIN vigente por biblioteca (catalog_prefix_packs PUBLISHED). Lo construye, lo cifra (BGE1, una clave nueva por construcción) y lo
//    sube el NAVEGADOR por Direct B a un cajón; aquí solo se persiste la identidad del envío y su clave envuelta antes del efecto (STAGED), se
//    comprueba el mensaje en el proveedor (RPC de metadatos: tamaño, remitente y marcador `catalog:v1 pack=…`) y se publica con compare-and-swap
//    sobre la versión que vio el constructor.
//  - PostgreSQL es la autoridad: una entrada solo se sirve si su (file_id, sha256 en claro) sigue siendo el MASTER MP3 vigente de un beat ACTIVE.
//    Los archivos vigentes que el MAIN no cubre (beats nuevos, MP3 reemplazados) son los «pendientes»: ese recuento derivado ES el contador de
//    cambios (vuelve a cero al publicar un MAIN que los cubre; una subida fallida nunca cuenta; una reconstrucción fallida no pierde nada).
//    Tamaños, hashes y desplazamientos de entradas y pendientes están en claro; el documento MAIN se describe cifrado (tamaño y sha256).
//  - Concurrencia: una sola construcción en curso por biblioteca (índice único sobre STAGED, caduca sola) y publicación condicionada a que el MAIN
//    vigente siga siendo el que el constructor tomó como base: una publicación antigua nunca pisa a otra más reciente.
//  - MAIN es una optimización para dispositivos con la caché vacía, nunca una dependencia de reproducción. En Telegram no se borra nada: un MAIN
//    sustituido o una publicación perdedora quedan como mensajes sin referencia. Un MAIN sin clave no se sirve ni cuenta como vigente.
const crypto = require('crypto');
const { requireUserId } = require('./contract');
const { CatalogQueryError } = require('./cursor');
const { requireMatch } = require('./inputs');
const { createLibraryTx } = require('./library-tx');
const { packCaptionFor } = require('./transport-gateway');
const fileKeysMod = require('./file-keys');

const PREFIX_BYTES = 2 * fileKeysMod.PLAIN_CHUNK_BYTES; // 131.040: dos trozos BGE1 enteros en claro (la primera lectura)
const MAIN_REBUILD_THRESHOLD = 5; // decisión del propietario: reconstruir con 5 o más cambios confirmados
const MAIN_BUILD_TTL_MS = 10 * 60_000; // una construcción STAGED más antigua se da por abandonada
const MAX_ENTRIES = 20_000;
const PACK_ID_RE = /^pk-[A-Za-z0-9_-]{8,60}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const FILE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const MP3_SQL = "(lower(coalesce(fv.mime, '')) IN ('audio/mpeg', 'audio/mp3') OR lower(coalesce(fv.filename, '')) LIKE '%.mp3')";

const inputInvalid = (reason) => new CatalogQueryError('INPUT_INVALID', 400, 'invalid MAIN pack request', { reason });

// Prefijos vigentes: MASTER MP3 VERIFIED de beats ACTIVE con clave ACTIVE, tamaño en claro en todas sus partes y ubicación PRIMARY conocida de la
// parte 0. `file_sha256` y `file_size` son los del contenido en claro. La clave de una copia guardada es su retención ACTIVE (con el
// plain_sha256 de la clave del autor), así que el MAIN del receptor incluye sus copias.
const CANDIDATES_SQL = `SELECT cf.file_id, k.plain_sha256 AS file_sha256, s.plain_size::text AS file_size,
  p.plain_size::text AS part0_size
  FROM catalog_current_files cf
  JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id
    AND fv.file_id = cf.file_id
  JOIN catalog_beats b ON b.user_id = cf.user_id AND b.generation_id = cf.generation_id
    AND b.beat_id = cf.beat_id
  JOIN LATERAL (SELECT o.plain_sha256 FROM catalog_file_keys o
    WHERE o.user_id = fv.user_id AND o.generation_id = fv.generation_id AND o.file_id = fv.file_id
      AND o.state = 'ACTIVE'
    UNION ALL SELECT a.plain_sha256 FROM catalog_key_holds h
    JOIN catalog_file_keys a ON a.key_id = h.key_id
    WHERE h.holder_user_id = fv.user_id AND h.holder_generation_id = fv.generation_id
      AND h.holder_file_id = fv.file_id AND h.state = 'ACTIVE'
    LIMIT 1) k ON k.plain_sha256 IS NOT NULL
  JOIN LATERAL (SELECT sum(x.plain_size) AS plain_size,
    count(*) FILTER (WHERE x.plain_size IS NULL) AS unknown
    FROM catalog_file_parts x
    WHERE x.user_id = fv.user_id AND x.generation_id = fv.generation_id
      AND x.file_id = fv.file_id) s ON s.unknown = 0
  JOIN catalog_file_parts p ON p.user_id = fv.user_id AND p.generation_id = fv.generation_id
    AND p.file_id = fv.file_id AND p.part_index = 0
  JOIN catalog_part_locations l ON l.user_id = p.user_id AND l.generation_id = p.generation_id
    AND l.file_id = p.file_id AND l.part_index = 0 AND l.location = 'PRIMARY'
    AND l.reference_class = 'KNOWN'
  JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id
    AND o.status = 'PRESENT'
  WHERE cf.user_id = $1 AND cf.generation_id = $2 AND cf.slot_key = 'MASTER' AND b.state = 'ACTIVE'
    AND fv.status = 'VERIFIED' AND ${MP3_SQL}
  ORDER BY cf.file_id`;
const MAIN_SQL = `SELECT pack_id, seq::text AS seq, chat_id, message_id::text AS message_id, document_id, size_bytes::text AS size_bytes, sha256,
    key_id::text AS key_id, scheme, wrapped_key, kek_version, plain_size::text AS plain_size
  FROM catalog_prefix_packs WHERE user_id = $1 AND generation_id = $2 AND status = 'PUBLISHED' AND key_id IS NOT NULL
    AND NOT EXISTS (
      SELECT FROM catalog_prefix_pack_entries e JOIN catalog_history_files h
        ON h.user_id=e.user_id AND h.generation_id=$2 AND h.file_id=e.file_id
      WHERE e.user_id=$1 AND e.pack_id=catalog_prefix_packs.pack_id AND NOT EXISTS (
        SELECT FROM catalog_current_files c JOIN catalog_beats b USING(user_id,generation_id,beat_id)
        WHERE c.user_id=$1 AND c.generation_id=$2 AND c.file_id=e.file_id AND c.slot_key='MASTER' AND b.state='ACTIVE'
      )
    )`;
const ENTRIES_SQL = `SELECT file_id, file_sha256, file_size::text AS file_size, prefix_sha256, byte_offset::text AS byte_offset, byte_length
  FROM catalog_prefix_pack_entries WHERE user_id = $1 AND pack_id = $2`;
const prefixLength = (c, prefixBytes) => Math.min(prefixBytes, Number(c.part0_size), Number(c.file_size));

// drawers: { writeDrawerFor, recordStored, leaseForTicket } (drawers.js). fileKeys: createFileKeys. Sin ellos no hay MAIN (503).
function createPrefixPacks({
  pool = null,
  authority = null,
  gateway = null,
  drawers = null,
  fileKeys = null,
  prefixBytes = PREFIX_BYTES,
  threshold = MAIN_REBUILD_THRESHOLD,
  buildTtlMs = MAIN_BUILD_TTL_MS,
  randomBytes = crypto.randomBytes,
  log = () => {},
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createPrefixPacks requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createPrefixPacks requires the catalog authority');
  if (drawers && ['writeDrawerFor', 'recordStored', 'leaseForTicket'].some((f) => typeof drawers[f] !== 'function'))
    throw new Error('createPrefixPacks drawers require writeDrawerFor, recordStored and leaseForTicket');
  const metrics = { tickets: 0, published: 0, conflicts: 0, busy: 0, cancelled: 0, verifyFailed: 0 };
  const canVerify = () => Boolean(gateway && typeof gateway.verifyMessage === 'function');
  const requireDrawers = () => {
    if (!drawers) throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not configured', { reason: 'NO_DRAWERS' });
    return drawers;
  };
  const requireFileKeys = () => {
    if (!fileKeys) throw fileKeysMod.noKeyring();
    return fileKeys;
  };

  const libraryTx = createLibraryTx({ pool, authority, variant: 'prefixPacks', timeoutMs: 5000 });
  const { translateError: sqlError } = libraryTx;
  const currentMain = async (client, uid, generationId) => (await client.query(MAIN_SQL, [uid, generationId])).rows[0] || null;

  // ---------- GET /catalog/v1/prefix-packs/manifest ----------
  // `entries`: prefijos vigentes que el MAIN cubre (dónde leerlos dentro del MAIN en claro). `pending`: archivos vigentes que el MAIN no cubre
  // (el contador de cambios); el navegador lee su prefijo con el acceso del archivo. `main`: el documento y su clave, desenvuelta tras la lectura.
  async function manifest({ userId } = {}) {
    const out = await libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const cands = (await client.query(CANDIDATES_SQL, [uid, lib.active_generation_id])).rows;
      const main = await currentMain(client, uid, lib.active_generation_id);
      const covered = new Map(main ? (await client.query(ENTRIES_SQL, [uid, main.pack_id])).rows.map((r) => [r.file_id, r]) : []);
      const building =
        (
          await client.query(
            `SELECT 1 FROM catalog_prefix_packs
              WHERE user_id = $1 AND status = 'STAGED' AND created_at > now() - ($2::bigint * interval '1 millisecond')`,
            [uid, buildTtlMs],
          )
        ).rows.length > 0;
      const entries = [];
      const pending = [];
      for (const c of cands) {
        const e = covered.get(c.file_id);
        if (e && e.file_sha256 === c.file_sha256)
          entries.push({
            fileId: c.file_id,
            fileSha256: c.file_sha256,
            fileSize: Number(c.file_size),
            prefixSha256: e.prefix_sha256,
            offset: Number(e.byte_offset),
            length: e.byte_length,
          });
        else
          pending.push({
            fileId: c.file_id,
            fileSha256: c.file_sha256,
            fileSize: Number(c.file_size),
            prefixLength: prefixLength(c, prefixBytes),
          });
      }
      return {
        uid,
        main,
        body: {
          generationId: lib.active_generation_id,
          prefixBytes,
          threshold,
          entries,
          pending,
          current: cands.length,
          pendingCount: pending.length,
          rebuild: pending.length >= threshold,
          building,
        },
      };
    });
    const { uid, main, body } = out;
    if (!main) return { ...body, main: null };
    const rawKey = requireFileKeys().unwrapFileKey({
      keyId: main.key_id,
      ownerId: uid,
      wrappedKey: main.wrapped_key,
      kekVersion: main.kek_version,
    });
    try {
      const plainSize = Number(main.plain_size);
      return {
        ...body,
        main: {
          packId: main.pack_id,
          version: main.seq,
          plainSize,
          encryption: {
            scheme: main.scheme,
            keyId: main.key_id,
            key: rawKey.toString('base64url'),
            parts: [
              {
                partIndex: 0,
                plainSize,
                cipherSize: Number(main.size_bytes),
                cipherSha256: main.sha256,
                documentId: main.document_id ?? null,
                chatId: String(main.chat_id),
                messageId: Number(main.message_id),
                bytesVerified: false,
              },
            ],
          },
        },
      };
    } finally {
      rawKey.fill(0);
    }
  }

  // Entradas en el espacio en claro del MAIN: sin solapes y dentro de `plainSize`.
  function checkEntries(entries, plainSize) {
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_ENTRIES) throw inputInvalid('ENTRIES');
    const seen = new Set();
    let end = 0;
    let data = 0;
    const sorted = [...entries].sort((a, b) => Number(a && a.offset) - Number(b && b.offset));
    for (const e of sorted) {
      if (!e || typeof e !== 'object' || typeof e.fileId !== 'string' || !FILE_ID_RE.test(e.fileId) || seen.has(e.fileId))
        throw inputInvalid('ENTRY_FILE');
      if (!SHA_RE.test(String(e.fileSha256)) || !SHA_RE.test(String(e.prefixSha256))) throw inputInvalid('ENTRY_HASH');
      if (
        !Number.isSafeInteger(e.fileSize) ||
        e.fileSize <= 0 ||
        !Number.isSafeInteger(e.length) ||
        e.length <= 0 ||
        e.length > prefixBytes
      )
        throw inputInvalid('ENTRY_SIZE');
      if (!Number.isSafeInteger(e.offset) || e.offset < end || e.offset + e.length > plainSize) throw inputInvalid('ENTRY_RANGE');
      seen.add(e.fileId);
      end = e.offset + e.length;
      data += e.length;
    }
    return { sorted, data };
  }

  // ---------- POST /catalog/v1/prefix-packs/main ----------
  // Ticket: identidad del envío y clave envuelta persistidas ANTES del efecto: cajón de writeDrawerFor y bot del arriendo de la sesión.
  // Rechaza una base obsoleta (otro dispositivo ya publicó) y una construcción en curso. Cada construcción lleva su propia clave.
  async function beginMain({
    userId,
    webSessionHash,
    sessionId,
    era,
    epoch,
    packId,
    baseVersion,
    plainSize,
    sizeBytes,
    sha256,
    keyId,
    key,
    entries,
  } = {}) {
    requireMatch(packId, PACK_ID_RE, 'PACK_ID');
    if (!/^[0-9]{1,18}$/.test(String(baseVersion))) throw inputInvalid('BASE_VERSION');
    if (!Number.isSafeInteger(plainSize) || plainSize <= 0) throw inputInvalid('PLAIN_SIZE');
    if (!Number.isSafeInteger(sizeBytes) || !SHA_RE.test(String(sha256))) throw inputInvalid('DOCUMENT');
    if (sizeBytes !== fileKeysMod.cipherSizeOf(plainSize)) throw inputInvalid('CIPHER_SIZE');
    if (!fileKeysMod.isKeyId(keyId)) throw inputInvalid('KEY_ID');
    const raw = fileKeysMod.decodeRawKey(key);
    if (!raw) throw inputInvalid('KEY_BYTES');
    const { sorted, data } = checkEntries(entries, plainSize);
    if (!canVerify())
      throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'the provider verifier is not configured', { reason: 'NO_VERIFIER' });
    const { writeDrawerFor, leaseForTicket } = requireDrawers();
    const owner = requireUserId(userId);
    let wrapped;
    try {
      wrapped = requireFileKeys().wrapFileKey({ keyId, ownerId: owner, raw });
    } finally {
      raw.fill(0);
    }
    const caption = packCaptionFor(packId);
    const out = await libraryTx.mutate(owner, { era, epoch }, async ({ client, ctx, uid }) => {
      const gen = ctx.generation_id;
      const lease = await leaseForTicket(client, { userId: uid, webSessionHash, sessionId });
      const main = await currentMain(client, uid, gen);
      const current = main ? main.seq : '0';
      if (String(baseVersion) !== current) {
        metrics.conflicts++;
        throw new CatalogQueryError('MAIN_VERSION_CONFLICT', 409, 'another device already published a newer MAIN', {
          currentVersion: current,
        });
      }
      await client.query(
        `UPDATE catalog_prefix_packs SET status = 'FAILED', last_error = 'BUILD_EXPIRED'
          WHERE user_id = $1 AND status = 'STAGED' AND created_at <= now() - ($2::bigint * interval '1 millisecond')`,
        [uid, buildTtlMs],
      );
      const busy = (
        await client.query(
          `SELECT pack_id,
            (extract(epoch FROM (created_at + ($2::bigint * interval '1 millisecond') - now())) * 1000)::bigint::text AS left_ms
            FROM catalog_prefix_packs
            WHERE user_id = $1 AND status = 'STAGED'`,
          [uid, buildTtlMs],
        )
      ).rows[0];
      if (busy) {
        metrics.busy++;
        throw new CatalogQueryError('MAIN_BUILD_IN_PROGRESS', 409, 'another MAIN build is in progress', {
          retryAfterMs: Math.max(1000, Number(busy.left_ms)),
        });
      }
      // Cada entrada debe ser el MASTER MP3 vigente con su longitud de prefijo exacta: nunca se registra una versión retirada o un beat eliminado.
      const cands = new Map((await client.query(CANDIDATES_SQL, [uid, gen])).rows.map((c) => [c.file_id, c]));
      const stale = sorted.filter((e) => {
        const c = cands.get(e.fileId);
        return !c || c.file_sha256 !== e.fileSha256 || Number(c.file_size) !== e.fileSize || prefixLength(c, prefixBytes) !== e.length;
      });
      if (stale.length)
        throw new CatalogQueryError('MAIN_ENTRIES_STALE', 409, 'the MAIN document references files that are no longer current', {
          stale: stale.length,
        });
      await fileKeysMod.assertKeyIdsFree(client, [keyId]);
      const { chatId } = await writeDrawerFor(client);
      const randomId = randomBytes(8).readBigInt64BE(0).toString();
      try {
        await client.query(
          `INSERT INTO catalog_prefix_packs(user_id, pack_id, generation_id, status, base_seq, random_id, bot_id, chat_id,
            size_bytes, sha256, entry_count, data_bytes, key_id, scheme, wrapped_key, kek_version, plain_size)
            VALUES ($1,$2,$3,'STAGED',$4::bigint,$5,$6,$7,$8::bigint,$9,$10,$11::bigint,$12::uuid,'${fileKeysMod.SCHEME}',$13,$14,$15::bigint)`,
          [
            uid,
            packId,
            gen,
            current,
            randomId,
            String(lease.botId),
            String(chatId),
            sizeBytes,
            sha256,
            sorted.length,
            data,
            keyId,
            wrapped.wrappedKey,
            wrapped.kekVersion,
            plainSize,
          ],
        );
      } catch (error) {
        // Sin texto de PostgreSQL: su DETAIL llevaría la clave envuelta.
        if (error && error.code === '23505' && error.constraint === 'catalog_prefix_packs_key_id_key')
          throw new CatalogQueryError('KEY_ID_TAKEN', 409, 'the key id is already in use', {});
        if (error && error.code === '23505') throw new CatalogQueryError('PACK_STATE_CONFLICT', 409, 'pack id already used', {});
        throw Object.assign(new Error('prefix pack insert failed'), { code: error && error.code });
      }
      await client.query(
        `INSERT INTO catalog_prefix_pack_entries(user_id, pack_id, file_id, file_sha256, file_size, prefix_sha256, byte_offset,
            byte_length)
          SELECT $1, $2, x.file_id, x.file_sha256, x.file_size, x.prefix_sha256, x.byte_offset, x.byte_length
          FROM jsonb_to_recordset($3::jsonb) AS x(file_id text, file_sha256 text, file_size bigint, prefix_sha256 text,
            byte_offset bigint, byte_length integer)`,
        [
          uid,
          packId,
          JSON.stringify(
            sorted.map((e) => ({
              file_id: e.fileId,
              file_sha256: e.fileSha256,
              file_size: e.fileSize,
              prefix_sha256: e.prefixSha256,
              byte_offset: e.offset,
              byte_length: e.length,
            })),
          ),
        ],
      );
      return {
        packId,
        attempt: 1,
        randomId,
        caption,
        chatId: String(chatId),
        botId: String(lease.botId),
        sessionId: lease.sessionId,
        filename: `${packId}.bgpack`,
        mime: 'application/octet-stream',
        size: sizeBytes,
        plainSize,
        baseVersion: current,
        expiresInMs: buildTtlMs,
      };
    });
    metrics.tickets++;
    return out;
  }

  const loadPack = async (uid, packId) =>
    (
      await pool
        .query(
          `SELECT pack_id, status, base_seq::text AS base_seq, seq::text AS seq, chat_id, generation_id,
            size_bytes::text AS size_bytes, message_id::text AS message_id
            FROM catalog_prefix_packs
            WHERE user_id = $1 AND pack_id = $2`,
          [uid, packId],
        )
        .catch((e) => {
          throw sqlError(e);
        })
    ).rows[0] || null;

  // ---------- POST /catalog/v1/prefix-packs/main/:packId/publish ----------
  // Comprobación en el proveedor (solo metadatos, fuera de SQL) y publicación atómica con compare-and-swap sobre la base del constructor.
  async function publishMain({ userId, era, epoch, packId, receipt } = {}) {
    const uid = requireUserId(userId);
    requireMatch(packId, PACK_ID_RE, 'PACK_ID');
    const messageId = Number(receipt && receipt.messageId);
    if (!Number.isSafeInteger(messageId) || messageId <= 0) throw inputInvalid('RECEIPT');
    const pack = await loadPack(uid, packId);
    if (!pack) throw new CatalogQueryError('NOT_FOUND', 404, 'unknown pack', {});
    if (pack.status === 'PUBLISHED' && Number(pack.message_id) === messageId) return { packId, version: pack.seq, replay: true };
    if (pack.status !== 'STAGED')
      throw new CatalogQueryError('PACK_STATE_CONFLICT', 409, `pack is ${pack.status}`, { status: pack.status });
    if (!canVerify())
      throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'the provider verifier is not configured', { reason: 'NO_VERIFIER' });
    const { recordStored } = requireDrawers();
    const fail = (code) =>
      pool
        .query(
          `UPDATE catalog_prefix_packs SET status = 'FAILED', last_error = $3
            WHERE user_id = $1 AND pack_id = $2 AND status = 'STAGED'`,
          [uid, packId, String(code).slice(0, 1000)],
        )
        .catch(() => {});
    let evidence;
    try {
      evidence = await gateway.verifyMessage({ chatId: String(pack.chat_id), messageId, packId });
    } catch (error) {
      if (error && error.transient === false) {
        metrics.verifyFailed++;
        await fail(error.code || 'PACK_VERIFY_FAILED');
        throw new CatalogQueryError('PACK_VERIFY_FAILED', 409, 'the published message is not this MAIN document', {
          code: error.code || null,
        });
      }
      throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'the provider could not be reached to verify the MAIN document', {
        code: (error && error.code) || null,
        retry: true,
      });
    }
    if (!evidence || evidence.size !== Number(pack.size_bytes)) {
      metrics.verifyFailed++;
      await fail('PACK_SIZE_MISMATCH');
      throw new CatalogQueryError('PACK_VERIFY_FAILED', 409, 'the published message has a different size', { code: 'PACK_SIZE_MISMATCH' });
    }
    const out = await libraryTx.mutate(uid, { era, epoch }, async ({ client, ctx }) => {
      const st = (
        await client.query(
          `SELECT status, base_seq::text AS base_seq, generation_id FROM catalog_prefix_packs
            WHERE user_id = $1 AND pack_id = $2 FOR UPDATE`,
          [uid, packId],
        )
      ).rows[0];
      if (!st || st.status !== 'STAGED')
        throw new CatalogQueryError('PACK_STATE_CONFLICT', 409, `pack is ${st ? st.status : 'missing'}`, {});
      const main = await currentMain(client, uid, ctx.generation_id);
      const current = main ? main.seq : '0';
      if (st.generation_id !== ctx.generation_id || st.base_seq !== current) {
        // Perdió la carrera: el MAIN vigente no cambia y este documento queda sin referencia (los pendientes siguen contados contra el MAIN vigente).
        await client.query(
          `UPDATE catalog_prefix_packs
            SET status = 'FAILED', last_error = 'MAIN_VERSION_CONFLICT', message_id = $3::bigint
            WHERE user_id = $1 AND pack_id = $2`,
          [uid, packId, messageId],
        );
        metrics.conflicts++;
        throw Object.assign(
          new CatalogQueryError('MAIN_VERSION_CONFLICT', 409, 'another device published a newer MAIN first', { currentVersion: current }),
          { commit: true },
        );
      }
      // Un único MAIN vigente por biblioteca: el anterior (también el de una generación previa o uno sin clave) pasa a SUPERSEDED en la misma
      // transacción.
      await client.query(
        "UPDATE catalog_prefix_packs SET status = 'SUPERSEDED', superseded_at = now() WHERE user_id = $1 AND status = 'PUBLISHED'",
        [uid],
      );
      const seq = (await client.query('SELECT (coalesce(max(seq), 0) + 1)::text AS n FROM catalog_prefix_packs WHERE user_id = $1', [uid]))
        .rows[0].n;
      await client.query(
        `UPDATE catalog_prefix_packs
          SET status = 'PUBLISHED', seq = $3::bigint, message_id = $4::bigint, document_id = $5, published_at = now()
          WHERE user_id = $1 AND pack_id = $2`,
        [uid, packId, seq, messageId, evidence.documentId ?? null],
      );
      await recordStored(client, [{ chatId: String(pack.chat_id), objects: 1, bytes: Number(pack.size_bytes) }]);
      return { packId, version: seq, superseded: main ? main.pack_id : null, replay: false };
    });
    metrics.published++;
    log(`[prefix-packs] MAIN published version=${out.version}`);
    return out;
  }

  // ---------- POST /catalog/v1/prefix-packs/main/:packId/cancel ----------
  // El constructor informa de que NO hubo efecto (fallo antes de enviar o rechazo explícito): libera la construcción en curso. Idempotente.
  async function cancelMain({ userId, era, epoch, packId, code = null } = {}) {
    requireMatch(packId, PACK_ID_RE, 'PACK_ID');
    const r = await libraryTx.mutate(
      userId,
      { era, epoch },
      async ({ client, uid }) =>
        (
          await client.query(
            `UPDATE catalog_prefix_packs
              SET status = 'FAILED', last_error = $3
              WHERE user_id = $1 AND pack_id = $2 AND status = 'STAGED' RETURNING pack_id`,
            [
              uid,
              packId,
              `CANCELLED:${String(code || 'CLIENT')
                .replace(/[^A-Za-z0-9_:-]/g, '_')
                .slice(0, 80)}`,
            ],
          )
        ).rows.length,
    );
    if (r) metrics.cancelled++;
    return { cancelled: r === 1 };
  }

  return Object.freeze({
    manifest,
    beginMain,
    publishMain,
    cancelMain,
    metrics,
    limits: Object.freeze({ PREFIX_BYTES: prefixBytes, MAIN_REBUILD_THRESHOLD: threshold, MAIN_BUILD_TTL_MS: buildTtlMs, MAX_ENTRIES }),
  });
}

function buildPrefixPacks(options = null) {
  return options && options.pool && options.authority ? createPrefixPacks(options) : null;
}

module.exports = { PREFIX_BYTES, MAIN_REBUILD_THRESHOLD, MAIN_BUILD_TTL_MS, createPrefixPacks, buildPrefixPacks };
