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
const { CREATED_UNLESS_REPLAY, bodyOf, failRequest, idempotencyHeader, ifMatchVersion, mountBlocks, sendResult } = require('./http');

const MINUTE = 60_000;
const perMinute = (max) => Object.freeze({ max, windowMs: MINUTE });
// §4 (raspado): peticiones por minuto de un origen sin sesión; accessItems, archivos por hora. handleCheck y report son por cuenta. Un origen son
// muchas personas (share-limits.js): caben unas 150 visitas en un minuto (perfil, reserva, vínculo, cierre y un beat = 5 de `profile`).
const PUBLIC_LIMITS = Object.freeze({
  profile: perMinute(900),
  list: perMinute(600),
  tags: perMinute(200),
  access: perMinute(600),
  accessItems: Object.freeze({ max: 15_000, windowMs: 60 * MINUTE }),
  handleCheck: perMinute(20),
  report: perMinute(60),
});
const SIGNED = '+';
const ACCESS_ITEMS_MAX = 48;
const NOT_FOUND_BODY = Object.freeze({ error: 'Not found', code: 'NOT_FOUND', detail: {} });

// El limitador de las rutas públicas: cada regla y su doble para quien trae sesión. Uno por router (un solo proceso Cloud, ADR-0004).
function createPublicLimits({ limits = PUBLIC_LIMITS, now } = {}) {
  const rules = Object.fromEntries(
    Object.entries(limits).flatMap(([name, rule]) => [
      [name, rule],
      [name + SIGNED, { ...rule, max: rule.max * 2 }],
    ]),
  );
  return createShareLimits({ limits: rules, now });
}

const rateLimited = (retryAfterMs) => new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs });
const PROFILE = Object.freeze({ etag: ({ profile }) => profile && `W/"p-${profile.version}"` });
const FOLDER = Object.freeze({ etag: ({ folder }) => folder && `W/"f-${folder.version}"` });
// If-Match de una carpeta: `W/"f-<v>"` (también sin W/ ni comillas, o la versión sola). Sin cabecera, la del cuerpo; sin ninguna → 428 del servicio.
const folderVersion = ({ req, b }) => {
  const version = ifMatchVersion(req);
  return version === undefined ? b.expectedVersion : version.replace(/^f-/, '');
};

// ---------- con sesión: perfil propio, carpetas y denuncias ----------
function signedBlocks({ publicSide: pub, take }) {
  const itemsOf = ({ order, params, b }) => ({ ...order(), folderId: params.folderId, beatIds: b.beatIds });
  return [
    {
      openIf: Boolean(pub),
      rows: [
        ['get', '/me/profile', ({ userId }) => pub.profiles.getMine({ userId }), PROFILE],
        [
          'put',
          '/me/profile',
          ({ req, order, ifMatch, b }) =>
            pub.profiles.putMine({
              ...order(),
              ifMatch: ifMatch(),
              ifNoneMatch: req.get('if-none-match') ?? null,
              handle: b.handle,
              line: b.line,
              colors: b.colors,
            }),
          { ...PROFILE, status: (r) => (r.created && !r.replay ? 201 : 200) },
        ],
        [
          'get',
          '/me/profile/handle-check',
          ({ userId, query }) => {
            take('handleCheck', `u:${userId}`);
            return pub.profiles.checkHandle({ userId, handle: query.handle });
          },
        ],

        ['get', '/folders', ({ userId }) => pub.folders.list({ userId })],
        [
          'post',
          '/folders',
          ({ order, b }) => pub.folders.create({ ...order(), name: b.name, beatIds: b.beatIds ?? [] }),
          { ...FOLDER, ...CREATED_UNLESS_REPLAY },
        ],
        [
          'patch',
          '/folders/:folderId',
          (call) =>
            pub.folders.update({
              ...call.order(),
              folderId: call.params.folderId,
              expectedVersion: folderVersion(call),
              name: call.b.name,
              visibility: call.b.visibility,
            }),
          FOLDER,
        ],
        [
          'post',
          '/folders/:folderId/delete',
          (call) => pub.folders.remove({ ...call.order(), folderId: call.params.folderId, expectedVersion: folderVersion(call) }),
        ],
        ['post', '/folders/:folderId/items', (call) => pub.folders.addItems(itemsOf(call)), FOLDER],
        ['post', '/folders/:folderId/items/remove', (call) => pub.folders.removeItems(itemsOf(call)), FOLDER],

        // Denuncias: las retiradas del dueño y su apelación; denunciar pide sesión (D3) y solo alcanza lo que quien denuncia ve.
        ['get', '/moderation', ({ userId }) => pub.moderation.mine({ userId })],
        [
          'post',
          '/moderation/reports/:reportId/appeal',
          ({ req, userId, params, b }) =>
            pub.moderation.appeal({
              userId,
              ...idempotencyHeader(req),
              reportId: params.reportId,
              statement: b.statement,
              evidence: b.evidence,
            }),
          CREATED_UNLESS_REPLAY,
        ],
        [
          'post',
          '/public/reports',
          ({ req, userId, b }) => {
            const key = idempotencyHeader(req);
            take('report' + SIGNED, `u:${userId}`);
            return pub.moderation.report({
              reporterId: userId,
              ...key,
              target: b.target,
              reason: b.reason,
              details: b.details,
              evidence: b.evidence,
              sworn: b.sworn ?? false,
            });
          },
          CREATED_UNLESS_REPLAY,
        ],
      ],
    },
  ];
}

// ---------- con sesión opcional: el perfil público de alguien ----------
// Una fila: [método, ruta, regla de PUBLIC_LIMITS, función(call) → cuerpo, { status, items }]. call: { viewerId, at (de quién), params, query, b, ip
// }; `items(b)`: cuántos archivos pide (solo el acceso).
function visitorRows(pub) {
  const session =
    (operation) =>
    ({ viewerId, at, b, ip }) => {
      if (!pub.sessions) throw notFound('route');
      return pub.sessions[operation]({ ...b, ...at, viewerId, ip });
    };
  // El número de archivos cuenta contra accessItems antes de validar el cuerpo: una lista inválida gasta como una entera.
  const itemCount = ({ items }) => (Array.isArray(items) ? Math.min(Math.max(items.length, 1), ACCESS_ITEMS_MAX) : 1);
  return [
    ['get', '', 'profile', ({ at, viewerId }) => pub.gallery.profile({ ...at, viewerId })],
    [
      'get',
      '/beats',
      'list',
      ({ at, query }) => pub.gallery.beats({ ...at, cursor: query.cursor, limit: query.limit, tag: query.tag, q: query.q }),
    ],
    ['get', '/beats/:beatId', 'profile', ({ at, params }) => pub.gallery.beat({ ...at, beatId: params.beatId })],
    ['get', '/tags', 'tags', ({ at }) => pub.gallery.tags(at)],
    ['get', '/folders', 'list', ({ at }) => pub.gallery.folders(at)],
    ['get', '/folders/:folderId', 'profile', ({ at, params }) => pub.gallery.folder({ ...at, folderId: params.folderId })],
    [
      'get',
      '/folders/:folderId/beats',
      'list',
      ({ at, params, query }) => pub.gallery.folderBeats({ ...at, folderId: params.folderId, cursor: query.cursor, limit: query.limit }),
    ],
    ['post', '/session', 'profile', session('session')],
    ['post', '/session/stop', 'profile', session('stop')],
    ['post', '/session/report', 'profile', session('report')],
    [
      'post',
      '/access',
      'access',
      ({ at, viewerId, b }) => pub.gallery.access({ ...at, viewerId, items: b.items }),
      { status: 201, items: itemCount },
    ],
  ];
}

// publicSide: { profiles, folders, gallery, moderation, limits? } (catalog-assembly.assemblePublicSide) o null.
// handle es el del router del catálogo; getActor(req) → la sesión resuelta o null.
function mountPublicSide(router, { prefix, publicSide = null, handle, getActor }) {
  const limits = publicSide ? publicSide.limits || createPublicLimits() : null;
  const take = (name, key, n = 1) => {
    const ms = limits.take(name, key, n);
    if (ms) throw rateLimited(ms);
  };
  mountBlocks(router, prefix, handle, signedBlocks({ publicSide, take }));

  // Los orígenes sin sesión se cuentan por un HMAC de su IP con una clave de este proceso: la IP no se guarda.
  const originSalt = crypto.randomBytes(32);
  const originOf = (ip) =>
    crypto
      .createHmac('sha256', originSalt)
      .update(String(ip ?? ''))
      .digest('hex');
  const visitor =
    (rule, run, { status, items } = {}) =>
    async (req, res) => {
      try {
        if (!publicSide) throw notFound('route');
        const actor = getActor(req, null);
        const viewerId = actor && typeof actor.userId === 'string' && actor.userId ? actor.userId : null;
        const key = viewerId ? `u:${viewerId}` : `o:${originOf(req.ip)}`;
        const suffix = viewerId ? SIGNED : '';
        const b = bodyOf(req);
        take(rule + suffix, key);
        if (items) take('accessItems' + suffix, key, items(b));
        sendResult(res, await run({ viewerId, at: { handle: req.params.handle }, params: req.params, query: req.query, b, ip: req.ip }), {
          status,
        });
      } catch (error) {
        if (error instanceof CatalogAuthorityError && error.status === 404 && !res.headersSent) {
          res.status(404).json(NOT_FOUND_BODY);
          return;
        }
        failRequest(res, error, 'catalog-public');
      }
    };
  for (const [method, path, rule, run, options] of visitorRows(publicSide))
    router[method](`${prefix}/public/profiles/:handle${path}`, visitor(rule, run, options));
}

module.exports = { PUBLIC_LIMITS, NOT_FOUND_BODY, createPublicLimits, mountPublicSide };
