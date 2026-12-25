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
const { BATCH_MAX, BODY_METADATA_BYTES, BODY_BATCH_BYTES } = require('./contract');
const { LIMITS } = require('./list-request');
const { callOf, failRequest, mountBlocks, sendResult } = require('./http');
const { readBlocks, commandBlocks } = require('./routes-library');
const { fileBlocks } = require('./routes-files');
const { sharingBlocks } = require('./routes-sharing');
const { coworkBlocks } = require('./routes-cowork');
const { mountPublicSide } = require('./public-routes');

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

// Lo que /context anuncia, según los servicios que este servidor tiene encendidos.
const capabilitiesOf = ({ direct, prefixPacks, social, doors, publicSide, history, cowork, looks, store }) => ({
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
});

// services: los del catálogo (catalog-assembly): authority, queries, commands, operations, direct, drawers, doors, social, copies, playback,
// media, purge, prefixPacks, publisherPresets, publishPermits, publicSide, history, cowork, looks y store. El que falta (null) está apagado.
function createCatalogRouter({ authenticate, getActor, ...services } = {}) {
  if (typeof authenticate !== 'function') throw new Error('createCatalogRouter requires authenticate(req, res) → user | null');
  // E5 (PD): every catalog route needs the actor of the live session ({ userId, sessionHash }).
  if (typeof getActor !== 'function') throw new Error('createCatalogRouter requires getActor(req, user) → actor | null');
  const router = express.Router();
  router.use(CATALOG_PREFIX, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Sin autoridad nativa montada (flag apagado, control-plane json o sin PG): 503 CATALOG_UNAVAILABLE en toda la API (C1 flags).
  if (!services.authority || !services.queries) {
    router.use(CATALOG_PREFIX, (_req, res) =>
      res
        .status(503)
        .json({ error: 'catalog is unavailable (NOT_MOUNTED)', code: 'CATALOG_UNAVAILABLE', detail: { reason: 'NOT_MOUNTED' } }),
    );
    return router;
  }

  // Único punto que decide qué biblioteca se toca: hoy siempre la del usuario de la sesión, y cada servicio limita su SQL a ese tenant.
  // Las futuras «puertas» de lectura (perfil, enlace, pack, inbox, cowork, compra) se resolverán aquí, no dentro de cada servicio.
  const handle = (run, options) => async (req, res) => {
    const user = authenticate(req, res);
    if (!user) return; // 401 ya respondido por la autenticación existente
    const actor = getActor(req, user);
    if (!actor || actor.userId !== String(user.id) || !/^[0-9a-f]{64}$/.test(String(actor.sessionHash))) {
      return res.status(401).json({ error: 'Session expired. Sign in again.' });
    }
    try {
      sendResult(res, await run(callOf(req, res, actor)), options);
    } catch (error) {
      failRequest(res, error, 'catalog');
    }
  };

  const withCapabilities = (context) => ({ ...context, capabilities: capabilitiesOf(services), limits: API_LIMITS });
  mountBlocks(router, CATALOG_PREFIX, handle, [
    ...readBlocks({ ...services, withCapabilities }),
    ...commandBlocks(services),
    ...fileBlocks(services),
    ...sharingBlocks(services),
    ...coworkBlocks(services),
  ]);
  mountPublicSide(router, { prefix: CATALOG_PREFIX, publicSide: services.publicSide, handle, getActor });
  // Rutas del contrato aún no implementadas (T15/T16): 501 explícito, nunca un éxito ficticio.
  router.use(CATALOG_PREFIX, (req, res) =>
    res.status(501).json({ error: `${req.method} ${req.originalUrl.split('?')[0]} is not implemented yet`, code: 'NOT_IMPLEMENTED' }),
  );
  return router;
}

module.exports = { CATALOG_PREFIX, API_LIMITS, createCatalogRouter };
