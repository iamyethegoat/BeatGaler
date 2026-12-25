'use strict';
// T06 — Rutas HTTP /catalog/v1 de lectura (CONTRATO C5, NATIVO r2.1 §3.3, C12-r4). Solo glue HTTP: autenticación Cloud
// existente (server-side), delegación a authority/queries y mapeo estable de errores. No importa transporte ni Telegram.
//  - GET  /catalog/v1/context                      resolveContext (solo lectura) → 200 | 404 LIBRARY_NOT_PROVISIONED | 409 | 503
//  - POST /catalog/v1/library/provision            provisionLibrary idempotente → 201 {created:true} | 200 {created:false} | 409 | 503
//  - GET  /catalog/v1/beats                        lista keyset (cursor/edge=last/resumeCursor) → 200 | 400 | 409 CURSOR_STALE | 413 | 503
//  - GET  /catalog/v1/beats/:id                    detalle (ETag débil por versión) → 200 | 404
//  - GET  /catalog/v1/beats/:id/files              versiones/partes visibles (≤100) → 200 | 404
//  - GET  /catalog/v1/navigation/legacy            resolver bgPage acotado (C12 §5.2) → 200 | 400 LEGACY_OFFSET_INVALID | 409
//    LEGACY_OFFSET_UNRESOLVABLE
//  - GET  /catalog/v1/facets                       facetas globales (C12-r4 §6)
//  - POST /catalog/v1/query-sets, GET /:id, POST /:id/cancel, POST /:id/release   conjuntos (C12-r4 §3); los pasos los programa T10
//  - E77: ninguna ruta recibe ni sirve bytes de archivos. Los archivos (MASTER, WAV, portada, PROJECT, MAIN) viajan navegador ↔ Telegram por
//    Direct B: send-ticket → envío del navegador → direct-receipt. Todos los cuerpos son JSON.
//  - GET/PUT /catalog/v1/publisher/presets         presets de metadatos del Publisher (P-4b): documento por biblioteca con versión → 200 | 400 | 409
//    | 428
//  - GET/POST /catalog/v1/publisher/permits         permisos de publicación (P-6/P-7): qué se publicó, uso y límites; conceder un lote → 200 | 400 |
//    409 | 428
//  - Puertas (Ola 2, BEATGALER_DOORS_ENABLED; apagada → 404 NOT_FOUND): POST /shared/:ownerId/beats/:beatId/files/:slotKey/access {doorToken?}.
//  - Quick Packs y enlaces (Ola 3, misma bandera): GET /shares, POST /packs, GET|PATCH /packs/:packId, POST /packs/:packId/beats,
//    POST /packs/:packId/beats/remove, POST /packs/:packId/delete, POST /beats/:beatId/link, PATCH /links/:linkId. /context anuncia
//    capabilities.sharing solo si además existe la API pública /share/v1 (share-routes.js, montada aparte y sin sesión).
//  - Copias guardadas (Ola 5, BEATGALER_SOCIAL_ENABLED; apagada → 404 NOT_FOUND): POST /copies {ownerId, beatId, doorToken?} guarda en la
//    biblioteca de la sesión un beat compartido que permite descarga → 201 | 200 (repetición) | 404 | 409 ALREADY_SAVED, COPY_LIMIT, SOURCE_CHANGED.
//  - Perfiles, carpetas, foto, denuncias y galería pública (Ola 4, misma bandera): public-routes.js las monta en este router. Con ellas,
//    PATCH /beats/:id y BULK_PATCH aceptan `sharing: {privacy}` y /context anuncia capabilities.profile, folders, visibility y reports.
//  - Historial (Ola 6, BEATGALER_HISTORY_ENABLED; apagada → 404 NOT_FOUND antes de leer nada): el dueño, sobre su biblioteca (el
//    colaborador lo lee por su permiso, abajo).
//    GET /beats/:id/history, GET /beats/:id/history/:historyId, POST /beats/:id/history/:historyId/files/:slotKey/access y
//    POST /beats/:id/history/:historyId/restore (Idempotency-Key, era/época, If-Match "N", {keepCurrentName?: true}).
//  - Ola 7 (BEATGALER_STORE_ENABLED): /context anuncia capabilities.store solo con la tienda encendida (/store/v1, store/routes.js, aparte).
//  - Ola 8 (BEATGALER_LOOKS_ENABLED): /context anuncia capabilities.looks cuando /looks/v1 está montado (looks/routes.js, aparte).
//  - Cowork (Ola 6, además BEATGALER_COWORK_ENABLED; apagada → 404): GET /cowork, GET /cowork/folders (carpetas compartidas conmigo),
//    invitaciones y enlaces (solo de carpetas desde el 19-dic-2026: uno de beat → 400 SCOPE_FOLDER_ONLY), respuestas y cierres de un
//    permiso (If-Match "N" del permiso), lecturas y PATCH del colaborador sobre el beat del dueño y sus operaciones REPLACE con Direct B,
//    el historial del beat por el permiso (GET /cowork/:grantId/beats/:beatId/history[/:historyId[/files/:slotKey/access]] y
//    POST …/history/:historyId/restore {grantVersion, keepCurrentName?}: el colaborador también restaura, salvo la puntuación del dueño) y
//    sus estrellas personales (PATCH /cowork/:grantId/beats/:beatId/rating {rating}; decisiones del propietario, 19-dic-2026).
//    El actor sale siempre de la sesión; el dueño, del permiso validado. A quien no es el dueño, el plan del dueño nunca se le revela:
//    PLAN_REQUIRED se responde como el mismo 404. Las órdenes del colaborador llevan la era y la época de la biblioteca del DUEÑO.
// Todo error se responde como JSON {error, code, detail}; nunca 200 vacío ante error (C5).
// Cualquier entrada con cerco legacy (410 LEGACY_CLIENT_UNSUPPORTED) no pasa por aquí: estas rutas son solo nativas.

const express = require('express');
const { CatalogAuthorityError } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { LIMITS } = require('./list-request');
const { BATCH_MAX, BODY_METADATA_BYTES, BODY_BATCH_BYTES } = require('./commands');
const { mountPublicSide } = require('./public-routes');
const { recordError } = require('../error-log');

const CATALOG_PREFIX = '/catalog/v1';
// Límites anunciados en /context: los mismos que aplican queries y commands.
const API_LIMITS = Object.freeze({
  listDefault: LIMITS.LIMIT_DEFAULT,
  listMax: LIMITS.LIMIT_MAX,
  filesMax: LIMITS.FILES_LIMIT_MAX,
  facetsMax: LIMITS.FACETS_LIMIT_MAX,
  batchMax: BATCH_MAX,
  bodyMetadataBytes: BODY_METADATA_BYTES,
  bodyBatchBytes: BODY_BATCH_BYTES,
  pageBytes: LIMITS.PAGE_MAX_BYTES,
  legacyOffsetMax: LIMITS.LEGACY_OFFSET_MAX,
});

function respondError(res, error) {
  if (error instanceof CatalogAuthorityError || error instanceof CatalogQueryError) {
    // La espera llega en el detalle como retry_after_ms, retryAfterMs o, con una fecha, retryAt.
    const d = error.detail || {};
    const ra = Number(d.retry_after_ms ?? d.retryAfterMs ?? (d.retryAt ? Date.parse(d.retryAt) - Date.now() : NaN));
    if (Number.isFinite(ra) && ra > 0) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(ra / 1000))));
    return res.status(error.status).json({ error: error.message, code: error.code, detail: error.detail || {} });
  }
  if (error && error.code === 'CATALOG_TENANT_REQUIRED')
    return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'UNAUTHENTICATED' });
  // Error inesperado: nunca 200 ni lista vacía; 500 con mensaje opaco.
  return res.status(500).json({ error: 'catalog request failed', code: 'CATALOG_INTERNAL_ERROR' });
}

// Cabeceras de escritura C5: Idempotency-Key, X-Catalog-Era, X-Catalog-Epoch (ausentes → 428 PRECONDITION_REQUIRED).
function writeHeaders(req) {
  const key = req.get('idempotency-key');
  const era = req.get('x-catalog-era');
  const epoch = req.get('x-catalog-epoch');
  if (!key || !era || !epoch)
    throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'Idempotency-Key, X-Catalog-Era and X-Catalog-Epoch headers are required', {
      missing: [!key && 'Idempotency-Key', !era && 'X-Catalog-Era', !epoch && 'X-Catalog-Epoch'].filter(Boolean),
    });
  return { idempotencyKey: key, era, epoch };
}
function eraHeaders(req) {
  const era = req.get('x-catalog-era');
  const epoch = req.get('x-catalog-epoch');
  if (!era || !epoch)
    throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'X-Catalog-Era and X-Catalog-Epoch headers are required', {});
  return { era, epoch };
}
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

// If-Match de una puerta: su versión, con o sin comillas (también W/"…"). Sin cabecera → undefined y el almacén responde 428.
function ifMatchVersion(req) {
  const raw = req.get('if-match');
  if (raw === undefined) return undefined;
  return String(raw)
    .trim()
    .replace(/^W\//, '')
    .replace(/^"(.*)"$/, '$1');
}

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
const COWORK_REPLACE_FIELDS = Object.freeze(['kind', 'parts', 'keys', 'metadata', 'beatId', 'expectedVersion']);

function createCatalogRouter({
  authority = null,
  queries = null,
  commands = null,
  operations = null,
  direct = null,
  drawers = null,
  doors = null,
  social = null,
  copies = null,
  playback = null,
  media = null,
  purge = null,
  prefixPacks = null,
  publisherPresets = null,
  publishPermits = null,
  publicSide = null,
  history = null,
  cowork = null,
  looks = null,
  store = null,
  authenticate,
  getActor,
} = {}) {
  if (typeof authenticate !== 'function') throw new Error('createCatalogRouter requires authenticate(req, res) → user | null');
  // E5 (PD): every catalog route needs the actor of the live session ({ userId, sessionHash }).
  if (typeof getActor !== 'function') throw new Error('createCatalogRouter requires getActor(req, user) → actor | null');
  const router = express.Router();
  router.use(CATALOG_PREFIX, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Sin autoridad nativa montada (flag apagado, control-plane json o sin PG): 503 CATALOG_UNAVAILABLE en toda la API (C1 flags).
  if (!authority || !queries) {
    router.use(CATALOG_PREFIX, (_req, res) =>
      res
        .status(503)
        .json({ error: 'catalog is unavailable (NOT_MOUNTED)', code: 'CATALOG_UNAVAILABLE', detail: { reason: 'NOT_MOUNTED' } }),
    );
    return router;
  }

  // Único punto que decide qué biblioteca se toca: hoy siempre la del usuario de la sesión, y cada servicio limita su SQL a ese tenant.
  // Las futuras «puertas» de lectura (perfil, enlace, pack, inbox, cowork, compra) se resolverán aquí, no dentro de cada servicio.
  const tenantOf = (actor) => actor.userId;
  const handle = (fn) => async (req, res) => {
    const user = authenticate(req, res);
    if (!user) return; // 401 ya respondido por la autenticación existente
    const actor = getActor(req, user);
    if (!actor || actor.userId !== String(user.id) || !/^[0-9a-f]{64}$/.test(String(actor.sessionHash))) {
      return res.status(401).json({ error: 'Session expired. Sign in again.' });
    }
    try {
      const result = await fn(req, res, tenantOf(actor), actor);
      if (result && !res.headersSent) res.status(result.status || 200).json(result.body);
    } catch (error) {
      if ((!(error instanceof CatalogAuthorityError) && !(error instanceof CatalogQueryError)) || error.status >= 500)
        recordError('catalog', error);
      if (!res.headersSent) respondError(res, error);
    }
  };

  // The same context shape from GET /context and from provisioning: a brand-new library must also announce Direct B.
  const withCapabilities = (context) => ({
    ...context,
    capabilities: {
      read: true,
      provision: false,
      mutate: false,
      operations: false,
      direct: Boolean(direct),
      prefixPacks: Boolean(prefixPacks),
      social: Boolean(social),
      ...(doors && social?.send && { inboxSend: true }),
      sharing: Boolean(doors && doors.shares && doors.sharePublic),
      profile: Boolean(publicSide),
      folders: Boolean(publicSide),
      visibility: Boolean(publicSide),
      reports: Boolean(publicSide),
      history: Boolean(history),
      cowork: Boolean(cowork),
      looks: Boolean(looks),
      ...(store && { store: true }),
    },
    limits: API_LIMITS,
  });
  router.get(
    `${CATALOG_PREFIX}/context`,
    handle(async (_req, _res, userId) => ({ body: withCapabilities(await authority.resolveContext({ userId })) })),
  );
  router.post(
    `${CATALOG_PREFIX}/library/provision`,
    handle(async (_req, _res, userId) => {
      // Ola 2: sin grupo propio. La biblioteca guarda sus archivos en cajones compartidos; sin un cajón abierto y un bot elegible → 503 y no
      // se crea nada.
      if (drawers) await drawers.assertReady();
      const r = await authority.provisionLibrary({ userId });
      return { status: r.created ? 201 : 200, body: { created: r.created, context: r.context && withCapabilities(r.context) } };
    }),
  );
  router.get(
    `${CATALOG_PREFIX}/beats`,
    handle(async (req, _res, userId) => ({ body: await queries.listBeats({ userId, query: req.query }) })),
  );
  router.get(
    `${CATALOG_PREFIX}/navigation/legacy`,
    handle(async (req, _res, userId) => ({ body: await queries.resolveLegacyNavigation({ userId, query: req.query }) })),
  );
  router.get(
    `${CATALOG_PREFIX}/facets`,
    handle(async (req, _res, userId) => ({ body: await queries.listFacets({ userId, query: req.query }) })),
  );
  router.get(
    `${CATALOG_PREFIX}/beats/:id`,
    handle(async (req, res, userId) => {
      const beat = await queries.getBeat({ userId, beatId: req.params.id });
      res.setHeader('ETag', beat.etag);
      return { body: beat };
    }),
  );
  router.get(
    `${CATALOG_PREFIX}/beats/:id/files`,
    handle(async (req, _res, userId) => ({ body: await queries.listBeatFiles({ userId, beatId: req.params.id, query: req.query }) })),
  );
  router.post(
    `${CATALOG_PREFIX}/query-sets`,
    handle(async (req, _res, userId) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const r = await queries.createQuerySet({
        userId,
        query: body.query && typeof body.query === 'object' ? body.query : {},
        consumer: body.consumer || {},
      });
      return { status: r.created ? 201 : 200, body: r };
    }),
  );
  router.get(
    `${CATALOG_PREFIX}/query-sets/:id`,
    handle(async (req, _res, userId) => ({ body: await queries.getQuerySet({ userId, setId: req.params.id }) })),
  );
  router.post(
    `${CATALOG_PREFIX}/query-sets/:id/cancel`,
    handle(async (req, _res, userId) => ({ body: await queries.cancelQuerySet({ userId, setId: req.params.id }) })),
  );
  router.post(
    `${CATALOG_PREFIX}/query-sets/:id/release`,
    handle(async (req, _res, userId) => ({ body: await queries.releaseQuerySet({ userId, setId: req.params.id }) })),
  );
  // Ola 4: `sharing` (público o privado) solo existe con el lado público montado; sin él, pedirlo es pedir algo que no existe.
  const sharingOf = (b) => {
    if (b.sharing === undefined) return {};
    if (!publicSide) throw notFound('route');
    return { sharing: b.sharing };
  };
  if (commands) {
    // T07 — mutaciones (C5/C6, r4 §4/§6). Validación antes de la transacción; errores estables; nunca Telegram.
    router.patch(
      `${CATALOG_PREFIX}/beats/:id`,
      handle(async (req, res, userId) => {
        const h = writeHeaders(req);
        const b = body(req);
        const r = await commands.patchBeat({
          userId,
          beatId: req.params.id,
          ...h,
          expectedVersion: b.expectedVersion,
          ifMatch: req.get('if-match') || null,
          patch: b.patch ?? b.set,
          ...sharingOf(b),
        });
        if (r.beat) res.setHeader('ETag', `W/"${r.beat.id.length}-${r.beat.version}"`);
        return { body: r };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/beats/trash`,
      handle(async (req, _res, userId) => ({ body: await commands.trashBeats({ userId, ...writeHeaders(req), items: body(req).items }) })),
    );
    router.post(
      `${CATALOG_PREFIX}/beats/restore`,
      handle(async (req, _res, userId) => ({
        body: await commands.restoreBeats({ userId, ...writeHeaders(req), items: body(req).items }),
      })),
    );
    router.post(
      `${CATALOG_PREFIX}/selections`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return {
          status: 201,
          body: await commands.createSelection({
            userId,
            ...eraHeaders(req),
            setId: b.setId,
            sort: b.sort ?? 'rating',
            defaultSelected: b.defaultSelected ?? false,
            consumerId: b.consumerId,
          }),
        };
      }),
    );
    router.get(
      `${CATALOG_PREFIX}/selections/:id`,
      handle(async (req, _res, userId) => {
        const beatIds = req.query.beatId === undefined ? [] : Array.isArray(req.query.beatId) ? req.query.beatId : [req.query.beatId];
        return { body: await commands.getSelection({ userId, selectionId: req.params.id, beatIds }) };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/selections/:id/ops`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return {
          body: await commands.applySelectionOp({
            userId,
            ...writeHeaders(req),
            selectionId: req.params.id,
            selectionVersion: b.selectionVersion,
            op: b.op,
          }),
        };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/selections/:id/release`,
      handle(async (req, _res, userId) => ({
        body: await commands.releaseSelection({ userId, ...eraHeaders(req), selectionId: req.params.id }),
      })),
    );
    router.post(
      `${CATALOG_PREFIX}/tags/rename/preview`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return { body: await commands.previewTagRename({ userId, from: b.from, to: b.to }) };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/tags/rename`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        const r = await commands.createOperation({ userId, ...writeHeaders(req), kind: 'TAG_RENAME', rename: { from: b.from, to: b.to } });
        return { status: r.created ? 201 : 200, body: r };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/operations`,
      handle(async (req, res, userId) => {
        const b = body(req);
        if (b.kind === 'PURGE') {
          // T15 — purge durable C9: intención → 202 (ENUMERATING); el worker enumera/borra con journal; nunca delete directo del cliente.
          if (!purge) return { status: 501, body: { error: 'purge is not mounted', code: 'NOT_IMPLEMENTED' } };
          const h = writeHeaders(req);
          const r = await purge.requestPurge({
            userId,
            ...h,
            scope: Array.isArray(b.beatIds) ? 'ITEMS' : b.scope || 'ALL_TRASH',
            beatIds: Array.isArray(b.beatIds) ? b.beatIds : null,
          });
          return { status: r.created ? 202 : 200, body: r };
        }
        if (['IMPORT', 'REPLACE'].includes(b.kind)) {
          if (!operations) return { status: 501, body: { error: 'transfer operations are not mounted', code: 'NOT_IMPLEMENTED' } };
          const r = await operations.createOperation({ userId, ...writeHeaders(req), intent: b });
          return { status: r.created ? 201 : 200, body: r };
        }
        if (!['BULK_PATCH', 'BULK_TRASH', 'BULK_RESTORE', 'TAG_RENAME'].includes(b.kind))
          return {
            status: 400,
            body: { error: `unknown operation kind ${String(b.kind)}`, code: 'INPUT_INVALID', detail: { reason: 'OPERATION_KIND' } },
          };
        const r = await commands.createOperation({
          userId,
          ...writeHeaders(req),
          kind: b.kind,
          selectionId: b.selectionId,
          selectionVersion: b.selectionVersion,
          patch: b.patch,
          rename: b.rename,
          tagsOp: b.tagsOp,
          ...sharingOf(b),
        });
        return { status: r.created ? 201 : 200, body: r };
      }),
    );
    const isTransfer = (id) => typeof id === 'string' && id.startsWith('top-');
    const isPurge = (id) => typeof id === 'string' && id.startsWith('op-purge-');
    router.get(
      `${CATALOG_PREFIX}/operations/:id`,
      handle(async (req, _res, userId) => {
        if (isPurge(req.params.id)) {
          if (!purge) throw notFound('operation');
          return { body: await purge.getPurge({ userId, purgeId: req.params.id }) };
        }
        if (isTransfer(req.params.id)) {
          if (!operations) throw notFound('operation');
          return { body: await operations.getOperation({ userId, operationId: req.params.id }) };
        }
        return {
          body: await commands.getOperation({
            userId,
            operationId: req.params.id,
            detailsAfter: typeof req.query.detailsAfter === 'string' ? req.query.detailsAfter : null,
          }),
        };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/operations/:id/cancel`,
      handle(async (req, _res, userId) => {
        if (isPurge(req.params.id) && purge)
          return { body: await purge.cancelPurge({ userId, ...eraHeaders(req), purgeId: req.params.id }) };
        if (isTransfer(req.params.id) && operations)
          return { body: await operations.cancelOperation({ userId, ...eraHeaders(req), operationId: req.params.id }) };
        return { body: await commands.cancelOperation({ userId, ...eraHeaders(req), operationId: req.params.id }) };
      }),
    );
    if (operations) {
      // Transferencias (C7): commit idempotente (202/200/409) y renovar la reserva.
      router.post(
        `${CATALOG_PREFIX}/operations/:id/commit`,
        handle(async (req, _res, userId) => {
          const r = await operations.commitOperation({ userId, ...eraHeaders(req), operationId: req.params.id });
          return { status: r.status, body: r.operation };
        }),
      );
      router.post(
        `${CATALOG_PREFIX}/operations/:id/reservation/renew`,
        handle(async (req, _res, userId) => ({
          body: await operations.renewReservation({ userId, ...eraHeaders(req), operationId: req.params.id }),
        })),
      );
    }
    if (operations && direct) {
      // Direct B (E70) — plano de datos navegador↔Telegram. La sesión no entrega credenciales permanentes; el ticket fija random_id y despacho ANTES
      // del efecto; el recibo del navegador es un candidato que verifica el worker (PROVIDER). E77: único transporte de archivos (PROJECT incluido);
      // el Cloud no recibe bytes. El ticket ata el envío al bot del arriendo de esta sesión web (C7.8): sessionId en el cuerpo, la sesión web la pone
      // el servidor.
      router.post(
        `${CATALOG_PREFIX}/operations/:id/parts/:partKey/send-ticket`,
        handle(async (req, _res, userId, actor) => ({
          status: 201,
          body: await direct.issueSendTicket({
            userId,
            webSessionHash: actor.sessionHash,
            sessionId: body(req).sessionId ?? null,
            ...eraHeaders(req),
            operationId: req.params.id,
            partKey: req.params.partKey,
          }),
        })),
      );
      router.post(
        `${CATALOG_PREFIX}/operations/:id/parts/:partKey/send-report`,
        handle(async (req, _res, userId) => {
          const b = body(req);
          return {
            body: await direct.reportSend({
              userId,
              ...eraHeaders(req),
              operationId: req.params.id,
              partKey: req.params.partKey,
              attempt: b.attempt,
              outcome: b.outcome,
              code: b.code ?? null,
              retryAfterMs: b.retryAfterMs ?? null,
            }),
          };
        }),
      );
      router.put(
        `${CATALOG_PREFIX}/operations/:id/parts/:partKey/direct-receipt`,
        handle(async (req, _res, userId) => {
          const b = body(req);
          return {
            body: await direct.submitReceipt({
              userId,
              ...eraHeaders(req),
              operationId: req.params.id,
              partKey: req.params.partKey,
              attempt: b.attempt,
              receipt: b.receipt,
            }),
          };
        }),
      );
    }
  }
  if (prefixPacks) {
    // E75 — MAIN de prefijos: SOLO metadatos y autorización (el navegador construye y sube el documento por Direct B; el Cloud no ve sus bytes).
    router.get(
      `${CATALOG_PREFIX}/prefix-packs/manifest`,
      handle(async (_req, _res, userId) => ({ body: await prefixPacks.manifest({ userId }) })),
    );
    router.post(
      `${CATALOG_PREFIX}/prefix-packs/main`,
      handle(async (req, _res, userId, actor) => {
        const b = body(req);
        return {
          status: 201,
          body: await prefixPacks.beginMain({
            userId,
            webSessionHash: actor.sessionHash,
            sessionId: b.sessionId ?? null,
            ...eraHeaders(req),
            packId: b.packId,
            baseVersion: b.baseVersion,
            plainSize: b.plainSize,
            sizeBytes: b.sizeBytes,
            sha256: b.sha256,
            keyId: b.keyId,
            key: b.key,
            entries: b.entries,
          }),
        };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/prefix-packs/main/:packId/publish`,
      handle(async (req, _res, userId) => ({
        body: await prefixPacks.publishMain({ userId, ...eraHeaders(req), packId: req.params.packId, receipt: body(req).receipt }),
      })),
    );
    router.post(
      `${CATALOG_PREFIX}/prefix-packs/main/:packId/cancel`,
      handle(async (req, _res, userId) => ({
        body: await prefixPacks.cancelMain({ userId, ...eraHeaders(req), packId: req.params.packId, code: body(req).code ?? null }),
      })),
    );
  }
  if (publisherPresets) {
    // P-4b — presets del Publisher: el documento entero, con la versión leída como condición para guardar.
    router.get(
      `${CATALOG_PREFIX}/publisher/presets`,
      handle(async (_req, _res, userId) => ({ body: await publisherPresets.get({ userId }) })),
    );
    router.put(
      `${CATALOG_PREFIX}/publisher/presets`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return { body: await publisherPresets.put({ userId, ...eraHeaders(req), presets: b.presets, expectedVersion: b.expectedVersion }) };
      }),
    );
  }
  if (publishPermits) {
    // P-6/P-7 — permisos de publicación: el plan decide cuántos vídeos; el registro avisa de duplicados.
    router.get(
      `${CATALOG_PREFIX}/publisher/permits`,
      handle(async (_req, _res, userId) => ({ body: await publishPermits.status({ userId }) })),
    );
    router.post(
      `${CATALOG_PREFIX}/publisher/permits`,
      handle(async (req, _res, userId) => ({
        body: await publishPermits.grant({ userId, ...eraHeaders(req), beatIds: body(req).beatIds }),
      })),
    );
  }
  if (direct) {
    // Una ruta, tres cuerpos: {} reserva un arriendo; {sessionId} lo renueva (o lo traspasa); {sessionId, tempAuthMetadata, rebind?} lo vincula.
    router.post(
      `${CATALOG_PREFIX}/direct/session`,
      handle(async (req, _res, userId, actor) => {
        const b = body(req);
        return {
          body: await direct.startSession({
            userId,
            webSessionHash: actor.sessionHash,
            sessionId: b.sessionId ?? null,
            tempAuthMetadata: b.tempAuthMetadata ?? null,
            rebind: b.rebind === true,
          }),
        };
      }),
    );
    // Libera el arriendo. La clave temporal no se puede revocar en el servidor: caduca sola (≤15 min).
    router.post(
      `${CATALOG_PREFIX}/direct/session/stop`,
      handle(async (req, _res, userId, actor) => ({
        body: await direct.stopSession({ userId, webSessionHash: actor.sessionHash, sessionId: body(req).sessionId ?? null }),
      })),
    );
  }
  if (playback) {
    // T14 — rondas Shuffle persistidas (r4 §5) y vecinos de orden (I2). El cliente nunca recibe la permutación ni los IDs del conjunto.
    router.post(
      `${CATALOG_PREFIX}/playback/rounds`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return {
          status: 201,
          body: await playback.startRound({
            userId,
            ...eraHeaders(req),
            setId: b.setId,
            currentBeatId: b.currentBeatId ?? null,
            consumerId: b.consumerId,
            fromRoundId: b.fromRoundId ?? null,
          }),
        };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/playback/rounds/:id/next`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return {
          body: await playback.nextInRound({
            userId,
            ...eraHeaders(req),
            roundId: req.params.id,
            sequence: b.sequence,
            idempotencyKey: b.idempotencyKey ?? req.get('idempotency-key'),
          }),
        };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/playback/rounds/:id/consume`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return {
          body: await playback.consumeInRound({
            userId,
            ...eraHeaders(req),
            roundId: req.params.id,
            beatId: b.beatId,
            sequence: b.sequence,
            idempotencyKey: b.idempotencyKey ?? req.get('idempotency-key'),
          }),
        };
      }),
    );
    router.post(
      `${CATALOG_PREFIX}/playback/rounds/:id/release`,
      handle(async (req, _res, userId) => ({ body: await playback.releaseRound({ userId, ...eraHeaders(req), roundId: req.params.id }) })),
    );
    router.get(
      `${CATALOG_PREFIX}/query-sets/:id/neighbor`,
      handle(async (req, _res, userId) => ({
        body: await playback.neighbor({
          userId,
          setId: req.params.id,
          beatId: typeof req.query.beatId === 'string' ? req.query.beatId : null,
          direction: req.query.direction,
          sort: typeof req.query.sort === 'string' ? req.query.sort : 'manual',
          order: typeof req.query.order === 'string' ? req.query.order : 'asc',
        }),
      })),
    );
  }
  if (media) {
    // T14/E77 — acceso a medios por referencia SQL (§8.6): autorización y referencia directa por parte; los bytes los lee el navegador de Telegram.
    router.post(
      `${CATALOG_PREFIX}/files/:fileId/access`,
      handle(async (req, _res, userId) => ({
        status: 201,
        body: await media.issueAccess({ userId, fileId: req.params.fileId, epoch: req.get('x-catalog-epoch') || null }),
      })),
    );
    router.post(
      `${CATALOG_PREFIX}/files/:fileId/parts/:partIndex/bytes`,
      handle(async (req, _res, userId) => {
        const b = body(req);
        return {
          body: await media.confirmBytes({
            userId,
            fileId: req.params.fileId,
            partIndex: /^[0-9]{1,6}$/.test(req.params.partIndex) ? Number(req.params.partIndex) : -1,
            sha256: b.sha256,
            size: b.size,
          }),
        };
      }),
    );
  }
  // Puertas (Ola 2): registradas siempre; con la bandera apagada (doors = null) responden 404 como un recurso que no existe.
  const withDoors = (fn) =>
    handle(async (req, res, userId, actor) => {
      if (!doors) throw notFound('route');
      return fn(req, res, userId, actor);
    });
  // Ola 6: {grantId} pide el acceso como colaborador de ese permiso (sin token); sin Cowork, el mismo 404 que una ruta inexistente.
  router.post(
    `${CATALOG_PREFIX}/shared/:ownerId/beats/:beatId/files/:slotKey/access`,
    withDoors(async (req, _res, userId) => {
      const b = body(req);
      const grantId = b.grantId ?? null;
      if (grantId !== null && !cowork) throw notFound('route');
      return {
        status: 201,
        body: await doors.sharedMedia.issueSharedAccess({
          viewerId: userId,
          ownerId: req.params.ownerId,
          beatId: req.params.beatId,
          slotKey: req.params.slotKey,
          doorToken: b.doorToken ?? null,
          ...(grantId !== null && { grantId }),
        }),
      };
    }),
  );
  router.post(
    `${CATALOG_PREFIX}/inbox/send`,
    withDoors(async (req, _res, userId) => {
      if (!social?.send) throw notFound('route');
      const { beatIds, toUserIds } = body(req);
      return { status: 201, body: await social.send({ userId, ...writeHeaders(req), beatIds, toUserIds }) };
    }),
  );
  // Quick Packs y enlaces de un beat (Ola 3, §3.2): las mismas reglas de órdenes; el token nunca viaja, solo su ruta (/p/…, /l/…).
  const withShares = (fn) => withDoors((req, res, userId) => fn(req, res, userId, (cmd) => ({ userId, ...writeHeaders(req), ...cmd })));
  router.get(
    `${CATALOG_PREFIX}/shares`,
    withShares(async (_req, _res, userId) => ({ body: await doors.shares.summary({ userId }) })),
  );
  router.post(
    `${CATALOG_PREFIX}/packs`,
    withShares(async (req, _res, _userId, order) => {
      const b = body(req);
      return {
        status: 201,
        body: await doors.shares.createPack(order({ title: b.title, beatIds: b.beatIds, selection: b.selection, expires: b.expires })),
      };
    }),
  );
  router.get(
    `${CATALOG_PREFIX}/packs/:packId`,
    withShares(async (req, res, userId) => {
      const pack = await doors.shares.getPack({ userId, packId: req.params.packId });
      res.setHeader('ETag', `"${pack.version}"`);
      return { body: pack };
    }),
  );
  const packChange = (req) => ({ packId: req.params.packId, expectedVersion: ifMatchVersion(req) });
  router.patch(
    `${CATALOG_PREFIX}/packs/:packId`,
    withShares(async (req, _res, _userId, order) => ({
      body: await doors.shares.updatePack(order({ ...packChange(req), title: body(req).title, linkOn: body(req).linkOn })),
    })),
  );
  router.post(
    `${CATALOG_PREFIX}/packs/:packId/beats`,
    withShares(async (req, _res, _userId, order) => ({
      body: await doors.shares.addPackBeats(order({ ...packChange(req), beatIds: body(req).add })),
    })),
  );
  router.post(
    `${CATALOG_PREFIX}/packs/:packId/beats/remove`,
    withShares(async (req, _res, _userId, order) => ({
      body: await doors.shares.removePackBeats(order({ ...packChange(req), beatIds: body(req).remove })),
    })),
  );
  router.post(
    `${CATALOG_PREFIX}/packs/:packId/delete`,
    withShares(async (req, _res, _userId, order) => ({ body: await doors.shares.deletePack(order(packChange(req))) })),
  );
  router.post(
    `${CATALOG_PREFIX}/beats/:beatId/link`,
    withShares(async (req, _res, _userId, order) => ({ body: await doors.shares.linkForBeat(order({ beatId: req.params.beatId })) })),
  );
  router.patch(
    `${CATALOG_PREFIX}/links/:linkId`,
    withShares(async (req, _res, _userId, order) => ({
      body: await doors.shares.updateLink(
        order({
          linkId: req.params.linkId,
          expectedVersion: ifMatchVersion(req),
          linkOn: body(req).linkOn,
        }),
      ),
    })),
  );
  // Copias guardadas (Ola 5): registrada siempre; sin amigos ni Inbox (copies = null) responde 404 como un recurso que no existe.
  router.post(
    `${CATALOG_PREFIX}/copies`,
    handle(async (req, _res, userId) => {
      if (!copies) throw notFound('route');
      const b = body(req);
      const grantId = b.grantId ?? null;
      if (grantId !== null && !cowork) throw notFound('route');
      const r = await copies.saveCopy({
        userId,
        ...writeHeaders(req),
        ownerId: b.ownerId,
        beatId: b.beatId,
        doorToken: b.doorToken ?? null,
        ...(grantId !== null && { grantId }),
      });
      return { status: r.replay ? 200 : 201, body: r };
    }),
  );
  mountOla6(router, { history, cowork, operations, direct, handle });
  mountPublicSide(router, { prefix: CATALOG_PREFIX, publicSide, handle, getActor, writeHeaders, body, respondError });
  // Rutas del contrato aún no implementadas (T15/T16): 501 explícito, nunca un éxito ficticio.
  router.use(CATALOG_PREFIX, (req, res) =>
    res.status(501).json({ error: `${req.method} ${req.originalUrl.split('?')[0]} is not implemented yet`, code: 'NOT_IMPLEMENTED' }),
  );
  return router;
}

// ---------- Ola 6: historial (dueño) y Cowork (dueño y colaborador) ----------
// Registradas siempre (el contrato las lista): con su bandera apagada (servicio null) responden 404 NOT_FOUND antes de leer cabeceras,
// cuerpo o SQL. El actor y la sesión web salen de la sesión (`handle`); del cuerpo solo se toman los campos nombrados.
function mountOla6(router, { history, cowork, operations, direct, handle }) {
  const P = CATALOG_PREFIX;
  const gate = (service) => (fn) =>
    handle(async (req, res, userId, actor) => {
      if (!service()) throw notFound('route');
      return fn(req, res, userId, actor);
    });
  const withHistory = gate(() => history);
  const withCowork = gate(() => cowork);
  const withCoworkOps = gate(() => cowork && operations?.cowork);
  const withCoworkDirect = gate(() => cowork && operations?.cowork && direct?.cowork);
  // Quien no es el dueño no distingue un plan ausente del dueño de cualquier otra negativa.
  const asGuest = async (promise) => {
    try {
      return await promise;
    } catch (error) {
      if (error?.code === 'PLAN_REQUIRED') throw notFound('cowork');
      throw error;
    }
  };
  const ifMatch = (req) => req.get('if-match') ?? null;
  const strongEtag = (res, version) => {
    if (typeof version === 'string') res.setHeader('ETag', `"${version}"`);
  };
  const created = (r) => ({ status: r.replay ? 200 : 201, body: r });

  // Historial: solo el dueño (la sesión elige su biblioteca). La lista lleva la versión actual como ETag fuerte, la que pide restaurar.
  router.get(
    `${P}/beats/:id/history`,
    withHistory(async (req, res, userId) => {
      const r = await history.listHistory({
        userId,
        beatId: req.params.id,
        epoch: req.get('x-catalog-epoch') ?? null,
        limit: queryLimit(req),
        cursor: queryValue(req, 'cursor') ?? null,
      });
      strongEtag(res, r.currentVersion);
      return { body: r };
    }),
  );
  router.get(
    `${P}/beats/:id/history/:historyId`,
    withHistory(async (req, _res, userId) => ({
      body: await history.getHistory({
        userId,
        beatId: req.params.id,
        historyId: req.params.historyId,
        epoch: req.get('x-catalog-epoch') ?? null,
      }),
    })),
  );
  router.post(
    `${P}/beats/:id/history/:historyId/files/:slotKey/access`,
    withHistory(async (req, _res, userId) => ({
      status: 201,
      body: await history.issueHistoryAccess({
        userId,
        beatId: req.params.id,
        historyId: req.params.historyId,
        slotKey: req.params.slotKey,
        epoch: req.get('x-catalog-epoch') ?? null,
      }),
    })),
  );
  router.post(
    `${P}/beats/:id/history/:historyId/restore`,
    withHistory(async (req, res, userId) => {
      const r = await history.restore({
        userId,
        ...writeHeaders(req),
        beatId: req.params.id,
        historyId: req.params.historyId,
        ifMatch: ifMatch(req),
        keepCurrentName: body(req).keepCurrentName,
      });
      strongEtag(res, r.version);
      return { body: r };
    }),
  );

  // Cowork: permisos. side=mine (los que concedí) | received (los que me concedieron).
  router.get(
    `${P}/cowork`,
    withCowork(async (req, _res, userId) => ({
      body: await cowork.grants.list({
        userId,
        side: queryValue(req, 'side'),
        limit: queryLimit(req),
        cursor: queryValue(req, 'cursor') ?? null,
        grantId: queryValue(req, 'grantId') ?? null,
      }),
    })),
  );
  // Las carpetas compartidas conmigo (Ola 6: solo se colabora en carpetas), con su portada y la ficha del dueño.
  router.get(
    `${P}/cowork/folders`,
    withCowork(async (_req, _res, userId) => ({ body: await asGuest(cowork.reads.listFolders({ userId })) })),
  );
  router.post(
    `${P}/cowork/invites`,
    withCowork(async (req, _res, userId) => {
      const b = body(req);
      return created(
        await cowork.grants.invite({
          userId,
          ...writeHeaders(req),
          friendId: b.friendId,
          beatId: b.beatId ?? null,
          folderId: b.folderId ?? null,
        }),
      );
    }),
  );
  router.post(
    `${P}/cowork/links`,
    withCowork(async (req, _res, userId) => {
      const b = body(req);
      return created(
        await cowork.grants.inviteLink({ userId, ...writeHeaders(req), beatId: b.beatId ?? null, folderId: b.folderId ?? null }),
      );
    }),
  );
  // El token del enlace viaja solo en el cuerpo (nunca en la URL ni en los logs). Aceptar usa la era y la época que dio la vista previa.
  router.post(
    `${P}/cowork/links/preview`,
    withCowork(async (req, _res, userId) => ({ body: await asGuest(cowork.grants.previewLink({ userId, token: body(req).token })) })),
  );
  router.post(
    `${P}/cowork/links/accept`,
    withCowork(async (req, _res, userId) => ({
      body: await asGuest(cowork.grants.acceptLink({ userId, ...writeHeaders(req), token: body(req).token })),
    })),
  );
  for (const op of ['accept', 'decline', 'leave', 'revoke', 'cancel']) {
    const guest = ['accept', 'decline', 'leave'].includes(op);
    router.post(
      `${P}/cowork/:grantId/${op}`,
      withCowork(async (req, _res, userId) => {
        const order = cowork.grants[op]({ userId, ...writeHeaders(req), grantId: req.params.grantId, ifMatch: ifMatch(req) });
        return { body: await (guest ? asGuest(order) : order) };
      }),
    );
  }

  // Cowork: el colaborador lee y edita el beat del dueño. Las lecturas dan la versión del beat como ETag fuerte (If-Match del PATCH y del
  // REPLACE), la del permiso (grantVersion) y la era y la época de la biblioteca del dueño.
  router.get(
    `${P}/cowork/:grantId/beats`,
    withCowork(async (req, _res, userId) => ({
      body: await asGuest(
        cowork.reads.listBeats({ userId, grantId: req.params.grantId, limit: queryLimit(req), cursor: queryValue(req, 'cursor') ?? null }),
      ),
    })),
  );
  router.get(
    `${P}/cowork/:grantId/beats/:beatId`,
    withCowork(async (req, res, userId) => {
      const r = await asGuest(cowork.reads.getBeat({ userId, grantId: req.params.grantId, beatId: req.params.beatId }));
      strongEtag(res, r.beat.version);
      return { body: r };
    }),
  );
  // El historial del beat leído y restaurado por el colaborador (decisiones del propietario, 2026-12-19): el mismo que ve el dueño, por su
  // permiso; nunca las rutas del dueño. Restaurar es una orden como su PATCH (Idempotency-Key, era/época del dueño, If-Match de la versión
  // actual, grantVersion del cuerpo).
  const historyOf = (req, userId) => ({
    userId,
    grantId: req.params.grantId,
    beatId: req.params.beatId,
    epoch: req.get('x-catalog-epoch') ?? null,
  });
  router.get(
    `${P}/cowork/:grantId/beats/:beatId/history`,
    withCowork(async (req, res, userId) => {
      const r = await asGuest(
        cowork.history.listHistory({ ...historyOf(req, userId), limit: queryLimit(req), cursor: queryValue(req, 'cursor') ?? null }),
      );
      strongEtag(res, r.currentVersion);
      return { body: r };
    }),
  );
  router.get(
    `${P}/cowork/:grantId/beats/:beatId/history/:historyId`,
    withCowork(async (req, _res, userId) => ({
      body: await asGuest(cowork.history.getHistory({ ...historyOf(req, userId), historyId: req.params.historyId })),
    })),
  );
  router.post(
    `${P}/cowork/:grantId/beats/:beatId/history/:historyId/files/:slotKey/access`,
    withCowork(async (req, _res, userId) => ({
      status: 201,
      body: await asGuest(
        cowork.history.issueHistoryAccess({ ...historyOf(req, userId), historyId: req.params.historyId, slotKey: req.params.slotKey }),
      ),
    })),
  );
  router.post(
    `${P}/cowork/:grantId/beats/:beatId/history/:historyId/restore`,
    withCowork(async (req, res, userId) => {
      const b = body(req);
      const r = await asGuest(
        cowork.edits.restoreVersion({
          userId,
          ...writeHeaders(req),
          grantId: req.params.grantId,
          grantVersion: b.grantVersion,
          beatId: req.params.beatId,
          historyId: req.params.historyId,
          ifMatch: ifMatch(req),
          keepCurrentName: b.keepCurrentName,
        }),
      );
      strongEtag(res, r.version);
      return { body: r };
    }),
  );
  // Las estrellas personales del colaborador (0094): solo las suyas; nunca cambian la puntuación del dueño ni el beat.
  router.patch(
    `${P}/cowork/:grantId/beats/:beatId/rating`,
    withCowork(async (req, _res, userId) => ({
      body: await asGuest(
        cowork.ratings.rateBeat({ userId, grantId: req.params.grantId, beatId: req.params.beatId, rating: body(req).rating }),
      ),
    })),
  );
  router.patch(
    `${P}/cowork/:grantId/beats/:beatId`,
    withCowork(async (req, res, userId) => {
      const b = body(req);
      const r = await asGuest(
        cowork.edits.patchBeat({
          userId,
          ...writeHeaders(req),
          grantId: req.params.grantId,
          grantVersion: b.grantVersion,
          beatId: req.params.beatId,
          ifMatch: ifMatch(req),
          patch: b.patch,
        }),
      );
      strongEtag(res, r.version);
      return { body: r };
    }),
  );

  // Cowork: operaciones REPLACE del colaborador (las del dueño, con su permiso) y su Direct B con la sesión y el arriendo del colaborador.
  const opOf = (req, userId) => ({ userId, ...eraHeaders(req), grantId: req.params.grantId, operationId: req.params.id });
  router.post(
    `${P}/cowork/:grantId/operations`,
    withCoworkOps(async (req, _res, userId) => {
      const b = body(req);
      const r = await asGuest(
        operations.cowork.createOperation({
          userId,
          ...writeHeaders(req),
          grantId: req.params.grantId,
          grantVersion: b.grantVersion,
          ifMatch: ifMatch(req),
          intent: pick(b, COWORK_REPLACE_FIELDS),
        }),
      );
      return { status: r.created ? 201 : 200, body: r };
    }),
  );
  router.get(
    `${P}/cowork/:grantId/operations/:id`,
    withCoworkOps(async (req, _res, userId) => ({ body: await asGuest(operations.cowork.getOperation(opOf(req, userId))) })),
  );
  router.post(
    `${P}/cowork/:grantId/operations/:id/cancel`,
    withCoworkOps(async (req, _res, userId) => ({ body: await asGuest(operations.cowork.cancelOperation(opOf(req, userId))) })),
  );
  router.post(
    `${P}/cowork/:grantId/operations/:id/commit`,
    withCoworkOps(async (req, _res, userId) => {
      const r = await asGuest(operations.cowork.commitOperation(opOf(req, userId)));
      return { status: r.status, body: r.operation };
    }),
  );
  const partOf = (req, userId) => ({ ...opOf(req, userId), partKey: req.params.partKey });
  router.post(
    `${P}/cowork/:grantId/operations/:id/parts/:partKey/send-ticket`,
    withCoworkDirect(async (req, _res, userId, actor) => ({
      status: 201,
      body: await asGuest(
        direct.cowork.issueSendTicket({
          ...partOf(req, userId),
          webSessionHash: actor.sessionHash,
          sessionId: body(req).sessionId ?? null,
        }),
      ),
    })),
  );
  router.post(
    `${P}/cowork/:grantId/operations/:id/parts/:partKey/send-report`,
    withCoworkDirect(async (req, _res, userId) => {
      const b = body(req);
      return {
        body: await asGuest(
          direct.cowork.reportSend({
            ...partOf(req, userId),
            attempt: b.attempt,
            outcome: b.outcome,
            code: b.code ?? null,
            retryAfterMs: b.retryAfterMs ?? null,
          }),
        ),
      };
    }),
  );
  router.put(
    `${P}/cowork/:grantId/operations/:id/parts/:partKey/direct-receipt`,
    withCoworkDirect(async (req, _res, userId) => {
      const b = body(req);
      return { body: await asGuest(direct.cowork.submitReceipt({ ...partOf(req, userId), attempt: b.attempt, receipt: b.receipt })) };
    }),
  );
}

module.exports = { CATALOG_PREFIX, API_LIMITS, createCatalogRouter, respondError };
