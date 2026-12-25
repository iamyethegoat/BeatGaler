'use strict';
// T09 — Intenciones de transferencia, reservas y máquina de estados (CONTRATO C7/C8, C1.10; NATIVO r2.1 §10 T09 simplificada).
//  - IMPORT/REPLACE crean una operación durable en SQL bajo el lock de la biblioteca: cuota = active+trash+purging+pending < Access
//    (resolver inyectado), tombstone, Access; reserva de 15 min renovable hasta 24 h; partes con random_id (int64 firmado como texto),
//    cajón (drawers.writeDrawerFor), partKey, tamaños en claro y cifrado y hash cifrado, y la clave BGE1 de cada slot envuelta (file-keys.js),
//    persistidos ANTES de cualquier envío. El remitente nace 'UNBOUND' y se fija en el ticket (bindSenderInTx) o con bindSender (operador).
//    Nunca bootstrap desde INDEX ni ledger legacy.
//  - Recibo candidato (RECEIPT) ≠ verificación (VERIFIED): el verificador (gateway T11) registra la evidencia con fencing
//    epoch/lease_generation/operation. Mismo recibo → replay; distinto → 409 RECEIPT_CONFLICT.
//  - commit: idempotente; 202 si falta verificación; 200 COMMITTED (instala archivos/objetos, beat nuevo o versión nueva, contadores,
//    claves de archivo, contadores del cajón, reserva CONSUMED, eventos y resultado en la misma transacción, sin red); 409 ante conflicto
//    (objetos nuevos conservados sin vincular).
//  - cancel: no revierte COMMITTED; con un envío incierto (PART_MAY_HAVE_SENT_SQL y sin verificar) → RECONCILE con objetos retenidos hasta
//    que el worker lo resuelva (finishCancelled si el proveedor no permite buscar); si no → CANCELED y la reserva se libera. Una reserva HELD vencida
//    no bloquea el commit: la cuota se vuelve a comprobar al confirmar (esa es la readmisión); el worker termina CANCELED las importaciones
//    abandonadas (reserva vencida y nada enviado) con expireAbandonedImports.
//  - Jobs C8: claim FOR UPDATE SKIP LOCKED (lote ≤10, lease 60 s, lease_generation creciente), renew en transacción propia,
//    checkpoint con fencing; backoff exponencial con jitter ≤15 min; 8 fallos transitorios → BLOCKED. El bucle del worker es T10.
// PURGE se adscribe a T15 (501 en la API hasta entonces). Sin transporte: solo SQL + crypto.

const crypto = require('crypto');
const { ID_RE } = require('./contract');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { enabled: coworkEnabled } = require('./cowork-access');
const { PARTS_MAX } = require('./transfer-intent');
const {
  RESERVATION_TTL_MS,
  RESERVATION_MAX_MS,
  DISCARDABLE_STATUSES,
  prependRank,
  opDto,
  sentParts,
} = require('./transfer-rows');
const { createTransferDelegation } = require('./transfer-delegation');
const { createTransferPrepare } = require('./transfer-prepare');
const { createTransferSend } = require('./transfer-send');
const { createTransferInstall } = require('./transfer-install');
const { createTransferCancel } = require('./transfer-cancel');
const { JOB_LEASE_MS, JOB_CLAIM_MAX, JOB_BACKOFF_MAX_MS, JOB_TRANSIENT_FAILURES_TO_BLOCK, createCatalogJobs } = require('./jobs');

// drawers: { writeDrawerFor, recordStored } (cajones, drawers.js). fileKeys: createFileKeys (null en el worker: crear operaciones → 503).
// Sin cajones no se crea ni se confirma ninguna operación (503 DRAWERS_NOT_READY).
function createCatalogOperations({
  pool = null,
  authority = null,
  catalogConfig = null,
  cowork = null,
  resolveAccess = null,
  randomUUID = () => crypto.randomUUID(),
  randomBytes = crypto.randomBytes,
  drawers = null,
  fileKeys = null,
} = {}) {
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogOperations requires the catalog authority');
  if (typeof resolveAccess !== 'function')
    throw new Error('createCatalogOperations requires resolveAccess(userId) → { maxBeats: number|null }');
  if (drawers && (typeof drawers.writeDrawerFor !== 'function' || typeof drawers.recordStored !== 'function'))
    throw new Error('createCatalogOperations drawers require writeDrawerFor and recordStored');
  if (fileKeys && typeof fileKeys.wrapFileKey !== 'function') throw new Error('createCatalogOperations fileKeys require wrapFileKey');
  const requireDrawers = () => {
    if (!drawers) throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not configured', { reason: 'NO_DRAWERS' });
    return drawers;
  };

  const libraryTx = createLibraryTx({ pool, authority, variant: 'operations' });

  // Ola 6 · S8: `cowork` = { doorStore, lockUsers } (S6). Solo con las dos banderas un colaborador crea o avanza una operación delegada.
  // Toda lectura sabe si la operación es delegada, también con Cowork apagado: el trigger de 0091 sigue rechazando que el dueño la avance,
  // así que apagado se cierra (FAILED, COWORK_CLOSED) en vez de quedar varada (sin cancelar, sin reconciliar y bloqueando la purga).
  const coworkOn = coworkEnabled(catalogConfig) && !!cowork;

  const deps = { pool, authority, catalogConfig, cowork, resolveAccess, randomUUID, randomBytes, fileKeys, libraryTx, requireDrawers };
  const { asCollaborator, closeStranded, allowWorker } = createTransferDelegation({ ...deps, coworkOn });
  const { createOperation, createCoworkOperation } = createTransferPrepare(deps);
  const { markDispatched, dispatchInTx, bindSenderInTx, bindSender, putReceipt, recordVerification } = createTransferSend({
    ...deps,
    allowWorker,
  });
  const { commitOperation, install } = createTransferInstall({ ...deps, closeStranded });
  const { cancelOperation, cancel, finishCancelled, expireAbandonedImports } = createTransferCancel({
    ...deps,
    closeStranded,
    allowWorker,
  });
  const { enqueueJob, wakeJob, claimJobs, renewJobLease, completeJob, failJob, backoffMs } = createCatalogJobs(deps);

  // ---------- reservas: renovar (15 min, máximo 24 h); vencida, el commit vuelve a comprobar la cuota (no hay readmisión aparte) ----------
  async function renewReservation({ userId, era, epoch, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const res = (
        await client.query(
          `SELECT reservation_id, state, expires_at <= now() AS expired, max_until <= now() AS capped
            FROM catalog_reservations
            WHERE user_id = $1 AND operation_id = $2 FOR UPDATE`,
          [uid, operationId],
        )
      ).rows[0];
      if (!res) throw notFound('reservation');
      if (res.state !== 'HELD')
        throw new CatalogQueryError('RESERVATION_INVALID', 409, `reservation is ${res.state}`, { state: res.state });
      if (res.capped) throw new CatalogQueryError('RESERVATION_EXPIRED', 409, 'reservation reached its 24 h maximum');
      if (res.expired) throw new CatalogQueryError('RESERVATION_EXPIRED', 409, 'reservation expired');
      await client.query(
        `UPDATE catalog_reservations
          SET expires_at = least(now() + make_interval(secs => $3), max_until), renewals = renewals + 1
          WHERE user_id = $1 AND reservation_id = $2`,
        [uid, res.reservation_id, RESERVATION_TTL_MS / 1000],
      );
      return opDto(client, uid, operationId, { renewed: true });
    });
  }
  // `discardable`: cancelarla ahora la termina CANCELED sin efecto en el proveedor (ninguna parte pudo enviarse); el cliente la descarta al
  // volver a añadir el beat. Solo se consulta en los estados donde puede ser cierto (no en el sondeo de VERIFYING/READY del commit).
  async function getOperation({ userId, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.status(userId, async ({ client, uid }) => {
      const dto = await opDto(client, uid, operationId);
      return { ...dto, discardable: DISCARDABLE_STATUSES.includes(dto.status) && !(await sentParts(client, uid, operationId)).length };
    });
  }

  return Object.freeze({
    createOperation,
    markDispatched,
    bindSender,
    bindSenderInTx,
    putReceipt: (h) => putReceipt(h),
    recordVerification,
    commitOperation,
    cancelOperation,
    finishCancelled,
    renewReservation,
    expireAbandonedImports,
    getOperation,
    // Ola 6 · S8: las mismas operaciones para un colaborador (h lleva además grantId); null con Cowork apagado. asCollaborator, dispatchInTx y
    // putReceiptInTx son para direct.js (ticket y recibo dentro de la misma transacción autorizada).
    cowork: coworkOn
      ? Object.freeze({
          createOperation: createCoworkOperation,
          getOperation: (h) => asCollaborator(h, (tx) => opDto(tx.client, tx.uid, h.operationId)),
          commitOperation: (h) => asCollaborator(h, (tx) => install(tx, h.operationId)),
          cancelOperation: (h) => asCollaborator(h, (tx) => cancel(tx, h.operationId)),
          asCollaborator,
          dispatchInTx,
          putReceiptInTx: (tx, h) => putReceipt(h, tx),
        })
      : null,
    enqueueJob,
    wakeJob,
    claimJobs,
    renewJobLease,
    completeJob,
    failJob,
    backoffMs,
    limits: Object.freeze({
      RESERVATION_TTL_MS,
      RESERVATION_MAX_MS,
      JOB_LEASE_MS,
      JOB_CLAIM_MAX,
      JOB_BACKOFF_MAX_MS,
      JOB_TRANSIENT_FAILURES_TO_BLOCK,
      PARTS_MAX,
    }),
  });
}

function buildCatalogOperations(options = null) {
  return options && options.pool && options.authority && options.resolveAccess ? createCatalogOperations(options) : null;
}

// `prependRank` sigue saliendo por aquí para la entrega de la tienda.
module.exports = { prependRank, createCatalogOperations, buildCatalogOperations };
