'use strict';
// T15 / E81 — Eliminación definitiva (CONTRATO C9; TAREAS §T15; NATIVO r2.1 §6.1/§7), separada en DOS fases independientes:
//  - Catálogo (requestPurge + enumerateStep, solo SQL, bajo el lock de la biblioteca): cada beat TRASH del alcance (límite de papelera
//    capturado en la revisión de la intención) pasa DIRECTAMENTE a PURGED en la misma transacción en la que se registra su manifiesto de
//    limpieza: versiones DELETED, tombstone CATALOG, papelera −1 (la cuota se libera: PURGED no ocupa), facetas por delta, revisión y evento.
//    Desaparece de la biblioteca y de la Gallery sin esperar a Telegram. Solo quedan en la papelera (restaurables, nada cambió) los beats con
//    referencia OPAQUE (identidad física desconocida: no se podría limpiar) o con una transferencia en vuelo (sus recibos aún pueden cambiar).
//  - Limpieza física (cleanupStep, worker): el manifiesto `catalog_purge_objects` conserva, FUERA del catálogo activo, la identidad física de
//    cada objeto (chat/mensaje, archivo, parte) y su resultado durable. Por objeto, sin cliente SQL durante las llamadas externas:
//    (1) tx corta: revalidar bajo lock de biblioteca y luego del objeto — compartido con otro beat vivo/retenido u otra generación → KEPT
//    (nunca se borra lo que otro usa); `restore_hold`/`cleanup_enabled=false`/sin journal/sin gateway/otro borrado en vuelo del mismo objeto →
//    DIFERIDO (sin efecto externo); si no, objeto físico DELETING (ninguna referencia nueva lo adopta) e intento +1; (2) journal externo
//    append + verify (sin persistencia demostrada no hay delete → DIFERIDO); (3) deleteMessage + probeAbsence: solo MessageEmpty en el peer
//    correcto demuestra ausencia → DELETED; RPC rechazado (permanente/credencial) → REJECTED (no se reintenta solo); rechazo transitorio (flood)
//    → no aplicado, reintento acotado por el job; timeout/sin prueba → UNCERTAIN, que NUNCA se reenvía a ciegas: el paso siguiente solo
//    consulta (probe): ausente → DELETED; presente → el borrado no se aplicó y vuelve a PENDING (tope OBJECT_MAX_ATTEMPTS); sin respuesta →
//    UNCERTAIN aparcado. Un reinicio con el objeto en DELETING/JOURNALED se trata igual que UNCERTAIN.
//  - Nada vuelve a la papelera ni queda en PURGING por un problema de Telegram. Lo diferido o aparcado se reanuda (resumeCleanup) solo ante un
//    evento explícito (nueva purga del usuario, liberación de restore_hold, operador) y solo si su causa ya no aplica; REJECTED y el tope de
//    intentos quedan para reconciliación del operador. Sin temporizadores ni políticas nuevas.
//  - `releaseRestoreHold`: solo con el journal externo reconciliado y `cleanup_enabled` aprobado. Cleanup real: apagado (T24); aquí solo fakes.
//  - Ola 5 · copias guardadas: la copia de otro usuario nombra los mismos mensajes con sus propias filas. Un objeto que una versión viva o retenida
//    de OTRO usuario sigue usando (crossUserLiveRefs) queda KEPT, en las dos direcciones: el autor no borra lo que una copia lee, y purgar la
//    copia solo borra el mensaje cuando el autor ya no lo usa. Purgar una copia libera sus retenciones de clave y cierra su procedencia.
// Solo SQL + crypto. Gateway (T11) y journal se inyectan.

const crypto = require('crypto');
const { ID_RE, requireUserId } = require('./contract');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { createLibraryTx, PurgeStepError } = require('./library-tx');
const { crossUserLiveRefs } = require('./purge-rules');
const { OBJECT_MAX_ATTEMPTS, PURGE_SQL, purgeDto, libFlags, finishPurgeRow } = require('./purge-rows');
const { ENUMERATE_BATCH, createPurgeCatalogPhase } = require('./purge-catalog');
const { createPurgeCleanup } = require('./purge-cleanup');

function createCatalogPurge({
  pool = null,
  authority = null,
  gateway = null,
  journal = null,
  randomUUID = () => crypto.randomUUID(),
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createCatalogPurge requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogPurge requires the catalog authority');
  const metrics = {
    requested: 0,
    itemsEnumerated: 0,
    purged: 0,
    objectsDeleted: 0,
    objectsKept: 0,
    objectsDeferred: 0,
    objectsRejected: 0,
    objectsUncertain: 0,
    journalFailures: 0,
    resumed: 0,
  };
  const hasGateway = () => Boolean(gateway && typeof gateway.deleteMessage === 'function' && typeof gateway.probeAbsence === 'function');
  const hasJournal = () => Boolean(journal && typeof journal.append === 'function' && typeof journal.verify === 'function');

  const libraryTx = createLibraryTx({ pool, authority, variant: 'purge' });
  const { translateError: sqlError } = libraryTx;
  // Los pasos del worker no traen cabeceras C5: la era/época vigentes se leen en una consulta corta (igual que worker.libraryHeaders).
  async function libraryHeaders(userId) {
    const uid = requireUserId(userId);
    const r = await pool
      .query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [uid])
      .catch((e) => {
        throw sqlError(e);
      });
    if (!r.rows.length) throw notFound('library');
    return { era: r.rows[0].era, epoch: r.rows[0].epoch };
  }

  const deps = { pool, libraryTx, libraryHeaders, gateway, journal, hasGateway, hasJournal, metrics, randomUUID };
  const { requestPurge, enumerateStep, settlePriorPurging, resumeCleanupTx } = createPurgeCatalogPhase(deps);
  const { cleanupStep } = createPurgeCleanup(deps);

  // ---------- un paso del job PURGE (worker): catálogo y después limpieza; devuelve si queda trabajo ----------
  async function step({ userId, purgeId } = {}) {
    if (typeof purgeId !== 'string' || !ID_RE.test(purgeId)) throw inputInvalid('PURGE_ID');
    const st = (
      await pool.query('SELECT status FROM catalog_purges WHERE user_id = $1 AND purge_id = $2', [userId, purgeId]).catch((e) => {
        throw sqlError(e);
      })
    ).rows[0];
    if (!st) throw notFound('purge');
    if (st.status === 'ENUMERATING') {
      const r = await enumerateStep({ userId, purgeId });
      return { ...r, more: true };
    }
    const r = await cleanupStep({ userId, purgeId });
    return { ...r, status: r.status || st.status, more: !r.none };
  }
  async function getPurge({ userId, purgeId } = {}) {
    if (typeof purgeId !== 'string' || !ID_RE.test(purgeId)) throw inputInvalid('PURGE_ID');
    return libraryTx.status(userId, ({ client, uid }) => purgeDto(client, uid, purgeId));
  }
  // cancel: solo detiene la fase de catálogo (lo no enumerado sigue en la papelera). Lo ya eliminado de la biblioteca es definitivo y su
  // limpieza física continúa.
  async function cancelPurge({ userId, era, epoch, purgeId } = {}) {
    if (typeof purgeId !== 'string' || !ID_RE.test(purgeId)) throw inputInvalid('PURGE_ID');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid }) => {
      const p = (await client.query(`${PURGE_SQL} FOR UPDATE`, [uid, purgeId])).rows[0];
      if (!p) throw notFound('purge');
      if (p.status !== 'ENUMERATING') return purgeDto(client, uid, purgeId, { changed: false });
      const open = (
        await client.query(
          `UPDATE catalog_purge_items SET status = 'BLOCKED', block_reason = 'BEAT_STATE'
            WHERE user_id = $1 AND purge_id = $2 AND status = 'PENDING'`,
          [uid, purgeId],
        )
      ).rowCount;
      await finishPurgeRow(client, uid, purgeId, 'CANCELLED');
      return purgeDto(client, uid, purgeId, { changed: true, stopped: open });
    });
  }
  // Reanudación de la limpieza por evento explícito (operador / CLI): mismas reglas que al pedir una purga.
  async function resumeCleanup({ userId, era, epoch } = {}) {
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, enqueue, publish }) => ({
      settled: await settlePriorPurging(client, uid, ctx.generation_id, ctx.revision, publish),
      ...(await resumeCleanupTx(client, uid, enqueue)),
    }));
  }
  // ---------- restore_hold: solo con el journal externo reconciliado y cleanup aprobado; al liberarse se reanuda lo diferido ----------
  async function releaseRestoreHold({ userId, era, epoch } = {}) {
    if (!journal || typeof journal.list !== 'function')
      throw new CatalogQueryError('JOURNAL_UNAVAILABLE', 503, 'deletion journal is required to reconcile restore_hold', {});
    const uid = requireUserId(userId);
    const entries = await journal.list(uid);
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid: u, enqueue }) => {
      const flags = await libFlags(client, u);
      if (!flags.cleanup_enabled)
        throw new CatalogQueryError('CLEANUP_DISABLED', 409, 'cleanup is not enabled for this library (owner approval, T24)', {});
      if ((await client.query("SELECT 1 FROM catalog_restore_runs WHERE status <> 'RECONCILED' LIMIT 1")).rows.length)
        throw new CatalogQueryError('RESTORE_HOLD_PENDING', 409, 'restore verification pending', {});
      const unresolved = [];
      for (const e of entries) {
        const o = (await client.query('SELECT status FROM catalog_media_objects WHERE user_id = $1 AND object_id = $2', [u, e.objectId]))
          .rows[0];
        // journal dice intención de borrado pero SQL (restaurado) lo cree presente → hold sigue
        if (o && o.status !== 'DELETED') unresolved.push(e.objectId);
      }
      if (unresolved.length)
        throw new CatalogQueryError(
          'RESTORE_HOLD_PENDING',
          409,
          'deletion journal has entries not reflected in SQL; reconcile before releasing restore_hold',
          { unresolved: unresolved.slice(0, 20), count: unresolved.length },
        );
      await client.query('UPDATE catalog_libraries SET restore_hold = false, updated_at = now() WHERE user_id = $1', [u]);
      const resumed = await resumeCleanupTx(client, u, enqueue);
      return { userId: u, restoreHold: false, journalEntries: entries.length, cleanupResumed: resumed.requeued };
    });
  }

  return Object.freeze({
    requestPurge,
    enumerateStep,
    cleanupStep,
    step,
    getPurge,
    cancelPurge,
    resumeCleanup,
    releaseRestoreHold,
    metrics,
    PurgeStepError,
    limits: Object.freeze({ ENUMERATE_BATCH, OBJECT_MAX_ATTEMPTS }),
  });
}

function buildCatalogPurge(options = null) {
  return options && options.pool && options.authority ? createCatalogPurge(options) : null;
}

module.exports = { crossUserLiveRefs, createCatalogPurge, buildCatalogPurge };
