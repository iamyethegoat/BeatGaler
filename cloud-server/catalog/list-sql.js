'use strict';
// SQL de las listas: filtros, búsqueda, tuplas de orden y fronteras del keyset, también las de la galería mixta.

const { CatalogQueryError } = require('./cursor');
const { SEARCH_TEXT_SEP } = require('./beat-projection');

const NAME_COLLATION = 'catalog_name_icu_und_v1';
// ---------- tuplas de orden (C12 §4.3): todas ASC para comparar filas; rating como 255 - rating_display ----------
const TUPLES = Object.freeze({
  manual: ['b.manual_rank', 'b.beat_id COLLATE "C"'],
  rating: ['(255 - b.rating_display)', 'b.manual_rank', 'b.beat_id COLLATE "C"'],
  name: [`b.name_display COLLATE ${NAME_COLLATION}`, 'b.manual_rank', 'b.beat_id COLLATE "C"'],
  bpm: ['b.bpm_sort_class', '(coalesce(b.bpm_sort, 0::float8))', 'b.manual_rank', 'b.beat_id COLLATE "C"'],
});
const TUPLE_CASTS = Object.freeze({
  manual: ['numeric', 'text'],
  rating: ['int', 'numeric', 'text'],
  name: ['text', 'numeric', 'text'],
  bpm: ['int', 'float8', 'numeric', 'text'],
});
// Columnas de la tupla como texto (para el cursor): roundtrip exacto (numeric/float8 vía text).
const TUPLE_TEXT = Object.freeze({
  manual: ['b.manual_rank::text', 'b.beat_id'],
  rating: ['(255 - b.rating_display)::text', 'b.manual_rank::text', 'b.beat_id'],
  name: ['b.name_display', 'b.manual_rank::text', 'b.beat_id'],
  bpm: ['b.bpm_sort_class::text', '(coalesce(b.bpm_sort, 0::float8))::text', 'b.manual_rank::text', 'b.beat_id'],
});

// ---------- SQL ----------
function likePattern(q) {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
// Modo de búsqueda de q (ya canónico). FIELDS: contiene el separador de search_text (predicado por campos). GRAMS: 1-2 caracteres (code points).
// TRGM: 3+ caracteres con al menos un trozo de 3 caracteres alfanuméricos consecutivos (garantiza >= 1 trigrama real para pg_trgm; si el
// ctype de la base no los considerara alfanuméricos solo se pierde velocidad, nunca exactitud). SCAN: el resto.
function searchMode(q) {
  if (q.includes(SEARCH_TEXT_SEP)) return 'FIELDS';
  let n = 0;
  for (const _ of q) {
    if (++n > 2) break;
  }
  if (n <= 2) return 'GRAMS';
  return /[\p{L}\p{N}]{3}/u.test(q) ? 'TRGM' : 'SCAN';
}
// 0039: umbral de frecuencia (beats de la biblioteca/estado que contienen el grama) por debajo del cual el GIN de gramas gana al recorrido
// ordenado con LIMIT; por encima, el recorrido ordenado encuentra la página tras leer ~LIMIT/densidad filas (medido a 1M: 'mi' 59k beats 2,7 ms
// ordenado vs 257 ms GIN). El contador solo elige camino y responde el COUNT: ambos caminos devuelven exactamente las mismas filas.
const GRAM_GIN_MAX = 5000;
// Resuelve el modo efectivo de q dentro de la transacción de lectura. Devuelve { mode, n } (n = contador exacto solo si es utilizable).
async function planSearch(client, uid, gen, state, q) {
  const mode = searchMode(q);
  if (mode !== 'GRAMS') return { mode, n: null };
  const r = await client.query(
    `SELECT (SELECT beat_count::text FROM catalog_search_gram_counts
      WHERE user_id = $1 AND generation_id = $2 AND state = $3 AND gram = $4) AS n,
      EXISTS (SELECT 1 FROM catalog_beats
        WHERE user_id = $1 AND generation_id = $2 AND state = $3 AND search_text IS NULL) AS unprojected`,
    [uid, gen, state, q],
  );
  // filas sin proyectar (search_text NULL): el contador no las cubre -> predicado por campos, correcto aunque más lento
  if (r.rows[0].unprojected) return { mode: 'FIELDS', n: null };
  const n = r.rows[0].n === null ? 0 : Number(r.rows[0].n);
  return { mode: n <= GRAM_GIN_MAX ? 'GRAMS' : 'SCAN', n };
}
// Predicado de filtros sobre el alias b. Devuelve {sql, params} añadiendo a params. `mode` (de planSearch) fija el camino de q.
// GRAMS solo es válido tras planSearch (garantiza que no hay filas sin proyectar y que el contador es bajo): sin plan se usa el predicado por campos.
function filterSql(f, params, mode = f.q ? (searchMode(f.q) === 'GRAMS' ? 'FIELDS' : searchMode(f.q)) : null) {
  const parts = [];
  if (f.q) {
    // GRAMS puro no usa el patrón LIKE; un parámetro sin referencia haría fallar el tipado de PostgreSQL.
    let p = null;
    if (mode !== 'GRAMS') {
      params.push(likePattern(f.q));
      p = `$${params.length}`;
    }
    let g = null;
    if (mode === 'GRAMS' || mode === 'GRAMS_SAFE') {
      params.push(f.q);
      g = `$${params.length}`;
    }
    const byFields = `(b.name_search COLLATE "C" LIKE ${p} ESCAPE '\\' OR b.key_search COLLATE "C" LIKE ${p} ESCAPE '\\'
      OR b.bpm_display COLLATE "C" LIKE ${p} ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM catalog_beat_tags t
        WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id
          AND t.search_key COLLATE "C" LIKE ${p} ESCAPE '\\'))`;
    // 0037: un único LIKE sobre search_text (name_search ␟ key_search ␟ bpm_display ␟ search_key de los tags) cuando existe; es equivalente
    // porque un q sin ␟ no puede cruzar el separador. Si q contiene ␟, o la fila aún no tiene search_text (NULL), se usa el predicado por
    // campos (el subplan hashed sobre catalog_beat_tags solo se construye si alguna fila lo evalúa). SEARCH_PROFILE no cambia.
    // 0038: el predicado sobre search_text elige el índice de forma DETERMINISTA (el planner no sabe que un LIKE sin trigramas obliga a
    // recorrer todo el GIN y lo elige igualmente): GRAMS = 1-2 caracteres vía GIN de 1/2-gramas por campo (equivalencia exacta con el LIKE);
    // TRGM = GIN pg_trgm; SCAN = LIKE que ningún índice puede usar (`|| ''`), para q de 3+ caracteres sin ningún trozo alfanumérico de 3.
    // Subselect (hashed SubPlan, se ejecuta una vez por el GIN): la función de gramas es cara y, como filtro de fila del recorrido ordenado,
    // costó 0,13 ms/fila (zq a 20k filas > 1 s). $1/$2/$3 = user/generación/estado en todos los llamadores de filterSql.
    const gramsSql =
      g &&
      `b.beat_id IN (SELECT s.beat_id FROM catalog_beats s
        WHERE s.user_id = $1 AND s.generation_id = $2 AND s.state = $3
          AND catalog_search_grams(s.search_text) @> ARRAY[${g}::text])`;
    const onText = {
      GRAMS: gramsSql,
      // con el OR de filas NULL: para transacciones READ COMMITTED (query sets) donde planSearch y la consulta no comparten snapshot
      GRAMS_SAFE: gramsSql,
      TRGM: `b.search_text COLLATE "C" LIKE ${p} ESCAPE '\\'`,
      SCAN: `(b.search_text || '') COLLATE "C" LIKE ${p} ESCAPE '\\'`,
    }[mode];
    // GRAMS va SIN el OR de filas NULL (planSearch ya garantizó que no existen): con el OR el planner no puede convertir el IN en semi-join y
    // recorre todo el índice ordenado filtrando por el SubPlan (zq a 1M: 19 ms sin OR, 880 ms con OR).
    parts.push(
      mode === 'FIELDS'
        ? byFields
        : mode === 'GRAMS'
          ? onText
          : `((b.search_text IS NOT NULL AND ${onText}) OR (b.search_text IS NULL AND ${byFields}))`,
    );
  }
  if (f.includeTags.length) {
    params.push(f.includeTags);
    const p = `$${params.length}`;
    if (f.includeMode === 'all')
      parts.push(
        `(SELECT count(DISTINCT t.label) FROM catalog_beat_tags t
          WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id
            AND t.label = ANY(${p}::text[])) = ${f.includeTags.length}`,
      );
    else
      parts.push(
        `EXISTS (SELECT 1 FROM catalog_beat_tags t
          WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id
            AND t.label = ANY(${p}::text[]))`,
      );
  }
  if (f.excludeTags.length) {
    params.push(f.excludeTags);
    const p = `$${params.length}`;
    parts.push(
      `NOT EXISTS (SELECT 1 FROM catalog_beat_tags t
        WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id
          AND t.label = ANY(${p}::text[]))`,
    );
  }
  // Ola 4: la fila de compartir del beat (sin fila: suelto y PRIVATE). La carpeta usa su índice parcial (dueño, carpeta).
  const sharing = (cond) =>
    `EXISTS (SELECT 1 FROM catalog_beat_sharing s WHERE s.owner_user_id = b.user_id AND s.beat_id = b.beat_id AND ${cond})`;
  if (f.folder) {
    params.push(f.folder);
    parts.push(
      `b.beat_id IN (SELECT s.beat_id FROM catalog_beat_sharing s WHERE s.owner_user_id = $1 AND s.folder_id = $${params.length})`,
    );
  }
  if (f.loose) parts.push(`NOT ${sharing('s.folder_id IS NOT NULL')}`);
  if (f.visibility) parts.push(`${f.visibility === 'PRIVATE' ? 'NOT ' : ''}${sharing("s.privacy = 'PUBLIC'")}`);
  return parts.length ? ' AND ' + parts.join(' AND ') : '';
}
function tupleRow(sort) {
  return `ROW(${TUPLES[sort].join(', ')})`;
}
function boundaryRefs(sort, params, tuple) {
  const casts = TUPLE_CASTS[sort];
  if (!Array.isArray(tuple) || tuple.length !== casts.length || tuple.some((v) => typeof v !== 'string'))
    throw new CatalogQueryError('CURSOR_INVALID', 400, 'cursor is invalid', { reason: 'BOUNDARY_SHAPE' });
  return tuple.map((v, i) => {
    params.push(v);
    // El último valor es el id del beat, en orden de bytes; cualquier otro texto, en el orden de los nombres.
    const collate = casts[i] === 'text' ? ` COLLATE ${i === casts.length - 1 ? '"C"' : NAME_COLLATION}` : '';
    return `$${params.length}::${casts[i]}${collate}`;
  });
}
function boundaryRow(sort, params, tuple) {
  return `ROW(${boundaryRefs(sort, params, tuple).join(', ')})`;
}
function orderBy(sort, desc) {
  return TUPLES[sort].map((c) => `${c}${desc ? ' DESC' : ''}`).join(', ');
}
function tupleOf(row, sort) {
  return TUPLE_TEXT[sort].map((_, i) => row[`k${i}`]);
}
function tupleSelect(sort) {
  return TUPLE_TEXT[sort].map((c, i) => `${c} AS k${i}`).join(', ');
}

// ---------- Ola 6 · galería mixta: la tupla de una fila compartida y la unión de las dos ramas ----------
// Una fila compartida ordena con la misma tupla que las mías: en el conjunto compartido (cowork-gallery.sharedSetSql) rating_display es MI
// puntuación personal del beat (0094), nunca la del dueño. El desempate final es el dueño (COLLATE "C"), así (tupla, dueño) es un orden
// total estricto entre bibliotecas y los cursores no repiten ni saltan filas. MIX_CURSOR marca la tupla: un cursor mixto de antes de las
// estrellas personales (mix: true, lo compartido como 255) es viejo (409 CURSOR_STALE), no inválido.
const MIX_CURSOR = 2;
const OWNER_KEY = 'COLLATE "C"';
const collationOf = (expr) => {
  const m = / COLLATE (\S+)$/.exec(expr);
  return m ? ` COLLATE ${m[1]}` : '';
};
// Columnas de una rama: claves de la fila, del permiso, de orden tipadas (s*) y de cursor (k*).
function branchKeys(sort) {
  return `${TUPLES[sort].map((c, i) => `${c} AS s${i}`).join(', ')}, ${TUPLE_TEXT[sort].map((c, i) => `${c} AS k${i}`).join(', ')}`;
}
function unionOrder(alias, sort, desc) {
  const d = desc ? ' DESC' : '';
  return [...TUPLES[sort].map((c, i) => `${alias}.s${i}${collationOf(c)}${d}`), `${alias}.ko ${OWNER_KEY}${d}`].join(', ');
}
// (tupla, uid) OP (frontera, dueño) en la rama de mis beats, donde el dueño es constante: se reduce a la tupla sola con el operador
// ajustado y conserva el índice ordenado de siempre.
function ownOperator(after, inclusive, uid, boundaryOwner) {
  const c = Math.sign(Buffer.compare(Buffer.from(uid, 'utf8'), Buffer.from(boundaryOwner, 'utf8')));
  if (after) return (inclusive ? c >= 0 : c > 0) ? '>=' : '>';
  return (inclusive ? c <= 0 : c < 0) ? '<=' : '<';
}
const sharedSearchMode = (q) => (!q ? null : searchMode(q) === 'FIELDS' ? 'FIELDS' : 'TRGM');

module.exports = {
  NAME_COLLATION,
  TUPLES,
  TUPLE_TEXT,
  likePattern,
  searchMode,
  GRAM_GIN_MAX,
  planSearch,
  filterSql,
  tupleRow,
  boundaryRefs,
  boundaryRow,
  orderBy,
  tupleOf,
  tupleSelect,
  MIX_CURSOR,
  OWNER_KEY,
  branchKeys,
  unionOrder,
  ownOperator,
  sharedSearchMode,
};
