'use strict';
// Guardar una copia (ADR-0008). La copia es un beat NUEVO del receptor que apunta a los mismos
// mensajes de Telegram del autor: ningún byte pasa por el Cloud ni se vuelve a subir. Su clave es la del autor envuelta de nuevo para el
// receptor (catalog_key_holds, file-keys.rewrapForHolder): la AAD de cada trozo BGE1 lleva la key_id, así que la copia no puede tener otra.
// Reglas del propietario:
//  - Guardar requiere sesión y acceso vigente al beat. La copia lleva los slots que abre la puerta (doors.slotGranted): MASTER y ARTWORK,
//    con nombre, BPM, tonalidad y tags; PROJECT y FILES:n solo si el tipo de la puerta abre todos los archivos (PURCHASE, COWORK).
//  - Límite de copias = límite de beats del plan (resolveAccess().maxBeats: Free 20, Producer 100, Studio 5000). Las copias no ocupan cuota de
//    beats (operations.USAGE_SQL las descuenta).
//  - Dejar de ser amigos o que el autor purgue su beat no toca la copia: sus mensajes quedan KEPT (purge.crossUserLiveRefs).
// Flujo, sin esperas externas dentro de una transacción:
//  1. Repetición idempotente (catalog_copy_requests) en una lectura del receptor: misma clave y contenido → mismo resultado; otro → 409.
//  2. tx1 = lectura del DUEÑO: hechos de puertas (door-store.loadFacts), filas de acceso de cada slot vigente (media.loadAccessRow) y lo que hace
//     falta para instalarlas. Cualquier negativa o ausencia → 404 NOT_FOUND idéntico (sin enumeración).
//  3. Fuera de transacción: rewrapForHolder por slot (solo CPU; la clave en claro se pone a cero).
//  4. tx2 = mutate del RECEPTOR: idempotencia, ALREADY_SAVED, COPY_LIMIT, revalidación de la fuente con candado compartido (objetos PRESENT y
//     claves ACTIVE; si no → 409 SOURCE_CHANGED sin escribir nada) e instalación: beat, versiones VERIFIED, partes, objetos propios con los mismos
//     mensajes, ubicaciones KNOWN, slots, retenciones y procedencia; contador, revisión, evento y facetas; aviso COPY_SAVED al autor.
//     Orden de bloqueos: biblioteca del receptor → objetos del dueño (compartido) → Inbox del autor. La purga del dueño toma su biblioteca y el
//     objeto (exclusivo) y solo lee tablas del receptor: no hay ciclo. Sin drawers.recordStored: no hay bytes nuevos.
// La puerta INBOX «solo entre amigos» la impone doors.decideAccess (requires_friend): aquí llega con los hechos de door-store.

const crypto = require('crypto');
const { CatalogAuthorityError, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { once, priorResult, requestHash, requireIdempotencyKey } = require('./requests');
const { createLibraryTx } = require('./library-tx');
const doors = require('./doors');
const { resolveHandle } = require('./profiles');
const { createDoorStore, resolveToken, shareOwnerRef } = require('./door-store');
const media = require('./media');
const fileKeysMod = require('./file-keys');
const { nativeBeatDocument, beatRowsFromDoc, insertBeatDoc, refreshBeatTagFacets } = require('./beat-projection');
const { findNameOwner } = require('./name-uniqueness');
const { NAME_MAX_CHARS } = require('./metadata-rules');
const { legacyPathOf, prependRank } = require('./transfer-rows');

const DOOR_TOKEN_MIN = 16;
const DOOR_TOKEN_MAX = 512;
const NAME_SUFFIX_MAX = 99;
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const hidden = () => notFound('shared beat');
const conflict = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);
const sourceChanged = () => conflict('SOURCE_CHANGED', 'the shared beat changed while saving; try again');

// Lo que la copia necesita de cada archivo del dueño, además de su fila de acceso: tamaños y hashes de versión y partes, y la identidad
// completa de cada mensaje (la ubicación de la copia es otro objeto, propio del receptor, con el mismo chat, mensaje y documento).
const SOURCE_PARTS_SQL = `SELECT fv.file_id, fv.size_bytes::text AS file_size, fv.declared_sha256 AS file_declared,
  fv.verified_sha256 AS file_verified, p.part_index, p.size_bytes::text AS size_bytes,
  p.plain_size::text AS plain_size, p.declared_sha256, p.verified_sha256, l.verification_level,
  l.checksum_sha256, o.object_id, o.chat_id, o.message_id::text AS message_id, o.document_id,
  o.sender_id, o.topic_id::text AS topic_id
  FROM catalog_file_versions fv
  JOIN catalog_file_parts p ON p.user_id = fv.user_id AND p.generation_id = fv.generation_id
    AND p.file_id = fv.file_id
  JOIN catalog_part_locations l ON l.user_id = p.user_id AND l.generation_id = p.generation_id
    AND l.file_id = p.file_id AND l.part_index = p.part_index AND l.location = 'PRIMARY'
    AND l.reference_class = 'KNOWN'
  JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id
  WHERE fv.user_id = $1 AND fv.generation_id = $2 AND fv.file_id = ANY($3::text[])
  ORDER BY fv.file_id, p.part_index`;

// «Haze» ocupado → «Haze (2)» … «Haze (99)», recortando el nombre para no pasar de NAME_MAX_CHARS. Bajo el lock de la biblioteca.
async function freeName(client, uid, gen, name) {
  for (let n = 1; n <= NAME_SUFFIX_MAX; n++) {
    const suffix = n === 1 ? '' : ` (${n})`;
    const candidate =
      Array.from(name)
        .slice(0, NAME_MAX_CHARS - suffix.length)
        .join('')
        .trimEnd() + suffix;
    if (!(await findNameOwner(client, uid, gen, candidate))) return candidate;
  }
  throw conflict('NAME_TAKEN', 'a beat with this name already exists', { name });
}

// La fuente sigue igual hasta el COMMIT: sus objetos PRESENT con el mismo mensaje y documento que se leyó y sus claves ACTIVE, con candado
// compartido (la purga no los marca entretanto). Si no → 409 SOURCE_CHANGED sin escribir nada. files: [{ parts }] de SOURCE_PARTS_SQL.
async function lockSourceInTx(client, { ownerId, files, keyIds }) {
  const objectIds = [...new Set(files.flatMap((f) => f.parts.map((p) => p.object_id)))];
  const objects = (
    await client.query(
      `SELECT object_id, status, chat_id, message_id::text, document_id FROM catalog_media_objects
        WHERE user_id = $1 AND object_id = ANY($2::text[]) ORDER BY chat_id,message_id FOR SHARE`,
      [ownerId, objectIds],
    )
  ).rows;
  const byId = new Map(objects.map((o) => [o.object_id, o]));
  for (const { parts } of files)
    for (const p of parts) {
      const o = byId.get(p.object_id);
      if (!o || o.chat_id !== p.chat_id || o.message_id !== p.message_id || o.document_id !== p.document_id) throw sourceChanged();
    }
  await client.query(
    `SELECT catalog_lock_message(chat_id,message_id) FROM catalog_media_objects
      WHERE user_id=$1 AND object_id=ANY($2::text[]) ORDER BY chat_id,message_id`,
    [ownerId, objectIds],
  );
  const ids = [...new Set(keyIds)];
  const keys = (await client.query('SELECT state FROM catalog_file_keys WHERE key_id = ANY($1::uuid[]) FOR SHARE', [ids])).rows;
  if (
    objects.length !== objectIds.length ||
    objects.some((o) => o.status !== 'PRESENT') ||
    keys.length !== ids.length ||
    keys.some((k) => k.state !== 'ACTIVE')
  )
    throw sourceChanged();
}

// Instala en el beat `beatId` del receptor los archivos de otro (sin bytes nuevos): versiones VERIFIED, partes, objetos propios con los mismos
// mensajes, ubicaciones KNOWN, slots y una retención por archivo. files: [{ row: { slotKey, role, filename, mime }, parts }] con las columnas de
// SOURCE_PARTS_SQL; wrapped[i]: la clave de files[i] ya envuelta para el receptor ({ keyId, wrappedKey, kekVersion }). También lo usa la
// tienda (store/delivery.js) con reason 'PURCHASED'. → [fileId] en el orden de files.
async function installFilesInTx(client, { uid, gen, beatId, copyId, files, wrapped, reason }) {
  const holds = [];
  for (const [i, { row, parts }] of files.entries()) {
    const fileId = `cp-${copyId}-${row.slotKey.replace(':', '_')}`;
    const first = parts[0];
    await client.query(
      `INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, filename, mime, size_bytes,
        declared_sha256, verified_sha256, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint, $10, $11, 'VERIFIED')`,
      [
        uid,
        gen,
        fileId,
        beatId,
        row.role,
        legacyPathOf(row.slotKey),
        row.filename,
        row.mime,
        first.file_size,
        first.file_declared,
        first.file_verified,
      ],
    );
    for (const p of parts) {
      await client.query(
        `INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, sender_id, topic_id, verified_at, status)
          VALUES ($1, $2, 'telegram', $3, $4::bigint, $5, $6, $7::bigint, now(), 'PRESENT') ON CONFLICT DO NOTHING`,
        [uid, `tg:${p.chat_id}:${p.message_id}`, p.chat_id, p.message_id, p.document_id, p.sender_id, p.topic_id],
      );
      // El receptor puede tener ya ese mensaje (otra copia que lo nombra): se reutiliza solo si sigue PRESENT y con el mismo documento.
      const own = (
        await client.query(
          `SELECT object_id, status, document_id FROM catalog_media_objects
            WHERE user_id = $1 AND provider = 'telegram' AND chat_id = $2 AND message_id = $3::bigint`,
          [uid, p.chat_id, p.message_id],
        )
      ).rows[0];
      if (own.status !== 'PRESENT' || own.document_id !== p.document_id) throw sourceChanged();
      await client.query(
        `INSERT INTO catalog_file_parts(user_id, generation_id, file_id, part_index, size_bytes, plain_size, declared_sha256,
          verified_sha256)
          VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7, $8)`,
        [uid, gen, fileId, p.part_index, p.size_bytes, p.plain_size, p.declared_sha256, p.verified_sha256],
      );
      await client.query(
        `INSERT INTO catalog_part_locations(user_id, generation_id, file_id, part_index, location, reference_class, object_id,
          provider, locator, verification_level, checksum_sha256, verified_at)
          VALUES ($1, $2, $3, $4, 'PRIMARY', 'KNOWN', $5, 'telegram', $6, $7, $8, now())`,
        [uid, gen, fileId, p.part_index, own.object_id, `direct:${p.message_id}`, p.verification_level, p.checksum_sha256],
      );
    }
    await client.query(
      'INSERT INTO catalog_current_files(user_id, generation_id, beat_id, slot_key, file_id) VALUES ($1, $2, $3, $4, $5)',
      [uid, gen, beatId, row.slotKey, fileId],
    );
    holds.push({ fileId, keyId: wrapped[i].keyId, wrappedKey: wrapped[i].wrappedKey, kekVersion: wrapped[i].kekVersion });
  }
  await fileKeysMod.insertHolds(client, { holderUserId: uid, generationId: gen, reason, holds });
  return holds.map((h) => h.fileId);
}

// doorStore / decideAccess se inyectan para las pruebas ; por defecto, los reales sobre la misma transacción.
function createSavedCopies({
  pool,
  authority,
  fileKeys = null,
  resolveAccess,
  doorStore = null,
  catalogConfig,
  decideAccess = doors.decideAccess,
  inbox,
  now = () => new Date(),
  randomUUID = () => crypto.randomUUID(),
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createSavedCopies requires a pool');
  if (!authority) throw new Error('createSavedCopies requires the catalog authority');
  if (typeof resolveAccess !== 'function') throw new Error('createSavedCopies requires resolveAccess(userId) → { maxBeats }');
  // El Inbox social se inyecta (social/ ya depende de catalog/; aquí no se importa): solo se usa notify dentro de la transacción del receptor.
  if (!inbox || typeof inbox.notify !== 'function') throw new Error('createSavedCopies requires the social inbox');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'copies' });
  const facts = doorStore || createDoorStore({ libraryTx, catalogConfig, now, randomUUID });

  // tx1: la instantánea del dueño. → null si se niega o falta algo (404 para el llamador).
  async function readSource({ viewerId, ownerId, beatId, doorTokenHash, sourceKind, grantId }) {
    let read;
    try {
      read = await libraryTx.read(ownerId, async ({ client, ctx, uid }) => {
        const gen = ctx.active_generation_id;
        const f = await facts.loadFacts(client, { ownerId: uid, beatId, viewerId, doorTokenHash, grantId });
        if (!f.beat) return null;
        const beat = (
          await client.query(
            `SELECT version::text AS version, legacy_json FROM catalog_beats
              WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`,
            [uid, gen, beatId],
          )
        ).rows[0];
        const slots = (
          await client.query(
            `SELECT slot_key FROM catalog_current_files
              WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 ORDER BY slot_key`,
            [uid, gen, beatId],
          )
        ).rows.map((r) => r.slot_key);
        const rows = [];
        for (const slotKey of slots) rows.push(await media.loadAccessRow(client, { ownerId: uid, beatId, slotKey }));
        const parts = (await client.query(SOURCE_PARTS_SQL, [uid, gen, rows.filter(Boolean).map((r) => r.fileId)])).rows;
        return { facts: f, beat, rows, parts };
      });
    } catch (error) {
      // Lo que diga de la biblioteca del dueño (sin aprovisionar, a reiniciar, en cuarentena) tampoco se distingue de «no existe».
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) return null;
      throw error;
    }
    if (!read) return null;
    // La regla es pura: corre fuera de la transacción, sobre los hechos de la instantánea ya cerrada.
    const candidates = read.facts.doors.filter((d) =>
      grantId === null
        ? d.kind !== 'COWORK' && (!sourceKind || d.kind === sourceKind)
        : d.kind === 'COWORK' && d.grantId === grantId && d.generationId === read.rows[0]?.generationId,
    );
    const verdict = decideAccess({ viewerId, beat: read.facts.beat, doors: candidates, kinds: read.facts.kinds, now: now() });
    if (!verdict.allowed || verdict.via === 'OWNER') return null;
    // Solo los archivos que abre la puerta: uno que no abre ni se copia ni impide guardar el resto.
    const rows = read.rows.filter((r) => !r || doors.slotGranted(verdict, r.slotKey));
    if (!rows.some((r) => r && r.slotKey === 'MASTER') || rows.some((r) => !r || (r.problem && r.problem.code === 'ACCESS_DENIED')))
      return null;
    const broken = rows.find((r) => r.problem);
    if (broken) throw fileKeysMod.keyMissing({ reason: broken.problem.reason }); // integridad: el visitante ya tenía acceso, no revela nada nuevo
    const doc = JSON.parse(read.beat.legacy_json);
    return {
      version: read.beat.version,
      via: verdict.via,
      metadata: {
        name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Untitled',
        bpm: doc.bpm ?? '',
        key: doc.key ?? '',
        tags: Array.isArray(doc.tags) ? doc.tags : [],
      },
      files: rows.map((row) => ({ row, parts: read.parts.filter((p) => p.file_id === row.fileId) })),
    };
  }

  // ---------- POST /catalog/v1/copies {ownerId, beatId, doorToken?} (en la biblioteca del receptor) ----------
  async function saveCopy({ userId, era, epoch, idempotencyKey, ownerId, beatId, doorToken = null, grantId = null } = {}) {
    requireIdempotencyKey(idempotencyKey);
    if (!isText(ownerId)) throw inputInvalid('OWNER_ID');
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    if (doorToken !== null && !(typeof doorToken === 'string' && doorToken.length >= DOOR_TOKEN_MIN && doorToken.length <= DOOR_TOKEN_MAX))
      throw inputInvalid('DOOR_TOKEN');
    if (
      grantId !== null &&
      (!catalogConfig?.historyEnabled ||
        !catalogConfig.coworkEnabled ||
        !isText(grantId) ||
        doorToken !== null ||
        ownerId.startsWith('@') ||
        ownerId.startsWith('share:'))
    )
      throw hidden();
    if (!fileKeys) throw fileKeysMod.noKeyring();
    const doorTokenHash = doorToken === null ? null : sha256Hex(doorToken);
    const hash = requestHash('saveCopy', idempotencyKey, { ownerId, beatId, doorTokenHash, ...(grantId !== null && { grantId }) });
    const request = (uid) => ({ table: 'catalog_copy_requests', key: { user_id: uid, idempotency_key: idempotencyKey }, hash });

    const replay = await libraryTx.read(userId, ({ client, uid }) => priorResult(client, request(uid)));
    if (replay) return replay;
    // Resolve public references only after checking replay. Recheck the specific
    // door below so an unrelated grant cannot rescue a revoked public source.
    let sourceKind = null;
    if (ownerId.startsWith('@')) {
      const profile = !doorToken && (await resolveHandle(pool, ownerId));
      if (!profile) throw hidden();
      ownerId = profile.ownerId;
      sourceKind = 'PROFILE';
    } else if (ownerId.startsWith('share:')) {
      const ref = doorTokenHash && (await resolveToken(pool, doorTokenHash));
      if (!ref || ownerId !== shareOwnerRef(doorTokenHash, ref.ownerId)) throw hidden();
      ownerId = ref.ownerId;
      sourceKind = ref.kind;
    }
    if (ownerId === userId) throw hidden(); // lo propio no se guarda como copia
    const access = await resolveAccess(userId);
    const max = access && Number.isSafeInteger(access.maxBeats) ? access.maxBeats : null;

    const source = await readSource({ viewerId: userId, ownerId, beatId, doorTokenHash, sourceKind, grantId });
    if (!source) throw hidden();
    const wrapped = source.files.map(({ row }) => ({
      keyId: row.key.keyId,
      ...fileKeys.rewrapForHolder({ key: row.key, ownerId, holderUserId: userId, reason: 'SAVED' }),
    }));

    return libraryTx.mutate(userId, { era, epoch }, ({ client, ctx, uid, publish }) =>
      once(client, request(uid), async () => {
        const gen = ctx.generation_id;
        const saved = (
          await client.query(
            `SELECT beat_id FROM catalog_beat_copies
              WHERE user_id = $1 AND source_owner_id = $2 AND source_beat_id = $3 AND state = 'ACTIVE'`,
            [uid, ownerId, beatId],
          )
        ).rows[0];
        if (saved) throw conflict('ALREADY_SAVED', 'this beat is already saved', { beatId: saved.beat_id });
        const used = (
          await client.query(
            `SELECT count(*)::int AS n FROM catalog_beat_copies
              WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE' AND purchase_order_id IS NULL`,
            [uid, gen],
          )
        ).rows[0].n;
        if (max !== null && used >= max) throw conflict('COPY_LIMIT', 'saved copy limit reached', { used, max });

        // La fuente sigue igual: sus objetos PRESENT y sus claves ACTIVE, con candado compartido hasta el COMMIT (la purga no los marca entretanto).
        const original = source.files[0].row.generationId;
        const current = await client.query(
          `SELECT 1 FROM catalog_beats b JOIN catalog_libraries l ON l.user_id=b.user_id
            WHERE b.user_id=$1 AND b.generation_id=$2 AND l.active_generation_id=$2 AND b.beat_id=$3
              AND b.version=$4 AND b.state='ACTIVE' FOR SHARE OF b`,
          [ownerId, original, beatId, source.version],
        );
        if (!current.rows.length) throw sourceChanged();
        if (grantId !== null) {
          const grant = await client.query(
            `SELECT 1 FROM catalog_cowork WHERE user_id=$1 AND generation_id=$2
              AND guest_id=$3 AND grant_id=$4 AND door_id=$5 AND state='ACTIVE' FOR SHARE`,
            [ownerId, original, uid, grantId, source.via.doorId],
          );
          if (!grant.rowCount) throw hidden();
          const f = await facts.loadFacts(client, { ownerId, beatId, viewerId: uid, grantId });
          const same = f.doors.filter((d) => d.grantId === grantId && d.doorId === source.via.doorId && d.generationId === original);
          if (!f.beat || !decideAccess({ ...f, viewerId: uid, doors: same, now: now() }).allowed) throw hidden();
        }
        await lockSourceInTx(client, { ownerId, files: source.files, keyIds: wrapped.map((w) => w.keyId) });

        const copyBeatId = `b-${randomUUID()}`;
        const copyId = randomUUID();
        const rows = beatRowsFromDoc(
          nativeBeatDocument(copyBeatId, { ...source.metadata, name: await freeName(client, uid, gen, source.metadata.name) }),
        );
        const slots = source.files.map((f) => f.row.slotKey);
        await insertBeatDoc(client, [uid, gen, copyBeatId], rows, {
          manualRank: await prependRank(client, uid, gen),
          hasArtwork: slots.includes('ARTWORK'),
        });
        await installFilesInTx(client, { uid, gen, beatId: copyBeatId, copyId, files: source.files, wrapped, reason: 'SAVED' });
        const savedAt = (
          await client.query(
            `INSERT INTO catalog_beat_copies(user_id, generation_id, beat_id, source_owner_id, source_beat_id, source_version, via_kind, via_door_id)
              VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8) RETURNING saved_at`,
            [uid, gen, copyBeatId, ownerId, beatId, source.version, source.via.kind, source.via.doorId],
          )
        ).rows[0].saved_at;

        const { revision } = await publish({ counters: { active: 1 } });
        await publish({ events: [{ kind: 'BEAT_PATCHED', beatId: copyBeatId, version: '1', payload: { kind: 'COPY', slots } }] });
        await refreshBeatTagFacets(client, uid, gen, [copyBeatId], [], revision);
        // El autor ve quién guardó su beat (siempre con sesión), agrupado por beat y día. No se avisa si hay un bloqueo entre ambos.
        await inbox.notify(client, {
          userId: ownerId,
          kind: 'COPY_SAVED',
          actorUserId: uid,
          groupKey: `${beatId}|${new Date(now()).toISOString().slice(0, 10)}`,
          subject: { beatId, name: source.metadata.name },
        });

        return {
          beatId: copyBeatId,
          copy: { sourceOwnerId: ownerId, sourceBeatId: beatId, via: source.via, savedAt: new Date(savedAt).toISOString() },
          slots,
        };
      }),
    );
  }

  return Object.freeze({ saveCopy });
}

module.exports = { SOURCE_PARTS_SQL, freeName, lockSourceInTx, installFilesInTx, createSavedCopies };
