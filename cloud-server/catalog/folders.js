'use strict';
// Carpetas del dueño.
//  - Un beat está en una sola carpeta: su carpeta es catalog_beat_sharing.folder_id. Añadirlo a otra lo mueve.
//  - La carpeta manda la visibilidad de todos sus beats. La regla vive en SQL (0071): la FK compuesta (dueño, carpeta, privacidad) →
//    (dueño, carpeta, visibilidad) con ON UPDATE CASCADE cambia todos los beats en la misma sentencia que la carpeta, y el trigger de
//    escritura pone o quita published_at. Aquí solo se escribe la fila de la carpeta o la de cada beat con la visibilidad de su carpeta.
//  - Un beat que sale de una carpeta (sacarlo o borrar la carpeta) pasa a PRIVATE (trigger de 0071; seguridad primero); moverlo a otra toma la
//    visibilidad de la nueva. Sus archivos y datos no cambian. Hacer pública una carpeta crea el perfil si aún no hay (profiles.ensureProfileInTx).
//  - Cada orden va en `mutate` (era/época, lock de la biblioteca, cuarentena), es idempotente con catalog_requests y, si cambia algo, sube
//    la revisión y emite FOLDERS_CHANGED {folderIds}. If-Match (versión de la carpeta) solo en update y remove: añadir y quitar son
//    operaciones de conjunto y conmutan. Sin orden manual: dentro de una carpeta se usan los sorts de la galería (listBeats?folder=).
// Sin red ni Telegram.

const crypto = require('crypto');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { FOLDER_ID_RE } = require('./list-request');
const { FORBIDDEN_TEXT } = require('./metadata-rules');
const { mutateOnce } = require('./requests');
const { insertDoorInTx } = require('./door-store');
const { ensureProfileInTx } = require('./profiles');

const LIMITS = Object.freeze({ FOLDERS_MAX: 200, FOLDER_BATCH_MAX: 500, NAME_MAX: 60 });
const VERSION_RE = /^[1-9][0-9]{0,17}$/;
const VISIBILITIES = Object.freeze(['PRIVATE', 'PUBLIC']);

// Candidatas para el montón: el cliente elige 3 al azar en cada carga de la página (src/design-system/pileCovers.ts).
const COVER_COUNT = 12;
const ACTIVE_ITEMS = `FROM catalog_beat_sharing s
  JOIN catalog_beats b ON b.user_id = s.owner_user_id AND b.generation_id = $2 AND b.beat_id = s.beat_id AND b.state = 'ACTIVE'
  WHERE s.owner_user_id = f.user_id AND s.folder_id = f.folder_id`;
// $1 = dueño, $2 = generación activa. Recuento y portadas solo de beats ACTIVE (las filas de beats purgados se ignoran).
const FOLDER_SQL = `SELECT f.folder_id, f.name, f.visibility, f.version::text AS version, f.created_at,
  (SELECT count(*) ${ACTIVE_ITEMS})::int AS beat_count,
  (SELECT coalesce(json_agg(json_build_object('beatId', c.beat_id, 'artwork', c.artwork)
    ORDER BY c.manual_rank, c.beat_id COLLATE "C"),
    '[]'::json)
    FROM (SELECT b.beat_id, b.manual_rank,
      (SELECT json_build_object('fileId', cf.file_id, 'revision', fv.revision::text)
        FROM catalog_current_files cf
        JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id
          AND fv.file_id = cf.file_id
        WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id
          AND cf.slot_key = 'ARTWORK') AS artwork ${ACTIVE_ITEMS}
      ORDER BY b.manual_rank, b.beat_id COLLATE "C" LIMIT ${COVER_COUNT}) c) AS covers
  FROM catalog_folders f
  WHERE f.user_id = $1`;

const folderDto = (r) => ({
  folderId: r.folder_id,
  name: r.name,
  visibility: r.visibility,
  version: r.version,
  beatCount: r.beat_count,
  covers: Array.isArray(r.covers) ? r.covers : [],
  createdAt: new Date(r.created_at).toISOString(),
});

function nameOf(raw) {
  if (typeof raw !== 'string') throw inputInvalid('FOLDER_NAME');
  const name = raw.normalize('NFC').trim();
  const length = [...name].length;
  if (length < 1 || length > LIMITS.NAME_MAX || FORBIDDEN_TEXT.test(name)) throw inputInvalid('FOLDER_NAME', { max: LIMITS.NAME_MAX });
  return name;
}
function folderIdOf(raw) {
  if (typeof raw !== 'string' || !FOLDER_ID_RE.test(raw)) throw inputInvalid('FOLDER');
  return raw;
}
function beatIdsOf(raw, { min = 1 } = {}) {
  if (!Array.isArray(raw) || raw.length < min || raw.length > LIMITS.FOLDER_BATCH_MAX)
    throw inputInvalid('BEAT_IDS', { max: LIMITS.FOLDER_BATCH_MAX });
  for (const id of raw)
    if (typeof id !== 'string' || !id || Buffer.byteLength(id, 'utf8') > 256)
      throw inputInvalid('BEAT_IDS', { max: LIMITS.FOLDER_BATCH_MAX });
  return [...new Set(raw)].sort();
}
function versionOf(expectedVersion) {
  if (expectedVersion === null || expectedVersion === undefined)
    throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'expectedVersion (or If-Match) is required', {});
  const v = String(expectedVersion);
  if (!VERSION_RE.test(v)) throw inputInvalid('EXPECTED_VERSION');
  return v;
}

// lookGate (looks/public-gate.js): con la foto de perfil encendida, hacer pública una carpeta o meter beats en una pública exige
// haber creado el perfil (409 LOOK_PROFILE_REQUIRED). null: sin esa regla.
function createFolders({ libraryTx, randomUUID = () => crypto.randomUUID(), lookGate = null } = {}) {
  if (!libraryTx || typeof libraryTx.mutate !== 'function') throw new Error('createFolders requires the library transaction');

  const readFolder = async (client, uid, gen, folderId) =>
    (await client.query(`${FOLDER_SQL} AND f.folder_id = $3`, [uid, gen, folderId])).rows[0] || null;
  const changed = (publish, folderIds) =>
    publish({ counters: {}, events: [{ kind: 'FOLDERS_CHANGED', payload: { folderIds: [...new Set(folderIds)].sort() } }] });

  const command = (op, headers, request, apply) => mutateOnce(libraryTx, `folders.${op}`, headers, request, apply);

  async function lockFolder(client, uid, folderId, expected = null) {
    const f = (
      await client.query(
        `SELECT folder_id, name, visibility, version::text AS version FROM catalog_folders
          WHERE user_id = $1 AND folder_id = $2 FOR UPDATE`,
        [uid, folderId],
      )
    ).rows[0];
    if (!f) throw notFound('folder');
    if (expected !== null && f.version !== expected)
      throw new CatalogQueryError('VERSION_CONFLICT', 409, 'folder version does not match', {
        current_version: f.version,
        expected_version: expected,
      });
    return f;
  }
  async function assertNameFree(client, uid, name, exceptFolderId = null) {
    const taken = (
      await client.query(
        `SELECT 1
          FROM catalog_folders
          WHERE user_id = $1 AND lower(name) = lower($2) AND folder_id IS DISTINCT FROM $3`,
        [uid, name, exceptFolderId],
      )
    ).rows.length;
    if (taken) throw new CatalogQueryError('FOLDER_NAME_TAKEN', 409, 'another folder already has this name', {});
  }
  // Mete los beats en la carpeta con su visibilidad. Todos tienen que ser ACTIVE en la generación activa (si falta uno, 404 sin añadir nada);
  // los que ya están se saltan. → { added, fromFolderIds } (carpetas de las que salieron).
  async function putBeats(client, uid, gen, folder, beatIds) {
    if (folder.visibility === 'PUBLIC' && lookGate) await lookGate.assertInTx(client, uid); // entrar en una carpeta pública publica el beat
    const found = (
      await client.query(
        `SELECT count(*)::int AS n FROM catalog_beats
          WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE' AND beat_id = ANY($3::text[])`,
        [uid, gen, beatIds],
      )
    ).rows[0].n;
    if (found !== beatIds.length) throw notFound('beat');
    const from = (
      await client.query(
        `SELECT DISTINCT folder_id FROM catalog_beat_sharing
          WHERE owner_user_id = $1 AND beat_id = ANY($2::text[]) AND folder_id IS NOT NULL AND folder_id <> $3`,
        [uid, beatIds, folder.folder_id],
      )
    ).rows.map((r) => r.folder_id);
    const added = (
      await client.query(
        `INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id) SELECT $1, x, $3, $4 FROM unnest($2::text[]) AS x
          ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET folder_id = EXCLUDED.folder_id, privacy = EXCLUDED.privacy,
            version = catalog_beat_sharing.version + 1, updated_at = now()
          WHERE catalog_beat_sharing.folder_id IS DISTINCT FROM EXCLUDED.folder_id`,
        [uid, beatIds, folder.visibility, folder.folder_id],
      )
    ).rowCount;
    return { added, fromFolderIds: from };
  }

  // ---------- GET /folders ----------
  // Como mucho 200 carpetas: una sola lectura, de la más nueva a la más vieja. nextCursor queda en null (forma de lista del catálogo).
  async function list({ userId } = {}) {
    return libraryTx.read(userId, async ({ client, ctx, uid }) => {
      const rows = (await client.query(`${FOLDER_SQL} ORDER BY f.created_at DESC, f.folder_id DESC`, [uid, ctx.active_generation_id])).rows;
      return { items: rows.map(folderDto), nextCursor: null };
    });
  }

  // ---------- POST /folders ----------
  async function create({ userId, era, epoch, idempotencyKey, name, beatIds = [] } = {}) {
    const clean = nameOf(name);
    const ids = beatIdsOf(beatIds, { min: 0 });
    return command(
      'create',
      { userId, era, epoch, idempotencyKey },
      { name: clean, beatIds: ids },
      async ({ client, uid, ctx, publish }) => {
        const count = (await client.query('SELECT count(*)::int AS n FROM catalog_folders WHERE user_id = $1', [uid])).rows[0].n;
        if (count >= LIMITS.FOLDERS_MAX)
          throw new CatalogQueryError('FOLDER_LIMIT', 409, 'folder limit reached', { max: LIMITS.FOLDERS_MAX });
        await assertNameFree(client, uid, clean);
        const folderId = `fo-${randomUUID()}`;
        await client.query('INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, $3)', [uid, folderId, clean]);
        const moved = ids.length
          ? await putBeats(client, uid, ctx.generation_id, { folder_id: folderId, visibility: 'PRIVATE' }, ids)
          : { fromFolderIds: [] };
        await changed(publish, [folderId, ...moved.fromFolderIds]);
        return { folder: folderDto(await readFolder(client, uid, ctx.generation_id, folderId)) };
      },
    );
  }

  // ---------- PATCH /folders/:id (If-Match) ----------
  // visibility cambia la de todos sus beats en la misma sentencia (cascada de 0071). Sin cambios: ni versión ni revisión.
  async function update({ userId, era, epoch, idempotencyKey, folderId, expectedVersion, name, visibility } = {}) {
    const id = folderIdOf(folderId);
    const expected = versionOf(expectedVersion);
    if (name === undefined && visibility === undefined) throw inputInvalid('FOLDER_PATCH');
    const clean = name === undefined ? undefined : nameOf(name);
    if (visibility !== undefined && !VISIBILITIES.includes(visibility)) throw inputInvalid('VISIBILITY', { allowed: VISIBILITIES });
    return command(
      'update',
      { userId, era, epoch, idempotencyKey },
      { folderId: id, expectedVersion: expected, name: clean ?? null, visibility: visibility ?? null },
      async ({ client, uid, ctx, publish }) => {
        const f = await lockFolder(client, uid, id, expected);
        const nextName = clean ?? f.name;
        const nextVisibility = visibility ?? f.visibility;
        if (nextName !== f.name || nextVisibility !== f.visibility) {
          if (nextName !== f.name) await assertNameFree(client, uid, nextName, id);
          await client.query(
            `UPDATE catalog_folders
              SET name = $3, visibility = $4, version = version + 1, updated_at = now()
              WHERE user_id = $1 AND folder_id = $2`,
            [uid, id, nextName, nextVisibility],
          );
          if (nextVisibility === 'PUBLIC' && f.visibility !== 'PUBLIC') {
            if (lookGate) await lookGate.assertInTx(client, uid);
            await ensureProfileInTx(client, { uid, insertDoorInTx });
          }
          await changed(publish, [id]);
        }
        return { folder: folderDto(await readFolder(client, uid, ctx.generation_id, id)) };
      },
    );
  }

  // ---------- POST /folders/:id/delete (If-Match) ----------
  // Los beats salen de la carpeta (SET NULL de 0071) y pasan a PRIVATE.
  async function remove({ userId, era, epoch, idempotencyKey, folderId, expectedVersion } = {}) {
    const id = folderIdOf(folderId);
    const expected = versionOf(expectedVersion);
    return command(
      'remove',
      { userId, era, epoch, idempotencyKey },
      { folderId: id, expectedVersion: expected },
      async ({ client, uid, publish }) => {
        await lockFolder(client, uid, id, expected);
        // 0091 records the former folder and detaches its FK even while Cowork is switched off.
        await client.query(
          `UPDATE catalog_cowork SET state='CLOSED', reason='FOLDER_DELETED', closed_by=$1,
            closed_at=now(), version=version+1 WHERE user_id=$1 AND folder_id=$2 AND state<>'CLOSED'`,
          [uid, id],
        );
        await client.query('DELETE FROM catalog_folders WHERE user_id = $1 AND folder_id = $2', [uid, id]);
        await changed(publish, [id]);
        return { deleted: true };
      },
    );
  }

  // ---------- POST /folders/:id/items ----------
  async function addItems({ userId, era, epoch, idempotencyKey, folderId, beatIds } = {}) {
    const id = folderIdOf(folderId);
    const ids = beatIdsOf(beatIds);
    return command(
      'addItems',
      { userId, era, epoch, idempotencyKey },
      { folderId: id, beatIds: ids },
      async ({ client, uid, ctx, publish }) => {
        const f = await lockFolder(client, uid, id);
        const { added, fromFolderIds } = await putBeats(client, uid, ctx.generation_id, f, ids);
        if (added) await changed(publish, [id, ...fromFolderIds]);
        return { folder: folderDto(await readFolder(client, uid, ctx.generation_id, id)), added };
      },
    );
  }

  // ---------- POST /folders/:id/items/remove ----------
  // Los que no están en la carpeta se saltan.
  async function removeItems({ userId, era, epoch, idempotencyKey, folderId, beatIds } = {}) {
    const id = folderIdOf(folderId);
    const ids = beatIdsOf(beatIds);
    return command(
      'removeItems',
      { userId, era, epoch, idempotencyKey },
      { folderId: id, beatIds: ids },
      async ({ client, uid, ctx, publish }) => {
        await lockFolder(client, uid, id);
        const removed = (
          await client.query(
            `UPDATE catalog_beat_sharing SET folder_id = NULL, version = version + 1, updated_at = now()
              WHERE owner_user_id = $1 AND folder_id = $2 AND beat_id = ANY($3::text[])`,
            [uid, id, ids],
          )
        ).rowCount;
        if (removed) await changed(publish, [id]);
        return { folder: folderDto(await readFolder(client, uid, ctx.generation_id, id)), removed };
      },
    );
  }

  return Object.freeze({ list, create, update, remove, addItems, removeItems });
}

module.exports = { createFolders, LIMITS };
