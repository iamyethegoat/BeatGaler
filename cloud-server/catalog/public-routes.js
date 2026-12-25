'use strict';
// Ola 4 · S8 — HTTP de perfiles, carpetas, denuncias y galería pública (DISENO-OLA4 §2.8 y §4). Solo glue HTTP: lo monta
// routes.createCatalogRouter en su mismo router, bajo /catalog/v1 y con `Cache-Control: no-store`.
// Todo tras BEATGALER_DOORS_ENABLED: sin `publicSide` (bandera apagada) cada ruta responde 404 NOT_FOUND.
//  Con sesión (las órdenes llevan Idempotency-Key, X-Catalog-Era y X-Catalog-Epoch; sin ellas → 428):
//   - GET|PUT /me/profile (If-Match `W/"p-<v>"` o `If-None-Match: *`; ETag), GET /me/profile/handle-check?handle= (20/min por cuenta).
//   - GET|POST /folders, PATCH /folders/:folderId y POST /folders/:folderId/delete (If-Match `W/"f-<v>"`), POST /folders/:folderId/items y
//     /items/remove.
//   - GET /moderation, POST /moderation/reports/:reportId/appeal y POST /public/reports (Idempotency-Key).
//  Con sesión opcional (/public/profiles/:handle…): perfil, beats, beat, tags, carpetas, carpeta, beats de carpeta y acceso en lote.
//  Límite de peticiones en memoria por cuenta o por origen (PUBLIC_LIMITS; con sesión, el doble) → 429 RATE_LIMITED con Retry-After.
//  Toda negativa de una ruta pública responde el mismo 404, byte a byte (sin enumeración).
// La sesión opcional pasa por el resolutor de sesión: una cookie caducada recibe su 401 y se borra; el cliente repite sin sesión.

const crypto = require('crypto');
const { CatalogAuthorityError } = require('./authority');
const { CatalogQueryError, notFound } = require('./cursor');
const { createShareLimits } = require('./share-limits');
const { recordError } = require('../error-log');

const MINUTE = 60_000;
const perMinute = (max) => Object.freeze({ max, windowMs: MINUTE });
// §4 (raspado): peticiones por minuto de un origen sin sesión; accessItems, archivos por hora. handleCheck y report son por cuenta. Un origen son muchas
// personas (share-limits.js): caben unas 150 visitas en un minuto (perfil, reserva, vínculo, cierre y un beat = 5 de `profile`).
const PUBLIC_LIMITS = Object.freeze({
  profile: perMinute(900), list: perMinute(600), tags: perMinute(200), access: perMinute(600),
  accessItems: Object.freeze({ max: 15_000, windowMs: 60 * MINUTE }), handleCheck: perMinute(20), report: perMinute(60),
});
const SIGNED = '+';
const ACCESS_ITEMS_MAX = 48;
const NOT_FOUND_BODY = Object.freeze({ error: 'Not found', code: 'NOT_FOUND', detail: {} });

// El limitador de las rutas públicas: cada regla y su doble para quien trae sesión. Uno por router (un solo proceso Cloud, ADR-0004).
function createPublicLimits({ limits = PUBLIC_LIMITS, now } = {}) {
  const rules = Object.fromEntries(Object.entries(limits).flatMap(([name, rule]) => [[name, rule], [name + SIGNED, { ...rule, max: rule.max * 2 }]]));
  return createShareLimits({ limits: rules, now });
}

const isCatalogError = (error) => error instanceof CatalogAuthorityError || error instanceof CatalogQueryError;
const rateLimited = (retryAfterMs) => new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs });
const etagOf = (prefix, version) => `W/"${prefix}-${version}"`;
// If-Match de una carpeta: `W/"f-<v>"` (también sin W/ ni comillas, o la versión sola). Sin cabecera, la del cuerpo; sin ninguna → 428 del servicio.
function folderVersion(req, fallback) {
  const raw = req.get('if-match');
  if (raw === undefined) return fallback;
  return String(raw).trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1').replace(/^f-/, '');
}

// publicSide: { profiles, folders, gallery, moderation, limits? } (catalog-assembly.assemblePublicSide) o null.
// handle, writeHeaders, body y respondError son los del router del catálogo; getActor(req) → la sesión resuelta o null.
function mountPublicSide(router, { prefix, publicSide = null, handle, getActor, writeHeaders, eraHeaders, body, respondError }) {
  const pub = publicSide;
  const limits = pub ? pub.limits || createPublicLimits() : null;
  // Los orígenes sin sesión se cuentan por un HMAC de su IP con una clave de este proceso: la IP no se guarda.
  const originSalt = crypto.randomBytes(32);
  const originOf = (ip) => crypto.createHmac('sha256', originSalt).update(String(ip ?? '')).digest('hex');
  const take = (name, key, n = 1) => { const ms = limits.take(name, key, n); if (ms) throw rateLimited(ms); };
  const idempotencyKey = (req) => {
    const key = req.get('idempotency-key');
    if (!key) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'Idempotency-Key header is required', { missing: ['Idempotency-Key'] });
    return key;
  };

  // ---------- con sesión ----------
  const signed = (fn) => handle(async (req, res, userId, actor) => {
    if (!pub) throw notFound('route');
    return fn(req, res, userId, actor);
  });
  const profileBody = (res, r) => { if (r.profile) res.setHeader('ETag', etagOf('p', r.profile.version)); return r; };
  router.get(`${prefix}/me/profile`, signed(async (_req, res, userId) => ({ body: profileBody(res, await pub.profiles.getMine({ userId })) })));
  router.put(`${prefix}/me/profile`, signed(async (req, res, userId) => {
    const b = body(req);
    const r = await pub.profiles.putMine({ userId, ...writeHeaders(req), ifMatch: req.get('if-match') ?? null, ifNoneMatch: req.get('if-none-match') ?? null,
      handle: b.handle, line: b.line, colors: b.colors });
    return { status: r.created && !r.replay ? 201 : 200, body: profileBody(res, r) };
  }));
  router.get(`${prefix}/me/profile/handle-check`, signed(async (req, _res, userId) => {
    take('handleCheck', `u:${userId}`);
    return { body: await pub.profiles.checkHandle({ userId, handle: req.query.handle }) };
  }));

  const folderBody = (res, r) => { if (r.folder) res.setHeader('ETag', etagOf('f', r.folder.version)); return r; };
  router.get(`${prefix}/folders`, signed(async (_req, _res, userId) => ({ body: await pub.folders.list({ userId }) })));
  router.post(`${prefix}/folders`, signed(async (req, res, userId) => {
    const b = body(req);
    const r = await pub.folders.create({ userId, ...writeHeaders(req), name: b.name, beatIds: b.beatIds ?? [] });
    return { status: r.replay ? 200 : 201, body: folderBody(res, r) };
  }));
  router.patch(`${prefix}/folders/:folderId`, signed(async (req, res, userId) => {
    const b = body(req);
    return { body: folderBody(res, await pub.folders.update({ userId, ...writeHeaders(req), folderId: req.params.folderId, expectedVersion: folderVersion(req, b.expectedVersion),
      name: b.name, visibility: b.visibility })) };
  }));
  router.post(`${prefix}/folders/:folderId/delete`, signed(async (req, _res, userId) => ({ body: await pub.folders.remove({ userId, ...writeHeaders(req),
    folderId: req.params.folderId, expectedVersion: folderVersion(req, body(req).expectedVersion) }) })));
  router.post(`${prefix}/folders/:folderId/items`, signed(async (req, res, userId) => ({ body: folderBody(res, await pub.folders.addItems({ userId, ...writeHeaders(req),
    folderId: req.params.folderId, beatIds: body(req).beatIds })) })));
  router.post(`${prefix}/folders/:folderId/items/remove`, signed(async (req, res, userId) => ({ body: folderBody(res, await pub.folders.removeItems({ userId, ...writeHeaders(req),
    folderId: req.params.folderId, beatIds: body(req).beatIds })) })));

  // Denuncias: las retiradas del dueño y su apelación; denunciar pide sesión (D3) y solo alcanza lo que quien denuncia ve.
  router.get(`${prefix}/moderation`, signed(async (_req, _res, userId) => ({ body: await pub.moderation.mine({ userId }) })));
  router.post(`${prefix}/moderation/reports/:reportId/appeal`, signed(async (req, _res, userId) => {
    const b = body(req);
    const r = await pub.moderation.appeal({ userId, idempotencyKey: idempotencyKey(req), reportId: req.params.reportId, statement: b.statement, evidence: b.evidence });
    return { status: r.replay ? 200 : 201, body: r };
  }));
  router.post(`${prefix}/public/reports`, signed(async (req, _res, userId) => {
    const key = idempotencyKey(req);
    take('report' + SIGNED, `u:${userId}`);
    const b = body(req);
    const r = await pub.moderation.report({ reporterId: userId, idempotencyKey: key, target: b.target, reason: b.reason, details: b.details, evidence: b.evidence, sworn: b.sworn ?? false });
    return { status: r.replay ? 200 : 201, body: r };
  }));

  // ---------- con sesión opcional ----------
  // fn(req, viewerId) → { status?, body }. `rule`: la regla de PUBLIC_LIMITS; `items(req)`: cuántos archivos pide (solo el acceso).
  const visitor = (rule, fn, items = null) => async (req, res) => {
    try {
      if (!pub) throw notFound('route');
      const actor = getActor(req, null);
      const viewerId = actor && typeof actor.userId === 'string' && actor.userId ? actor.userId : null;
      const key = viewerId ? `u:${viewerId}` : `o:${originOf(req.ip)}`;
      const suffix = viewerId ? SIGNED : '';
      take(rule + suffix, key);
      if (items) take('accessItems' + suffix, key, items(req));
      const result = await fn(req, viewerId);
      res.status(result.status || 200).json(result.body);
    } catch (error) {
      if (res.headersSent) return;
      if (isCatalogError(error) && error.status === 404) { res.status(404).json(NOT_FOUND_BODY); return; }
      if (!isCatalogError(error) || error.status >= 500) recordError('catalog-public', error);
      respondError(res, error);
    }
  };
  const profilePath = `${prefix}/public/profiles/:handle`;
  const at = (req) => ({ handle: req.params.handle });
  router.get(profilePath, visitor('profile', async (req, viewerId) => ({ body: await pub.gallery.profile({ ...at(req), viewerId }) })));
  router.get(`${profilePath}/beats`, visitor('list', async (req) => ({ body: await pub.gallery.beats({ ...at(req), cursor: req.query.cursor, limit: req.query.limit, tag: req.query.tag, q: req.query.q }) })));
  router.get(`${profilePath}/beats/:beatId`, visitor('profile', async (req) => ({ body: await pub.gallery.beat({ ...at(req), beatId: req.params.beatId }) })));
  router.get(`${profilePath}/tags`, visitor('tags', async (req) => ({ body: await pub.gallery.tags(at(req)) })));
  router.get(`${profilePath}/folders`, visitor('list', async (req) => ({ body: await pub.gallery.folders(at(req)) })));
  router.get(`${profilePath}/folders/:folderId`, visitor('profile', async (req) => ({ body: await pub.gallery.folder({ ...at(req), folderId: req.params.folderId }) })));
  router.get(`${profilePath}/folders/:folderId/beats`, visitor('list', async (req) => ({ body: await pub.gallery.folderBeats({ ...at(req), folderId: req.params.folderId,
    cursor: req.query.cursor, limit: req.query.limit }) })));
  // El número de archivos cuenta contra accessItems antes de validar el cuerpo: una lista inválida gasta como una entera.
  const itemCount = (req) => { const list = body(req).items; return Array.isArray(list) ? Math.min(Math.max(list.length, 1), ACCESS_ITEMS_MAX) : 1; };
  for (const [path, operation] of [['session', 'session'], ['session/stop', 'stop'], ['session/report', 'report']]) {
    router.post(`${profilePath}/${path}`, visitor('profile', async (req, viewerId) => {
      if (!pub.sessions) throw notFound('route');
      return { body: await pub.sessions[operation]({ ...body(req), ...at(req), viewerId, ip: req.ip }) };
    }));
  }
  router.post(`${profilePath}/access`, visitor('access', async (req, viewerId) => ({ status: 201, body: await pub.gallery.access({ ...at(req), viewerId, items: body(req).items }) }), itemCount));
}

module.exports = { PUBLIC_LIMITS, NOT_FOUND_BODY, createPublicLimits, mountPublicSide };
