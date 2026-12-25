'use strict';
// Ola 3 · HTTP público /share/v1 (DISENO-OLA3 §3.3; S3). Solo glue HTTP sobre share-public.js; sin sesión ni cookie. S5 lo monta ANTES del
// resolutor de sesión (security.requestMiddleware) y de los parsers globales: trae su propio parser JSON de 16 KiB y no lee cookies.
//  - Siempre POST con Content-Type: application/json y X-BeatGaler-Share: 1 (fuerzan el preflight de CORS) → si no, 400.
//  - Origin, si viene, igual al de la Web (isAllowedOrigin o el mismo host) → si no, 403 ORIGIN_FORBIDDEN.
//  - Cache-Control: no-store y Referrer-Policy: no-referrer en toda respuesta; nunca Set-Cookie.
//  - sharePublic null (bandera apagada), ruta desconocida o cualquier 404 del servicio → el mismo cuerpo, byte a byte.
//  - Peticiones en vuelo acotadas (SHARE_LIMITS.inFlight) → 503 SHARE_BUSY.
//  - El token solo viaja en el cuerpo: no entra en la ruta ni en ningún log (ni el mensaje de un JSON mal formado, que puede citarlo).

const express = require('express');
const { CatalogAuthorityError } = require('./authority');
const { SHARE_LIMITS } = require('./share-limits');
const { recordError } = require('../error-log');

const SHARE_PREFIX = '/share/v1';
const BODY_LIMIT_BYTES = 16 * 1024;
const NOT_FOUND_BODY = '{"error":"Not found","code":"NOT_FOUND","detail":{}}';
const BUSY_RETRY_MS = 1000;
const ROUTES = Object.freeze(['open', 'session', 'session/stop', 'session/report', 'access', 'played', 'downloaded']);

function send(res, status, body, retryAfterMs = null) {
  res.removeHeader('Set-Cookie');
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  res.status(status).type('application/json').send(typeof body === 'string' ? body : JSON.stringify(body));
}
const notFound = (res) => send(res, 404, NOT_FOUND_BODY);
const failure = (code, message, detail = {}) => ({ error: message, code, detail });

function sameHost(origin, host) {
  try { return Boolean(host) && new URL(origin).host === host; } catch { return false; }
}

// sharePublic: createSharePublic(...) o null (bandera apagada → 404 en todo /share/v1). isAllowedOrigin(origin): la misma regla que el CORS
// del Cloud (BEATGALER_ALLOWED_ORIGINS y, fuera de producción, localhost); el compositor la comparte.
function createShareRouter({ sharePublic = null, isAllowedOrigin = () => false } = {}) {
  const router = express.Router();
  let inFlight = 0;

  function respondError(res, error) {
    if (!(error instanceof CatalogAuthorityError) || error.status >= 500) recordError('share', error);
    if (error instanceof CatalogAuthorityError) {
      if (error.status === 404) return notFound(res);
      const d = error.detail || {};
      return send(res, error.status, failure(error.code, error.message, d), Number(d.retryAfterMs ?? d.retry_after_ms));
    }
    return send(res, 500, failure('SHARE_INTERNAL_ERROR', 'share request failed'));
  }

  router.use(SHARE_PREFIX, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!sharePublic || req.method !== 'POST') return notFound(res);
    const origin = req.get('origin');
    if (origin !== undefined && !isAllowedOrigin(origin) && !sameHost(origin, req.get('host'))) {
      return send(res, 403, failure('ORIGIN_FORBIDDEN', 'origin is not allowed'));
    }
    if (req.get('x-beatgaler-share') !== '1' || !/^application\/json\s*(;|$)/i.test(req.get('content-type') || '')) {
      return send(res, 400, failure('INPUT_INVALID', 'share requests need JSON and the X-BeatGaler-Share header', { reason: 'SHARE_HEADERS' }));
    }
    if (inFlight >= SHARE_LIMITS.inFlight) return send(res, 503, failure('SHARE_BUSY', 'too many share requests', { reason: 'IN_FLIGHT', retryAfterMs: BUSY_RETRY_MS }), BUSY_RETRY_MS);
    inFlight++;
    let done = false;
    const leave = () => { if (!done) { done = true; inFlight--; } };
    res.on('finish', leave);
    res.on('close', leave);
    return next();
  }, express.json({ limit: BODY_LIMIT_BYTES, type: () => true, strict: true }));

  const handle = (fn) => async (req, res) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      send(res, 200, await fn(b, req.ip));
    } catch (error) {
      if (!res.headersSent) respondError(res, error);
    }
  };
  const ops = {
    open: (b, ip) => sharePublic.open({ token: b.token, visitor: b.visitor, ip }),
    session: (b, ip) => sharePublic.session({ token: b.token, visitor: b.visitor, sessionId: b.sessionId, tempAuthMetadata: b.tempAuthMetadata, rebind: b.rebind, ip }),
    'session/stop': (b, ip) => sharePublic.stop({ visitor: b.visitor, sessionId: b.sessionId, ip }),
    'session/report': (b, ip) => sharePublic.report({ token: b.token, visitor: b.visitor, sessionId: b.sessionId, code: b.code, retryAfterMs: b.retryAfterMs, ip }),
    access: (b, ip) => sharePublic.access({ token: b.token, visitor: b.visitor, items: b.items, ip }),
    played: (b, ip) => sharePublic.played({ token: b.token, visitor: b.visitor, beatId: b.beatId, ip }),
    downloaded: (b, ip) => sharePublic.downloaded({ token: b.token, visitor: b.visitor, beatId: b.beatId, ip }),
  };
  for (const route of ROUTES) router.post(`${SHARE_PREFIX}/${route}`, handle(ops[route]));
  router.use(SHARE_PREFIX, (_req, res) => notFound(res));
  // Errores del parser: cuerpo grande (413) o JSON inválido (400). Su mensaje puede citar el cuerpo: no se registra ni se responde.
  router.use(SHARE_PREFIX, (error, _req, res, _next) => {
    if (res.headersSent) return undefined;
    if (error && error.type === 'entity.too.large') return send(res, 413, failure('PAYLOAD_TOO_LARGE', 'share request body is too large', { max: BODY_LIMIT_BYTES }));
    return send(res, 400, failure('INPUT_INVALID', 'share request body is not valid JSON', { reason: 'BODY' }));
  });
  return router;
}

module.exports = { SHARE_PREFIX, ROUTES, NOT_FOUND_BODY, BODY_LIMIT_BYTES, createShareRouter };
