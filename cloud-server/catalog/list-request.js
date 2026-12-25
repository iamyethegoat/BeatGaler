'use strict';
// La petición de una lista: límites, valores admitidos, lectura de la consulta y su huella (filterHash). Reglas puras, sin SQL.

const { canonicalJson, sha256Hex } = require('./authority');
const { inputInvalid } = require('./cursor');
const { validGrant } = require('./cowork-access');
const { STATEMENT_TIMEOUT_MS, API_TIMEOUT_MS } = require('./library-tx');

const LIMIT_DEFAULT = 100;
const LIMIT_MAX = 240;
const FILES_LIMIT_MAX = 100;
const FACETS_LIMIT_MAX = 240;
const QUERY_SET_BATCH_MAX = 240;
const Q_MAX_BYTES = 64 * 1024;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const LEGACY_OFFSET_MAX = 10000;
const LEGACY_BLOCK = 240;
const SORT_PROFILE = 'catalog-order-v1';
const SEARCH_PROFILE = 'search-js-v1';
const STATES = Object.freeze(['ACTIVE', 'TRASH']);
const SORTS = Object.freeze(['manual', 'rating', 'name', 'bpm']);
const ORDERS = Object.freeze(['asc', 'desc']);
const INCLUDE_MODES = Object.freeze(['any', 'all']);
const VISIBILITIES = Object.freeze(['PUBLIC', 'PRIVATE']);
const SHARED_MODES = Object.freeze(['only']);
const FOLDER_ID_RE = /^fo-[0-9a-f-]{36}$/;
const LIMITS = Object.freeze({
  LIMIT_DEFAULT,
  LIMIT_MAX,
  FILES_LIMIT_MAX,
  FACETS_LIMIT_MAX,
  QUERY_SET_BATCH_MAX,
  Q_MAX_BYTES,
  PAGE_MAX_BYTES,
  STATEMENT_TIMEOUT_MS,
  API_TIMEOUT_MS,
  LEGACY_OFFSET_MAX,
  LEGACY_BLOCK,
});

// ---------- parseo de la petición (C12 §4.1) ----------
function scalar(query, key) {
  const v = query[key];
  if (v === undefined) return undefined;
  if (Array.isArray(v)) throw inputInvalid('REPEATED_SCALAR', { param: key });
  if (typeof v !== 'string') throw inputInvalid('NOT_STRING', { param: key });
  return v;
}
function multi(query, key) {
  const v = query[key];
  if (v === undefined) return [];
  const arr = Array.isArray(v) ? v : [v];
  for (const x of arr) if (typeof x !== 'string') throw inputInvalid('NOT_STRING', { param: key });
  return arr;
}
function byteSort(values) {
  return [...new Set(values)].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
}
function parseLimit(raw, { max, dflt }) {
  if (raw === undefined) return dflt;
  if (!/^[1-9][0-9]{0,3}$/.test(raw)) throw inputInvalid('LIMIT', { max });
  const n = Number(raw);
  if (n < 1 || n > max) throw inputInvalid('LIMIT', { max });
  return n;
}
function parseEnum(raw, allowed, dflt, param) {
  if (raw === undefined) return dflt;
  if (!allowed.includes(raw)) throw inputInvalid('ENUM', { param, allowed });
  return raw;
}
function parseBool(raw, param) {
  if (raw === undefined) return false;
  if (raw !== 'true' && raw !== 'false') throw inputInvalid('ENUM', { param, allowed: ['true', 'false'] });
  return raw === 'true';
}
// Ola 4: carpeta, sueltos y visibilidad entran solo si se piden, así el hash (y los cursores) de una petición sin ellos no cambia.
function scopeOf(f) {
  const s = {};
  if (f.folder) s.folder = f.folder;
  if (f.loose) s.loose = true;
  if (f.visibility) s.visibility = f.visibility;
  if (f.shared) s.shared = f.shared;
  if (f.grant) s.grant = f.grant;
  return s;
}
function filterHashOf(f) {
  return sha256Hex(
    canonicalJson({ state: f.state, q: f.q, includeMode: f.includeMode, include: f.includeTags, exclude: f.excludeTags, ...scopeOf(f) }),
  );
}
// q lógico = search.trim().toLowerCase() (librarySelectors.ts:17); vacío no filtra.
function canonicalQ(raw) {
  const q = (raw || '').trim().toLowerCase();
  if (Buffer.byteLength(q, 'utf8') > Q_MAX_BYTES) throw inputInvalid('QUERY_TOO_LARGE', { max_bytes: Q_MAX_BYTES });
  return q;
}
// cowork (Ola 6, solo con la bandera): la galería mixta. `mix` = la vista ACTIVE sin carpeta, sueltos ni visibilidad (filtros que solo
// hablan de lo mío) incluye lo compartido conmigo; shared=only deja solo eso. Sin cowork, `shared` se ignora como antes. Sueltos
// (loose=true, la galería por defecto con carpetas) es solo mío: lo compartido vive en su carpeta compartida (decisión del propietario,
// 19-dic-2026) y sale mezclado solo al buscar o filtrar por tags, o con la etiqueta «Shared».
function parseListRequest(query = {}, { cowork = false } = {}) {
  const state = parseEnum(scalar(query, 'state'), STATES, 'ACTIVE', 'state');
  const sort = parseEnum(scalar(query, 'sort'), SORTS, 'rating', 'sort');
  const order = parseEnum(scalar(query, 'order'), ORDERS, 'asc', 'order');
  const includeMode = parseEnum(scalar(query, 'includeMode'), INCLUDE_MODES, 'any', 'includeMode');
  const limit = parseLimit(scalar(query, 'limit'), { max: LIMIT_MAX, dflt: LIMIT_DEFAULT });
  const includeTotal = parseBool(scalar(query, 'includeTotal'), 'includeTotal');
  const q = canonicalQ(scalar(query, 'q'));
  const includeTags = byteSort(multi(query, 'includeTag'));
  const excludeTags = byteSort(multi(query, 'excludeTag'));
  for (const t of [...includeTags, ...excludeTags]) if (Buffer.byteLength(t, 'utf8') > Q_MAX_BYTES) throw inputInvalid('TAG_TOO_LARGE');
  const cursor = scalar(query, 'cursor');
  const edge = scalar(query, 'edge');
  if (edge !== undefined && edge !== 'last') throw inputInvalid('ENUM', { param: 'edge', allowed: ['last'] });
  if (cursor !== undefined && edge !== undefined) throw inputInvalid('CURSOR_AND_EDGE');
  if (query.bgPage !== undefined || query.offset !== undefined) throw inputInvalid('LEGACY_PARAM_ON_CATALOG_LIST');
  // Ola 4: folder=<fo-…> (los beats de una carpeta del dueño), loose=true (los que no están en ninguna) y visibility=PUBLIC|PRIVATE.
  const folder = scalar(query, 'folder') ?? null;
  if (folder !== null && !FOLDER_ID_RE.test(folder)) throw inputInvalid('FOLDER');
  const loose = parseBool(scalar(query, 'loose'), 'loose');
  if (folder && loose) throw inputInvalid('FOLDER_AND_LOOSE');
  const visibility = parseEnum(scalar(query, 'visibility'), VISIBILITIES, null, 'visibility');
  const mix = cowork && state === 'ACTIVE' && !folder && !loose && !visibility;
  const shared = cowork ? parseEnum(scalar(query, 'shared'), SHARED_MODES, null, 'shared') : null;
  if (shared && !mix) throw inputInvalid('SHARED_SCOPE');
  // grant=<grantId> (solo con shared=only): la carpeta compartida abierta, los beats de ese permiso. Un permiso ajeno o cerrado da una
  // página vacía, como una carpeta mía vacía.
  const grant = cowork ? (scalar(query, 'grant') ?? null) : null;
  if (grant !== null && (!validGrant(grant) || shared !== 'only')) throw inputInvalid(validGrant(grant) ? 'SHARED_SCOPE' : 'GRANT');
  const filters = Object.freeze({
    state,
    q,
    includeMode,
    includeTags,
    excludeTags,
    folder,
    loose,
    visibility,
    ...(shared ? { shared } : {}),
    ...(grant ? { grant } : {}),
  });
  return Object.freeze({
    ...filters,
    sort,
    order,
    limit,
    includeTotal,
    cursor: cursor || null,
    edge: edge || null,
    filterHash: filterHashOf(filters),
    ...(cowork ? { mix } : {}),
  });
}
// ---------- Facetas (C12-r4 §6): frecuencia desc, nombre A1, clave binaria; activos por identidad ----------
function parseFacetsRequest(query = {}) {
  const scope = parseEnum(scalar(query, 'scope'), STATES, 'ACTIVE', 'scope');
  const limit = parseLimit(scalar(query, 'limit'), { max: FACETS_LIMIT_MAX, dflt: FACETS_LIMIT_MAX });
  const cursor = scalar(query, 'cursor') || null;
  const qRaw = scalar(query, 'q');
  const q = qRaw === undefined ? '' : canonicalQ(qRaw);
  return Object.freeze({ scope, limit, cursor, q });
}

module.exports = {
  LIMITS,
  SORT_PROFILE,
  SEARCH_PROFILE,
  SORTS,
  ORDERS,
  FOLDER_ID_RE,
  scalar,
  parseLimit,
  parseEnum,
  scopeOf,
  filterHashOf,
  parseListRequest,
  parseFacetsRequest,
};
