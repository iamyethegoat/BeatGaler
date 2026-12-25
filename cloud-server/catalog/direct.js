'use strict';
// Direct B (Web) — plano de datos navegador ↔ Telegram para el catálogo PostgreSQL (CONTRATO C7.3–C7.9; NATIVO r2.1 §8.5/§8.6 con la
// excepción aprobada por el propietario: el cliente Web SÍ conoce chat y message_id; nunca recibe bot_token, api_hash ni la clave
// permanente del bot). PostgreSQL sigue siendo la única autoridad; no hay INDEX, puntero ni ruteo en Telegram.
//
//  - Sesión (Ola 2): un arriendo de un bot de transporte (drawers.js), sin bot por biblioteca ni chat propio. El navegador genera su clave
//    MTProto temporal y el servidor solo entrega el bloque cifrado que la vincula a la clave permanente del bot del arriendo. Un arriendo
//    nuevo toma el bot elegible menos ocupado; la renovación conserva el bot y, si deja de ser elegible, responde con un relevo (handover).
//    La sesión lista los cajones vivos: los bytes cifrados de todas las bibliotecas van a cajones compartidos.
//  - E77: es el ÚNICO transporte de archivos (MASTER, WAV, portada, PROJECT y MAIN). El Cloud no envía ni descarga bytes.
//  - Envío: el ticket ata la parte al bot del arriendo de la sesión y el servidor persiste ANTES del efecto la identidad (random_id,
//    remitente, cajón) y marca el despacho; el navegador envía con ese random_id y el caption `catalog:v1 op=… part=…`; después PUT recibo.
//    La verificación independiente del mensaje (worker T10, nivel PROVIDER) y el commit no cambian. Un recibo del navegador es un
//    candidato, nunca una prueba (C7.4).
//  - Reintentos: tras un fallo SIN efecto (rechazo/flood/subida fallida) se pide otro ticket; con el mismo bot se conserva el random_id y con
//    otro bot (relevo) la parte cambia de remitente con un random_id nuevo, porque nunca pudo llegar al proveedor. Un envío incierto, un ticket
//    sin informe o un recibo no persistido → RECONCILE; NO se reenvía (C7.8). Una parte que pudo enviarse queda fijada a su bot (PART_SENDER_PINNED).
//  - Duplicados tardíos: un segundo mensaje con el mismo marcador nunca se convierte en referencia: putReceipt rechaza un recibo
//    distinto (RECEIPT_CONFLICT) y la operación ya cerrada rechaza cualquier recibo (OPERATION_TRANSITION_INVALID).

const crypto = require('crypto');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { SESSION_PROTOCOL, createDirectSessions } = require('./direct-session');
const { TICKET_TTL_MS, createDirectTickets } = require('./direct-tickets');

const HASH_RE = /^[0-9a-f]{64}$/;
const SESSION_RE = /^ds-[0-9a-f-]{36}$/;

function checkSession({ webSessionHash, sessionId }, { required }) {
  if (typeof webSessionHash !== 'string' || !HASH_RE.test(webSessionHash)) throw inputInvalid('WEB_SESSION');
  if (sessionId === null || sessionId === undefined) {
    if (required) throw inputInvalid('SESSION_ID');
    return null;
  }
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) throw inputInvalid('SESSION_ID');
  return sessionId;
}

// drawers: createDrawers (drawers.js). Sin él no hay sesión ni ticket (503 DRAWERS_NOT_READY).
function createCatalogDirect({
  pool = null,
  authority = null,
  operations = null,
  drawers = null,
  sessionSource = null,
  bindBuilder = null,
  resolveProjectAccess = null,
  sessionTtlCapS = 15 * 60,
  now = () => new Date(),
  randomBytes = crypto.randomBytes,
  log = () => {},
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createCatalogDirect requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogDirect requires the catalog authority');
  if (!operations || ['markDispatched', 'putReceipt', 'bindSenderInTx'].some((f) => typeof operations[f] !== 'function'))
    throw new Error('createCatalogDirect requires catalog operations');
  if (drawers && typeof drawers.leaseForTicket !== 'function') throw new Error('createCatalogDirect drawers require leaseForTicket');
  // Ola 6 · S8: `operations.cowork` existe solo con Cowork encendido. El colaborador usa SU sesión Direct (su arriendo y su bot) sobre una
  // parte de la operación del dueño; cada paso pasa por operations.cowork.asCollaborator, que vuelve a comprobar su permiso.
  const coworkOps = operations.cowork || null;
  const metrics = {
    sessions: 0,
    sessionRejected: 0,
    handovers: 0,
    released: 0,
    tickets: 0,
    reported: 0,
    receipts: 0,
    uncertain: 0,
    conflicts: 0,
    prewarmed: 0,
    lastSessionMs: 0,
  };

  const libraryTx = createLibraryTx({ pool, authority, variant: 'direct' });
  const { translateError: sqlError } = libraryTx;
  async function journal(sql, params) {
    try {
      return await pool.query(sql, params);
    } catch (error) {
      throw sqlError(error);
    }
  }
  const drawer = (fn) => {
    if (!drawers || typeof drawers[fn] !== 'function')
      throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not configured', { reason: 'NO_DRAWERS' });
    return drawers[fn];
  };

  const shared = { drawer, checkSession, journal, metrics };
  const { startSession, stopSession, prewarm } = createDirectSessions({
    ...shared,
    authority,
    drawers,
    sessionSource,
    bindBuilder,
    sessionTtlCapS,
    now,
    log,
  });
  const { issueSendTicket, reportSend, submitReceipt } = createDirectTickets({
    ...shared,
    operations,
    coworkOps,
    libraryTx,
    resolveProjectAccess,
    randomBytes,
  });

  return Object.freeze({
    startSession,
    stopSession,
    prewarm,
    issueSendTicket: (h) => issueSendTicket(h),
    reportSend: (h) => reportSend(h),
    submitReceipt: (h) => submitReceipt(h),
    metrics,
    SESSION_PROTOCOL,
    TICKET_TTL_MS,
    cowork: coworkOps
      ? Object.freeze({
          issueSendTicket: (h) => issueSendTicket(h, true),
          reportSend: (h) => reportSend(h, true),
          submitReceipt: (h) => submitReceipt(h, true),
        })
      : null,
  });
}

function buildCatalogDirect(options = null) {
  return options && options.pool && options.authority && options.operations ? createCatalogDirect(options) : null;
}

module.exports = { createCatalogDirect, buildCatalogDirect };
