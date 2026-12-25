'use strict';
// Ola 8 · fase 1 — HTTP de la foto de perfil por capas: /looks/v1 (DISENO-OLA8; contrato en looks/api-manifest.json).
// Solo pegamento: la sesión que aceptó el resolvedor (cookie + CSRF, como /catalog/v1 y /social/v1), delegación a looks.js y errores estables.
//  - BEATGALER_LOOKS_ENABLED apagada (o sin PostgreSQL) → toda ruta responde 404 NOT_FOUND.
//  - Cache-Control: no-store; todo error es {error, code, detail}; 429 RATE_LIMITED lleva Retry-After (segundos).
//  - GET /me lleva ETag W/"v{version}-{resumen}": If-None-Match responde 304 mientras nada cambió.
//  - Las escrituras son idempotentes por naturaleza (PUT con la versión vista; seen y redeem no repiten efectos).

const crypto = require('crypto');
const express = require('express');
const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError, inputInvalid } = require('../catalog/cursor');
const { createLooks, USERS_MAX } = require('./looks');
const { recordError } = require('../error-log');

const LOOKS_PREFIX = '/looks/v1';
const CODE_LIMIT = Object.freeze({ max: 10, windowMs: 3_600_000 }); // intentos de canje por cuenta y hora

// Los servicios detrás de /looks/v1. store: el almacén durable de límites (auth_rate_limit_buckets) para los intentos de canje.
// inbox: el de /social/v1 (o null sin amigos): los avisos de regalos y desbloqueos (0113), en la misma transacción que da la pieza.
function buildLooks({ pool, store = null, inbox = null }) {
  const limits = store && Object.freeze({
    async consume(action, userId) {
      let result;
      try { result = await store.consume(`looks:${action}`, `user:${userId}`, CODE_LIMIT.max, CODE_LIMIT.windowMs); } catch {
        throw new CatalogQueryError('CATALOG_UNAVAILABLE', 503, 'looks limits are unavailable', { reason: 'RATE_LIMIT_STORE' });
      }
      if (!result.allowed) throw new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs: result.retryAfterMs });
    },
  });
  return createLooks({ pool, limits, inbox });
}

function respondError(res, error) {
  if (!(error instanceof CatalogAuthorityError)) return res.status(500).json({ error: 'looks request failed', code: 'LOOKS_INTERNAL_ERROR', detail: {} });
  const retryMs = Number(error.detail?.retryAfterMs);
  if (error.status === 429 && retryMs > 0) res.setHeader('Retry-After', String(Math.ceil(retryMs / 1000)));
  return res.status(error.status).json({ error: error.message, code: error.code, detail: error.detail || {} });
}
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

// [method, path bajo /looks/v1, (req, res, userId) → {status?, body?}]. El manifiesto lista exactamente estas.
function looksRoutes(looks) {
  return [
    ['get', '/me', async (req, res, userId) => {
      const me = await looks.me(userId);
      // La versión más un resumen del cuerpo: el conteo del mes y el cambio de mes también cambian el ETag sin subir la versión.
      const etag = `W/"v${me.version}-${crypto.createHash('sha256').update(JSON.stringify(me)).digest('hex').slice(0, 16)}"`;
      res.setHeader('ETag', etag);
      return req.get('if-none-match') === etag ? { status: 304 } : { body: me };
    }],
    ['post', '/me/start', async (_req, _res, userId) => ({ body: await looks.start(userId) })],
    ['post', '/me/finish', async (_req, _res, userId) => ({ body: await looks.finish(userId) })],
    ['put', '/me', async (req, _res, userId) => {
      const { version, changes } = body(req);
      return { body: await looks.equip(userId, { version, changes }) };
    }],
    ['post', '/me/seen', async (_req, _res, userId) => ({ body: await looks.markSeen(userId) })],
    ['post', '/me/invite', async (req, _res, userId) => ({ body: await looks.claimInvite(userId, body(req).handle) })],
    ['post', '/me/redeem', async (req, _res, userId) => ({ body: await looks.redeem(userId, body(req).code) })],
    ['get', '/palette', async () => ({ body: await looks.palette() })],
    ['get', '/users', async (req, _res) => {
      const raw = req.query.ids;
      if (typeof raw !== 'string' || raw.length > USERS_MAX * 80) throw inputInvalid('IDS');
      return { body: { looks: await looks.looksOf(raw.split(',').filter(Boolean)) } };
    }],
  ];
}

// looks: buildLooks(...) o null (bandera apagada). authenticate y getActor: los mismos del catálogo.
function createLooksRouter({ looks = null, authenticate, getActor } = {}) {
  if (typeof authenticate !== 'function' || typeof getActor !== 'function') throw new Error('createLooksRouter requires authenticate and getActor');
  const router = express.Router();
  router.use(LOOKS_PREFIX, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  if (!looks) {
    router.use(LOOKS_PREFIX, (_req, res) => res.status(404).json({ error: 'not found', code: 'NOT_FOUND', detail: {} }));
    return router;
  }
  const handle = (fn) => async (req, res) => {
    const user = authenticate(req, res);
    if (!user) return;
    const actor = getActor(req, user);
    if (!actor || actor.userId !== String(user.id) || !/^[0-9a-f]{64}$/.test(String(actor.sessionHash))) {
      return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'UNAUTHENTICATED' });
    }
    try {
      const { status = 200, body: payload } = await fn(req, res, actor.userId);
      if (payload === undefined) res.status(status).end();
      else res.status(status).json(payload);
    } catch (error) {
      if (!(error instanceof CatalogAuthorityError) || error.status >= 500) recordError('looks', error);
      if (!res.headersSent) respondError(res, error);
    }
  };
  for (const [method, path, fn] of looksRoutes(looks)) router[method](`${LOOKS_PREFIX}${path}`, handle(fn));
  return router;
}

module.exports = { buildLooks, createLooksRouter, looksRoutes, LOOKS_PREFIX, CODE_LIMIT };
