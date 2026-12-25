'use strict';
// Galería pública de un perfil. Sin rutas:
// public-routes.js las monta bajo /catalog/v1/public con sesión opcional, límite de peticiones y no-store.
//  - Se entra por el @ (profiles.resolveHandle) y se lee en la instantánea del DUEÑO (libraryTx.read(ownerId)), con su cuarentena; dentro se
//    vuelve a comprobar que el perfil sigue visible. Todo lo que sale pasa por el único predicado (public-visibility.js).
//  - Cualquier ausencia, privacidad, retirada, @ reservado o biblioteca no disponible responde el MISMO 404 NOT_FOUND (sin enumeración).
//  - Nunca sale `usr_…`, el correo ni el username: el dueño se muestra como metadato con su @ (`owner: { handle }`); los cursores llevan `pf-…`.
//  - Perfil: carpetas públicas de la más nueva a la más vieja (created_at; ≤200, una lectura) y beats públicos sueltos (fuera de toda
//    carpeta) por published_at DESC, beat_id DESC. Con `tag` la rejilla filtra todos los beats públicos, también los de carpetas (como el prototipo).
//    Dentro de una carpeta: sus beats públicos por published_at DESC, beat_id DESC (la carpeta manda la visibilidad).
//  - Cursor HMAC (cursor.js) sin revisión: el keyset (published_at, beat_id) es estable y el cliente quita duplicados por beatId. Lleva la
//    petición (perfil, carpeta, tag, límite); otra petición u otro perfil → 400 CURSOR_INVALID.
//  - Acceso en lote a portada y MASTER: solo para beats que salen; el resto se decide en sharedMedia.issueSharedAccessMany (que vuelve a
//    pasar por decideAccess con la puerta PROFILE). El dueño no entra por aquí.
// Lo que usa de shared-media.js:
//   sharedMedia.issueSharedAccessMany({ viewerId, ownerId, items: [{ beatId, slotKey }] /* ≤48, MASTER ≤2 */, doorToken: null })
//     → [{ beatId, slotKey, access: AccessDto | null }]   (en el mismo orden)
// Sin red ni Telegram.

const { CatalogAuthorityError } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { sharedTx } = require('./library-tx');
const { BEAT_TAGS } = require('./beat-projection');
const { FOLDER_ID_RE } = require('./list-request');
const { likePattern } = require('./list-sql');
const { TAG_MAX } = require('./metadata-rules');
const { normalizeHandle, isReserved } = require('./handle-rules');
const { resolveHandle } = require('./profiles');
const { publicBeatSql, publicFolderSql, visibleProfileSql } = require('./public-visibility');

// COVERS: candidatas; el cliente elige 3 al azar
const LIMITS = Object.freeze({ PAGE: 60, PAGE_MAX: 120, ACCESS_MAX: 48, MASTER_MAX: 2, TAGS: 30, COVERS: 12 });
const ACCESS_SLOTS = new Set(['ARTWORK', 'MASTER']);
const BEAT_ID_MAX = 256;
const KEY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

// Una sola respuesta para toda negativa: «no existe», «sin perfil», «retirado», «privado», «reservado».
const hidden = () => notFound('public content');
const cursorInvalid = (reason) => new CatalogQueryError('CURSOR_INVALID', 400, 'cursor is invalid', { reason });

// $1 = dueño, $2 = profile_id resuelto. Vacío si el perfil dejó de verse entre la resolución y la instantánea.
const PROFILE_SQL = `SELECT p.profile_id, p.handle, p.line, p.colors,
  (u.username_source = 'x' AND lower(u.username) = p.handle) AS x_verified,
  (SELECT count(*) FROM catalog_beat_sharing s
    JOIN catalog_beats b ON ${publicBeatSql('b', 's')}
    WHERE s.owner_user_id = p.user_id)::int AS public_beats,
  (SELECT count(*) FROM catalog_folders f
    WHERE f.user_id = p.user_id AND ${publicFolderSql('f')})::int AS public_folders
  FROM catalog_public_profiles p
  JOIN users u ON u.id = p.user_id
  WHERE p.user_id = $1 AND p.profile_id = $2 AND ${visibleProfileSql('p')}`;

// Beats que salen del dueño $1. El llamador añade condiciones con sus parámetros.
const BEATS_FROM = `FROM catalog_beat_sharing s JOIN catalog_beats b ON ${publicBeatSql('b', 's')} WHERE s.owner_user_id = $1`;
const BEAT_COLUMNS = `s.beat_id, b.name_display AS name, b.bpm_display AS bpm, b.key_display AS key, b.color, b.color2, ${BEAT_TAGS},
  (SELECT fv.revision::text FROM catalog_current_files cf
     JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
     WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND cf.slot_key = 'ARTWORK') AS artwork_revision,
  to_char(s.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_key`;
const BEAT_ORDER = 'ORDER BY s.published_at DESC, s.beat_id COLLATE "C" DESC';

// Carpetas que salen del dueño $1, con su recuento y hasta 3 portadas, solo de beats que salen.
const FOLDER_SQL = `SELECT f.folder_id, f.name,
  (SELECT count(*) ${BEATS_FROM.replace('$1', 'f.user_id')} AND s.folder_id = f.folder_id)::int AS beat_count,
  ARRAY(SELECT s.beat_id ${BEATS_FROM.replace('$1', 'f.user_id')} AND s.folder_id = f.folder_id ${BEAT_ORDER}
    LIMIT ${LIMITS.COVERS}) AS cover_beat_ids
  FROM catalog_folders f
  WHERE f.user_id = $1 AND ${publicFolderSql('f')}`;

const profileDto = (r) => ({
  handle: r.handle,
  line: r.line,
  colors: r.colors ? r.colors.split(',') : [],
  xVerified: r.x_verified === true,
  publicBeats: r.public_beats,
  publicFolders: r.public_folders,
});
// Sin estrellas: son personales (decisión del propietario, 2026-12-19); ninguna vista pública las ve.
const beatDto = (r, handle) => ({
  beatId: r.beat_id,
  name: r.name,
  bpm: r.bpm,
  key: r.key,
  tags: r.tags || [],
  color: r.color,
  color2: r.color2,
  artwork: r.artwork_revision ? { revision: r.artwork_revision } : null,
  publishedOn: r.published_key.slice(0, 10),
  price: null, // el precio llega aparte, de la tienda
  owner: { handle },
});
const folderDto = (r) => ({ folderId: r.folder_id, name: r.name, beatCount: r.beat_count, coverBeatIds: r.cover_beat_ids || [] });

function limitOf(raw) {
  if (raw === undefined || raw === null || raw === '') return LIMITS.PAGE;
  const n = typeof raw === 'number' ? raw : /^[0-9]{1,4}$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > LIMITS.PAGE_MAX) throw inputInvalid('LIMIT', { max: LIMITS.PAGE_MAX });
  return n;
}
// Tag exacto por su normKey (la de la proyección: trim + minúsculas).
function tagOf(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!t || t.length > TAG_MAX) throw inputInvalid('TAG', { max: TAG_MAX });
  return t;
}
// Búsqueda del visitante (q): como la galería, trim + minúsculas; vacío no filtra. Un perfil público es pequeño: el predicado por campos basta.
const Q_MAX = 100;
function qOf(raw) {
  if (raw === undefined || raw === null) return null;
  const q = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!q) return null;
  if ([...q].length > Q_MAX) throw inputInvalid('QUERY_TOO_LARGE', { max: Q_MAX });
  return q;
}
const isBeatId = (v) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v, 'utf8') <= BEAT_ID_MAX;
function beatIdOf(raw) {
  if (!isBeatId(raw)) throw inputInvalid('BEAT_ID');
  return raw;
}
function folderIdOf(raw) {
  if (typeof raw !== 'string' || !FOLDER_ID_RE.test(raw)) throw inputInvalid('FOLDER');
  return raw;
}
function accessItemsOf(raw) {
  const bad = () => inputInvalid('ITEMS', { max: LIMITS.ACCESS_MAX, masterMax: LIMITS.MASTER_MAX, slots: [...ACCESS_SLOTS] });
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > LIMITS.ACCESS_MAX) throw bad();
  const seen = new Set();
  for (const it of raw) {
    if (!it || !isBeatId(it.beatId) || !ACCESS_SLOTS.has(it.slotKey)) throw bad();
    const key = `${it.slotKey}\u0000${it.beatId}`;
    if (seen.has(key)) throw bad();
    seen.add(key);
  }
  if (raw.filter((it) => it.slotKey === 'MASTER').length > LIMITS.MASTER_MAX) throw bad();
  return raw.map(({ beatId, slotKey }) => ({ beatId, slotKey }));
}

// looks (con BEATGALER_LOOKS_ENABLED): { looksInTx, hasInTx }. El perfil lleva la foto del dueño (look: {layers} | null) y, como nada
// sale en público sin «Create profile» (decisión del dueño, 19-dic), el perfil de quien aún no la creó responde el mismo 404. null: como antes.
// store: true con la tienda encendida; el perfil lo anuncia (capabilities.store) para que la página pública pida precios.
function createPublicGallery({ pool, libraryTx, sharedMedia, cursorSigner, looks = null, planTagOf = null, store = false } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createPublicGallery requires the pool');
  if (!libraryTx || typeof libraryTx.read !== 'function') throw new Error('createPublicGallery requires the library transaction');
  if (!sharedMedia || typeof sharedMedia.issueSharedAccessMany !== 'function')
    throw new Error('createPublicGallery requires sharedMedia.issueSharedAccessMany');
  if (!cursorSigner || typeof cursorSigner.sign !== 'function' || typeof cursorSigner.verify !== 'function')
    throw new Error('createPublicGallery requires the cursor signer');

  // Perfil visible por su @ → fn({ client, uid, profile }) en la instantánea del dueño. Toda negativa → el mismo 404.
  async function open(handle, fn) {
    const h = normalizeHandle(handle);
    if (!h || isReserved(h)) throw hidden();
    const who = await sharedTx(pool, 'public-gallery', (client) => resolveHandle(client, h));
    if (!who) throw hidden();
    let out;
    try {
      out = await libraryTx.read(who.ownerId, async ({ client, uid }) => {
        const profile = (await client.query(PROFILE_SQL, [uid, who.profileId])).rows[0];
        if (!profile || (looks && !(await looks.hasInTx(client, uid)))) return null;
        return { value: await fn({ client, uid, profile }) };
      });
    } catch (error) {
      // Lo que diga de la biblioteca del dueño (sin aprovisionar, a reiniciar, en cuarentena) tampoco se distingue de «no existe».
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) throw hidden();
      throw error;
    }
    if (!out) throw hidden();
    return out.value;
  }

  // ---------- cursores ----------
  // Se verifica la firma antes de abrir nada; el perfil y la petición, dentro (con el perfil resuelto).
  function readCursor(token, kind) {
    if (token === undefined || token === null || token === '') return null;
    const { payload } = cursorSigner.verify(token);
    if (payload.kind !== kind) throw cursorInvalid('KIND');
    if (
      !Array.isArray(payload.b) ||
      payload.b.length !== 2 ||
      typeof payload.b[0] !== 'string' ||
      !KEY_RE.test(payload.b[0]) ||
      !isBeatId(payload.b[1])
    )
      throw cursorInvalid('BOUNDARY');
    return payload;
  }
  function checkCursor(payload, request) {
    if (!payload) return null;
    for (const k of ['p', 'f', 't', 'q', 'limit'])
      if ((payload[k] ?? null) !== (request[k] ?? null)) throw cursorInvalid('REQUEST_MISMATCH');
    return payload.b;
  }
  const signNext = (kind, request, last) =>
    cursorSigner.sign({
      kind,
      p: request.p,
      limit: request.limit,
      b: [last.published_key, last.beat_id],
      ...(request.f ? { f: request.f } : {}),
      ...(request.t ? { t: request.t } : {}),
      ...(request.q ? { q: request.q } : {}),
    });

  // Página de beats que salen: `where` con sus parámetros desde $2; el keyset va detrás.
  async function page(client, uid, { kind, request, where, params, boundary, handle }) {
    const p = [uid, ...params];
    let keyset = '';
    if (boundary) {
      p.push(boundary[0], boundary[1]);
      const k = p.length - 1;
      keyset = ` AND (s.published_at < $${k}::timestamptz OR (s.published_at = $${k}::timestamptz AND s.beat_id COLLATE "C" < $${k + 1}::text COLLATE "C"))`;
    }
    const rows = (
      await client.query(
        `SELECT ${BEAT_COLUMNS} ${BEATS_FROM} ${where}${keyset} ${BEAT_ORDER}
          LIMIT ${request.limit + 1}`,
        p,
      )
    ).rows;
    const items = rows.slice(0, request.limit);
    return {
      items: items.map((r) => beatDto(r, handle)),
      nextCursor: rows.length > request.limit ? signNext(kind, request, items[items.length - 1]) : null,
    };
  }

  // ---------- GET /public/profiles/:handle ----------
  async function profile({ handle, viewerId = null } = {}) {
    const { ownerId, ...body } = await open(handle, async ({ client, uid, profile: r }) => ({
      ownerId: uid,
      profile: { ...profileDto(r), ...(looks && { look: (await looks.looksInTx(client, [uid]))[uid] ?? null }) },
      viewer: { isOwner: viewerId !== null && viewerId === uid },
      ...(store && { capabilities: { store: true } }),
    }));
    // El plan del dueño ({label, betaTester}: solo su nombre, nada de pagos), leído ya fuera de la instantánea del catálogo.
    if (planTagOf) body.profile.plan = await planTagOf(ownerId);
    return body;
  }

  // ---------- GET /public/profiles/:handle/beats?cursor&limit&tag&q ----------
  // Sin tag ni q: los sueltos (fuera de toda carpeta). Con tag: todos los que salen con ese tag. Con q (el buscador del perfil): todos
  // los que salen, también los de carpetas, cuyo nombre, tonalidad, BPM o algún tag contiene q.
  async function beats({ handle, cursor, limit, tag, q } = {}) {
    const lim = limitOf(limit);
    const t = tagOf(tag);
    const query = qOf(q);
    const payload = readCursor(cursor, 'pub-beats');
    return open(handle, async ({ client, uid, profile: r }) => {
      const request = { p: r.profile_id, t, q: query, limit: lim };
      const boundary = checkCursor(payload, request);
      const parts = [];
      const params = [];
      if (t !== null) {
        params.push(t);
        parts.push(
          `AND EXISTS (SELECT 1 FROM catalog_beat_tags t
            WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id
              AND t.norm_key = $${params.length + 1})`,
        );
      }
      if (query !== null) {
        params.push(likePattern(query));
        const n = `$${params.length + 1}`;
        parts.push(`AND (b.name_search COLLATE "C" LIKE ${n} ESCAPE '\\' OR b.key_search COLLATE "C" LIKE ${n} ESCAPE '\\'
          OR b.bpm_display COLLATE "C" LIKE ${n} ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM catalog_beat_tags t
            WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id
              AND t.search_key COLLATE "C" LIKE ${n} ESCAPE '\\'))`);
      }
      const where = parts.length ? parts.join(' ') : 'AND s.folder_id IS NULL';
      return page(client, uid, { kind: 'pub-beats', request, where, params, boundary, handle: r.handle });
    });
  }

  // ---------- GET /public/profiles/:handle/beats/:beatId ----------
  async function beat({ handle, beatId } = {}) {
    const id = beatIdOf(beatId);
    return open(handle, async ({ client, uid, profile: r }) => {
      const row = (await client.query(`SELECT ${BEAT_COLUMNS} ${BEATS_FROM} AND s.beat_id = $2`, [uid, id])).rows[0];
      if (!row) throw hidden();
      return { beat: beatDto(row, r.handle) };
    });
  }

  // ---------- GET /public/profiles/:handle/tags ----------
  // Los 30 tags más usados entre los beats que salen (también los de carpetas), con su recuento. label: una etiqueta estable del grupo.
  async function tags({ handle } = {}) {
    return open(handle, async ({ client, uid }) => {
      const rows = (
        await client.query(
          `SELECT min(t.label COLLATE "C") AS label, count(DISTINCT t.beat_id)::int AS count
            FROM catalog_beat_tags t JOIN (SELECT b.user_id, b.generation_id, b.beat_id ${BEATS_FROM}) pub
              ON t.user_id = pub.user_id AND t.generation_id = pub.generation_id AND t.beat_id = pub.beat_id
            GROUP BY t.norm_key ORDER BY count(DISTINCT t.beat_id) DESC, t.norm_key COLLATE "C" LIMIT ${LIMITS.TAGS}`,
          [uid],
        )
      ).rows;
      return { tags: rows.map((x) => ({ label: x.label, count: x.count })) };
    });
  }

  // ---------- GET /public/profiles/:handle/folders ----------
  // Como mucho 200 carpetas (folders.LIMITS.FOLDERS_MAX): una lectura, de la más nueva a la más vieja. nextCursor siempre null.
  async function folders({ handle } = {}) {
    return open(handle, async ({ client, uid }) => {
      const rows = (await client.query(`${FOLDER_SQL} ORDER BY f.created_at DESC, f.folder_id DESC`, [uid])).rows;
      return { items: rows.map(folderDto), nextCursor: null };
    });
  }

  // ---------- GET /public/profiles/:handle/folders/:folderId ----------
  async function folder({ handle, folderId } = {}) {
    const id = folderIdOf(folderId);
    return open(handle, async ({ client, uid }) => {
      const row = (await client.query(`${FOLDER_SQL} AND f.folder_id = $2`, [uid, id])).rows[0];
      if (!row) throw hidden();
      return { folder: folderDto(row) };
    });
  }

  // ---------- GET /public/profiles/:handle/folders/:folderId/beats?cursor&limit ----------
  async function folderBeats({ handle, folderId, cursor, limit } = {}) {
    const id = folderIdOf(folderId);
    const lim = limitOf(limit);
    const payload = readCursor(cursor, 'pub-folder-beats');
    return open(handle, async ({ client, uid, profile: r }) => {
      const request = { p: r.profile_id, f: id, limit: lim };
      const boundary = checkCursor(payload, request);
      const visible = (
        await client.query(
          `SELECT 1
            FROM catalog_folders f
            WHERE f.user_id = $1 AND f.folder_id = $2 AND ${publicFolderSql('f')}`,
          [uid, id],
        )
      ).rows.length;
      if (!visible) throw hidden();
      return page(client, uid, {
        kind: 'pub-folder-beats',
        request,
        where: 'AND s.folder_id = $2',
        params: [id],
        boundary,
        handle: r.handle,
      });
    });
  }

  // ---------- POST /public/profiles/:handle/access {items} ----------
  // → { items: [{ beatId, slotKey, access | null }] } en el orden pedido. Un beat que no sale → access null, sin llegar a sharedMedia.
  async function access({ handle, viewerId = null, items } = {}) {
    const wanted = accessItemsOf(items);
    const { ownerId, allowed } = await open(handle, async ({ client, uid }) => {
      if (viewerId !== null && viewerId === uid) throw hidden(); // el dueño usa su propio acceso
      const ids = [...new Set(wanted.map((it) => it.beatId))];
      const rows = (await client.query(`SELECT s.beat_id ${BEATS_FROM} AND s.beat_id = ANY($2::text[])`, [uid, ids])).rows;
      return { ownerId: uid, allowed: new Set(rows.map((x) => x.beat_id)) };
    });
    const granted = wanted.filter((it) => allowed.has(it.beatId));
    const issued = granted.length ? await sharedMedia.issueSharedAccessMany({ viewerId, ownerId, items: granted, doorToken: null }) : [];
    const byKey = new Map(issued.map((x) => [`${x.slotKey}\u0000${x.beatId}`, x.access ?? null]));
    return {
      items: wanted.map((it) => ({ beatId: it.beatId, slotKey: it.slotKey, access: byKey.get(`${it.slotKey}\u0000${it.beatId}`) ?? null })),
    };
  }

  function visitorDoor({ handle, viewerId }) {
    return open(handle, async ({ client, uid, profile }) => {
      if (uid === viewerId || profile.public_beats === 0) throw hidden();
      const { rows } = await client.query(
        `SELECT d.door_id FROM catalog_public_profiles p
          JOIN access_doors d ON d.owner_user_id = p.user_id AND d.door_id = p.profile_door_id
          WHERE p.user_id = $1 AND p.profile_id = $2 AND d.kind = 'PROFILE' AND d.state = 'ACTIVE'
            AND (d.starts_at IS NULL OR d.starts_at <= now()) AND (d.expires_at IS NULL OR d.expires_at > now())`,
        [uid, profile.profile_id],
      );
      if (!rows.length) throw hidden();
      return rows[0].door_id;
    });
  }

  return Object.freeze({ visitorDoor, profile, beats, beat, tags, folders, folder, folderBeats, access });
}

module.exports = { createPublicGallery, LIMITS };
