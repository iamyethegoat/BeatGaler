'use strict';
// Ola 6 · galería mixta (decisión del propietario, 19-dic-2026): los beats que un amigo me compartió por un permiso Cowork ACTIVE aparecen
// mezclados con los míos en GET /beats (misma lista, orden, búsqueda y tags) y cuentan en las facetas; `shared=only` deja solo esos y la
// pseudo-faceta SHARED da cuántos son. Solo con Cowork encendido (cowork-access.enabled); apagado, queries.js no llama a nada de aquí.
//  - El alcance es el de cowork-access.guestScopeSql (el mismo predicado que autoriza el permiso) más el plan vigente del dueño, que se
//    resuelve antes de la transacción (resolveAccess, igual que cowork-reads) y entra como lista de dueños.
//  - Un beat compartido nunca lleva la puntuación del dueño: lleva la MÍA, personal (0094, cowork-ratings; 0 sin estrellas), y por ella
//    ordena sort=rating. Tampoco el punto de compartido del dueño, ni es una copia; no ocupa cuota (los contadores de mi biblioteca no lo ven).
//  - Todo en SQL, por keyset: cada rama (mis beats por su índice ordenado; los compartidos, acotados por los permisos) da como mucho
//    LIMIT+1 claves y la unión elige la página. Nunca se cargan bibliotecas en memoria.

const { guestGrantsSql, guestScopeSql, sharedBeatJoinSql, availableBeat, availableFolder } = require('./cowork-access');
const { publicProfileSql } = require('./public-visibility');
const { myRatingSql } = require('./cowork-ratings');

const SHARED_KEY = 'SHARED';

// Dueños con permisos ACTIVE hacia mí y plan vigente. Un plan que no se puede resolver deja fuera sus beats (falla cerrado).
async function sharedOwners(pool, guestId, resolveAccess) {
  const { rows } = await pool.query("SELECT DISTINCT user_id FROM catalog_cowork WHERE guest_id = $1 AND state = 'ACTIVE' ORDER BY 1", [guestId]);
  const allowed = await Promise.all(rows.map((r) => Promise.resolve().then(() => resolveAccess(r.user_id)).then(Boolean, () => false)));
  return rows.filter((_, i) => allowed[i]).map((r) => r.user_id);
}

// FROM de los beats compartidos conmigo ($1 = yo; `owners` = referencia al parámetro text[]; `grant`, si se da, la de un solo permiso:
// la carpeta compartida abierta). Alias: sh (permiso) y b (beat del dueño).
const sharedFromSql = (owners, grant = null) => `FROM (${guestScopeSql('$1', owners, grant)}) sh ${sharedBeatJoinSql}`;

// El conjunto compartido (CTE MATERIALIZED, base de la página y de totalShared): el permiso de cada fila y las columnas del beat que leen
// el orden y los filtros, con sus nombres de catalog_beats, para usar el CTE con alias b sin volver a la tabla. Su rating_display es MI
// puntuación personal del beat (0094; 0 sin estrellas), nunca la del dueño: así sort=rating ordena lo compartido por mis estrellas con la
// misma tupla que lo mío.
const SHARED_SET_COLUMNS = ['user_id', 'generation_id', 'beat_id', 'manual_rank', 'name_display', 'bpm_sort_class', 'bpm_sort',
  'name_search', 'key_search', 'bpm_display', 'search_text'];
const sharedSetSql = (owners, grant = null) => `SELECT sh.grant_id, sh.grant_version, sh.era, sh.epoch, ${SHARED_SET_COLUMNS.map((c) => `b.${c}`).join(', ')},
    ${myRatingSql('$1')} AS rating_display ${sharedFromSql(owners, grant)}`;

// Ficha pública del dueño: el handle de su perfil público si lo es, si no su nombre de usuario (como social-profiles.loadUserCards).
// Nunca correo ni datos privados. Sin foto: la de perfil (catalog_profile_images) no se sirve a nadie todavía («Coming soon»), así que la
// Web dibuja su inicial (ownerAvatar); cuando haya una foto o la silueta de la Ola 8 pública, entra aquí como un campo más.
const ownerCardSql = (ou, op) => `json_build_object('userId', ${ou}.id, 'handle', coalesce(${op}.handle, ${ou}.username), 'displayName', coalesce(${op}.handle, ${ou}.username))`;
const OWNER_CARD_SQL = `CASE WHEN pick.grant_id IS NULL THEN NULL ELSE ${ownerCardSql('ou', 'op')} END AS owner_card`;
const OWNER_JOIN_SQL = `LEFT JOIN users ou ON pick.grant_id IS NOT NULL AND ou.id = pick.ko
  LEFT JOIN catalog_public_profiles op ON op.user_id = ou.id AND ${publicProfileSql('op')}`;

// Lo que el cable añade en modo mixto: owner y grant null en lo mío; en lo compartido, la ficha del dueño y lo que piden sus ediciones
// (grantId y grantVersion en el cuerpo, era y época de SU biblioteca en las cabeceras, version del beat en If-Match).
function decorate(dto, row) {
  if (!row.grant_id) return { ...dto, owner: null, grant: null };
  return { ...dto, rating: Number(row.my_rating ?? 0), shared: false, copy: null, owner: row.owner_card,
    grant: { grantId: row.grant_id, grantVersion: row.grant_version, era: row.owner_era, epoch: row.owner_epoch } };
}

// Facetas mixtas (solo ACTIVE): mis contadores (catalog_facets) más los grupos de tags de los beats compartidos, por norm_key. Mi
// representante se conserva; una clave que solo viene de lo compartido toma el de menor (manual_rank, beat, dueño).
function mergedFacetsSql(owners) {
  return `WITH sh AS (
      SELECT g.norm_key, g.projection_version, count(*)::bigint AS n,
        (array_agg(g.label_at_first_position ORDER BY g.manual_rank, g.beat_id COLLATE "C", g.user_id COLLATE "C"))[1] AS rep_label,
        (array_agg(g.beat_id ORDER BY g.manual_rank, g.beat_id COLLATE "C", g.user_id COLLATE "C"))[1] AS rep_beat_id
      ${sharedFromSql(owners)}
      JOIN catalog_beat_tag_groups g ON g.user_id = b.user_id AND g.generation_id = b.generation_id AND g.beat_id = b.beat_id AND g.state = 'ACTIVE'
      GROUP BY g.norm_key, g.projection_version),
    mine AS (SELECT f.norm_key, f.projection_version, f.beat_count, f.rep_label, f.rep_beat_id FROM catalog_facets f
      WHERE f.user_id = $1 AND f.generation_id = $2 AND f.scope = $3 AND f.beat_count > 0),
    merged AS (SELECT coalesce(mine.norm_key, sh.norm_key) AS norm_key, coalesce(mine.beat_count, 0) + coalesce(sh.n, 0) AS beat_count,
        coalesce(mine.rep_label, sh.rep_label) AS rep_label, coalesce(mine.rep_beat_id, sh.rep_beat_id) AS rep_beat_id
      FROM mine FULL JOIN sh ON sh.norm_key = mine.norm_key AND sh.projection_version = mine.projection_version)`;
}

const sharedFacetDto = (count) => ({ key: SHARED_KEY, label: 'Shared', count, fixed: true });

// Ola 6 · carpetas compartidas conmigo (decisión del propietario, 19-dic-2026: solo se colabora en carpetas): cada permiso ACTIVE de
// carpeta, con lo que su tarjeta enseña junto a mis carpetas (nombre, cuántos beats, las tres primeras portadas en el orden del dueño, como
// folders.js) y la ficha pública del dueño. El alcance es el de guestGrantsSql y availableBeat (lo mismo que autoriza el permiso); una
// carpeta retenida por moderación no sale. $1 = yo, $2 = dueños con plan vigente (text[]). Como mucho SHARED_FOLDERS_MAX, por nombre.
const SHARED_FOLDERS_MAX = 200;
const SHARED_FOLDER_BEATS = `FROM catalog_beat_sharing s
    JOIN catalog_beats b ON b.user_id = s.owner_user_id AND b.generation_id = g.generation_id AND b.beat_id = s.beat_id AND ${availableBeat}
    WHERE s.owner_user_id = g.owner_id AND s.folder_id = g.grant_folder_id`;
const SHARED_FOLDERS_SQL = `SELECT g.grant_id::text AS grant_id, g.grant_version, g.owner_id, g.era, g.epoch, f.folder_id, f.name,
    (SELECT count(*) ${SHARED_FOLDER_BEATS})::int AS beat_count,
    (SELECT coalesce(json_agg(json_build_object('beatId', c.beat_id, 'artwork', c.artwork) ORDER BY c.manual_rank, c.beat_id COLLATE "C"), '[]'::json)
       FROM (SELECT b.beat_id, b.manual_rank,
               (SELECT json_build_object('fileId', cf.file_id, 'revision', fv.revision::text) FROM catalog_current_files cf
                  JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
                  WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND cf.slot_key = 'ARTWORK') AS artwork
             ${SHARED_FOLDER_BEATS} ORDER BY b.manual_rank, b.beat_id COLLATE "C" LIMIT 12) c) AS covers, -- candidatas: el cliente elige 3 al azar
    ${ownerCardSql('ou', 'op')} AS owner_card
  FROM (${guestGrantsSql('$1', '$2')}) g
  JOIN catalog_folders f ON f.user_id = g.owner_id AND f.folder_id = g.grant_folder_id AND ${availableFolder}
  JOIN users ou ON ou.id = g.owner_id
  LEFT JOIN catalog_public_profiles op ON op.user_id = ou.id AND ${publicProfileSql('op')}
  WHERE g.grant_folder_id IS NOT NULL
  ORDER BY f.name COLLATE "C", g.grant_id LIMIT ${SHARED_FOLDERS_MAX}`;
const sharedFolderDto = (r) => ({ grantId: r.grant_id, grantVersion: r.grant_version, ownerId: r.owner_id, era: r.era, epoch: r.epoch,
  folderId: r.folder_id, name: r.name, beatCount: r.beat_count, covers: Array.isArray(r.covers) ? r.covers : [], owner: r.owner_card });

// GET /cowork/folders → { items }. Sin dueños con plan vigente, ninguna consulta más.
async function listSharedFolders(pool, guestId, resolveAccess) {
  const owners = await sharedOwners(pool, guestId, resolveAccess);
  if (!owners.length) return { items: [] };
  return { items: (await pool.query(SHARED_FOLDERS_SQL, [guestId, owners])).rows.map(sharedFolderDto) };
}

module.exports = { SHARED_KEY, sharedOwners, sharedFromSql, sharedSetSql, OWNER_CARD_SQL, OWNER_JOIN_SQL, decorate, mergedFacetsSql, sharedFacetDto, listSharedFolders };
