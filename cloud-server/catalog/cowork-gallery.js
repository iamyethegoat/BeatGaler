'use strict';
// Ola 6 · galería mixta (decisión del propietario, 19-dic-2026): los beats que un amigo me compartió por un permiso Cowork ACTIVE aparecen
// mezclados con los míos en GET /beats (misma lista, orden, búsqueda y tags) y cuentan en las facetas; `shared=only` deja solo esos y la
// pseudo-faceta SHARED da cuántos son. Solo con Cowork encendido (cowork-access.enabled); apagado, queries.js no llama a nada de aquí.
//  - El alcance es el de cowork-access.guestScopeSql (el mismo predicado que autoriza el permiso) más el plan vigente del dueño, que se
//    resuelve antes de la transacción (resolveAccess, igual que cowork-reads) y entra como lista de dueños.
//  - Un beat compartido nunca lleva mi puntuación ni la del dueño (rating null; en el orden por puntuación cuenta como sin puntuar), ni
//    el punto de compartido del dueño, ni es una copia; no ocupa cuota (los contadores de mi biblioteca no lo ven).
//  - Todo en SQL, por keyset: cada rama (mis beats por su índice ordenado; los compartidos, acotados por los permisos) da como mucho
//    LIMIT+1 claves y la unión elige la página. Nunca se cargan bibliotecas en memoria.

const { guestScopeSql, sharedBeatJoinSql } = require('./cowork-access');
const { publicProfileSql } = require('./public-visibility');

const SHARED_KEY = 'SHARED';

// Dueños con permisos ACTIVE hacia mí y plan vigente. Un plan que no se puede resolver deja fuera sus beats (falla cerrado).
async function sharedOwners(pool, guestId, resolveAccess) {
  const { rows } = await pool.query("SELECT DISTINCT user_id FROM catalog_cowork WHERE guest_id = $1 AND state = 'ACTIVE' ORDER BY 1", [guestId]);
  const allowed = await Promise.all(rows.map((r) => Promise.resolve().then(() => resolveAccess(r.user_id)).then(Boolean, () => false)));
  return rows.filter((_, i) => allowed[i]).map((r) => r.user_id);
}

// FROM de los beats compartidos conmigo ($1 = yo; `owners` = referencia al parámetro text[]). Alias: sh (permiso) y b (beat del dueño).
const sharedFromSql = (owners) => `FROM (${guestScopeSql('$1', owners)}) sh ${sharedBeatJoinSql}`;

// El conjunto compartido (CTE MATERIALIZED, base de la página y de totalShared): el permiso de cada fila y las columnas del beat que leen
// el orden y los filtros, con sus nombres de catalog_beats, para usar el CTE con alias b sin volver a la tabla.
const SHARED_SET_COLUMNS = ['user_id', 'generation_id', 'beat_id', 'rating_display', 'manual_rank', 'name_display', 'bpm_sort_class', 'bpm_sort',
  'name_search', 'key_search', 'bpm_display', 'search_text'];
const sharedSetSql = (owners) => `SELECT sh.grant_id, sh.grant_version, sh.era, sh.epoch, ${SHARED_SET_COLUMNS.map((c) => `b.${c}`).join(', ')} ${sharedFromSql(owners)}`;

// Ficha pública del dueño: el handle de su perfil público si lo es, si no su nombre de usuario (como social-profiles.loadUserCards).
// Nunca correo ni datos privados. No hay avatar en el servidor.
const OWNER_CARD_SQL = `CASE WHEN pick.grant_id IS NULL THEN NULL ELSE json_build_object('userId', ou.id,
    'handle', coalesce(op.handle, ou.username), 'displayName', coalesce(op.handle, ou.username)) END AS owner_card`;
const OWNER_JOIN_SQL = `LEFT JOIN users ou ON pick.grant_id IS NOT NULL AND ou.id = pick.ko
  LEFT JOIN catalog_public_profiles op ON op.user_id = ou.id AND ${publicProfileSql('op')}`;

// Lo que el cable añade en modo mixto: owner y grant null en lo mío; en lo compartido, la ficha del dueño y lo que piden sus ediciones
// (grantId y grantVersion en el cuerpo, era y época de SU biblioteca en las cabeceras, version del beat en If-Match).
function decorate(dto, row) {
  if (!row.grant_id) return { ...dto, owner: null, grant: null };
  return { ...dto, rating: null, shared: false, copy: null, owner: row.owner_card,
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

module.exports = { SHARED_KEY, sharedOwners, sharedFromSql, sharedSetSql, OWNER_CARD_SQL, OWNER_JOIN_SQL, decorate, mergedFacetsSql, sharedFacetDto };
