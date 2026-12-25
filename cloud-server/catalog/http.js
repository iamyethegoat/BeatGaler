'use strict';
// El HTTP del catálogo: cómo se lee una petición, cómo se monta una tabla de rutas y cómo se responde un error. Lo comparten las rutas con
// sesión (routes.js) y las públicas (public-routes.js). Solo pegamento: ni SQL ni red.

const { CatalogAuthorityError } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { recordError } = require('../error-log');

// ---------- leer la petición ----------
const FIELD_OF_HEADER = Object.freeze({ 'Idempotency-Key': 'idempotencyKey', 'X-Catalog-Era': 'era', 'X-Catalog-Epoch': 'epoch' });
// Cabeceras obligatorias → sus valores; si falta alguna, 428 PRECONDITION_REQUIRED.
function requiredHeaders(req, names, message, detailOf = (missing) => ({ missing })) {
  const values = Object.fromEntries(names.map((name) => [FIELD_OF_HEADER[name], req.get(name)]));
  const missing = names.filter((name) => !values[FIELD_OF_HEADER[name]]);
  if (missing.length) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, message, detailOf(missing));
  return values;
}
const idempotencyHeader = (req) => requiredHeaders(req, ['Idempotency-Key'], 'Idempotency-Key header is required');
const eraHeaders = (req) =>
  requiredHeaders(req, ['X-Catalog-Era', 'X-Catalog-Epoch'], 'X-Catalog-Era and X-Catalog-Epoch headers are required', () => ({}));
// Cabeceras de escritura C5: Idempotency-Key, X-Catalog-Era, X-Catalog-Epoch.
const writeHeaders = (req) =>
  requiredHeaders(req, Object.keys(FIELD_OF_HEADER), 'Idempotency-Key, X-Catalog-Era and X-Catalog-Epoch headers are required');

// If-Match de una puerta: su versión, con o sin comillas (también W/"…"). Sin cabecera → undefined y el almacén responde 428.
const ifMatchVersion = (req) =>
  req
    .get('if-match')
    ?.trim()
    .replace(/^W\//, '')
    .replace(/^"(.*)"$/, '$1');

const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
// Un valor de la consulta: ausente → undefined (manda el valor por defecto del servicio); repetido → 400.
function queryValue(req, name) {
  const value = req.query[name];
  if (value !== undefined && typeof value !== 'string') throw inputInvalid(name.toUpperCase());
  return value;
}
function queryLimit(req) {
  const value = queryValue(req, 'limit');
  return value === undefined ? undefined : /^[0-9]{1,4}$/.test(value) ? Number(value) : NaN; // NaN → el servicio responde 400
}
// Solo los campos nombrados que vienen en el cuerpo (Object.hasOwn: nada del prototipo). Nunca se esparce un cuerpo entero.
const pick = (b, names) => Object.fromEntries(names.filter((n) => Object.hasOwn(b, n)).map((n) => [n, b[n]]));

// Lo que recibe la función de una ruta con sesión. Las cabeceras se leen al pedirlas: `order()` para una orden (con su clave de
// idempotencia) y `fence()` para lo que solo lleva la era y la época.
function callOf(req, res, { userId, sessionHash }) {
  return {
    req,
    res,
    userId,
    sessionHash,
    params: req.params,
    query: req.query,
    b: bodyOf(req),
    order: () => ({ userId, ...writeHeaders(req) }),
    fence: () => ({ userId, ...eraHeaders(req) }),
    epoch: () => req.get('x-catalog-epoch') ?? null,
    ifMatch: () => req.get('if-match') ?? null,
  };
}

// ---------- tablas de rutas ----------
// Una fila: [método, ruta, función(call) → resultado, { status, etag, body }]. `status` es un número o función del resultado (200);
// `etag(resultado)`, la cabecera o null; `body(resultado)`, el cuerpo si no es el resultado entero.
// Un bloque: { mountIf, openIf, rows }. Sin `mountIf` sus rutas no existen; sin `openIf` existen y responden 404 antes de leer nada.
const CREATED = Object.freeze({ status: 201 });
const CREATED_ONCE = Object.freeze({ status: (r) => (r.created ? 201 : 200) });
const CREATED_UNLESS_REPLAY = Object.freeze({ status: (r) => (r.replay ? 200 : 201) });
const strongEtag = (version) => (typeof version === 'string' ? `"${version}"` : null);

const closed = async () => {
  throw notFound('route');
};
// `handle(función, opciones)` pone la autenticación y responde con `sendResult` y `failRequest`.
function mountBlocks(router, prefix, handle, blocks) {
  for (const { mountIf = true, openIf = true, rows } of blocks) {
    if (!mountIf) continue;
    for (const [method, path, run, options] of rows) router[method](`${prefix}${path}`, handle(openIf ? run : closed, options));
  }
}
function sendResult(res, result, { status = 200, etag = null, body = (r) => r } = {}) {
  if (res.headersSent) return;
  const tag = etag && etag(result);
  if (tag) res.setHeader('ETag', tag);
  res.status(typeof status === 'function' ? status(result) : status).json(body(result));
}

// ---------- errores ----------
// Todo error se responde como JSON {error, code, detail}; nunca 200 ni lista vacía.
function respondError(res, error) {
  if (error instanceof CatalogAuthorityError) {
    // La espera llega en el detalle como retry_after_ms, retryAfterMs o, con una fecha, retryAt.
    const d = error.detail || {};
    const ra = Number(d.retry_after_ms ?? d.retryAfterMs ?? (d.retryAt ? Date.parse(d.retryAt) - Date.now() : NaN));
    if (Number.isFinite(ra) && ra > 0) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(ra / 1000))));
    return res.status(error.status).json({ error: error.message, code: error.code, detail: error.detail || {} });
  }
  if (error && error.code === 'CATALOG_TENANT_REQUIRED')
    return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'UNAUTHENTICATED' });
  // Error inesperado: 500 con mensaje opaco.
  return res.status(500).json({ error: 'catalog request failed', code: 'CATALOG_INTERNAL_ERROR' });
}
// Un error de una petición: queda registrado si es inesperado o del servidor, y se responde si aún se puede.
function failRequest(res, error, area) {
  if (!(error instanceof CatalogAuthorityError) || error.status >= 500) recordError(area, error);
  if (!res.headersSent) respondError(res, error);
}

module.exports = {
  CREATED,
  CREATED_ONCE,
  CREATED_UNLESS_REPLAY,
  bodyOf,
  callOf,
  failRequest,
  idempotencyHeader,
  ifMatchVersion,
  mountBlocks,
  pick,
  queryLimit,
  queryValue,
  respondError,
  sendResult,
  strongEtag,
};
