'use strict';
// Terminar una transferencia sin instalarla: cancelar, cerrar lo cancelado sin respuesta y barrer importaciones abandonadas.

const { ID_RE, partJobId } = require('./contract');
const { CatalogQueryError, notFound } = require('./cursor');
const { requireMatch } = require('./inputs');
const queue = require('./queue');
const { CANCEL_AFTER_DISPATCH, isCancelling, PART_MAY_HAVE_SENT_SQL, fileIdPrefix, OP_SQL, opDto, sentParts } = require('./transfer-rows');

// Fin sin instalar nada (CANCELED o FAILED): la plaza vuelve a la cuota y las versiones STAGED se retiran. Las partes conservan su evidencia.
async function endWithoutInstalling(client, uid, o, { status = 'CANCELED', lastError = null, reservationState = 'RELEASED' } = {}) {
  await client.query(
    `UPDATE catalog_transfer_operations
      SET status = $4, last_error = coalesce($3, last_error), completed_at = now()
      WHERE user_id = $1 AND operation_id = $2`,
    [uid, o.operation_id, lastError, status],
  );
  const r = await client.query(
    `UPDATE catalog_reservations SET state = $3, resolved_at = now()
      WHERE user_id = $1 AND operation_id = $2 AND state = 'HELD' RETURNING reservation_id`,
    [uid, o.operation_id, reservationState],
  );
  if (r.rows.length)
    await client.query('UPDATE catalog_libraries SET pending_count = pending_count - 1, updated_at = now() WHERE user_id = $1', [uid]);
  await client.query(
    `UPDATE catalog_file_versions SET status = 'RETIRED'
      WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND status = 'STAGED' AND file_id LIKE $4`,
    [uid, o.generation_id, o.beat_id, `${fileIdPrefix(o.operation_id)}%`],
  );
}

function createTransferCancel({ pool, libraryTx, closeStranded, allowWorker }) {
  const { translateError: sqlError } = libraryTx;

  // ---------- POST /operations/:id/cancel ----------
  async function cancelOperation({ userId, era, epoch, operationId } = {}) {
    requireMatch(operationId, ID_RE, 'OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, (tx) => cancel(tx, operationId));
  }
  async function cancel(tx, operationId) {
    const { client, uid, enqueue, actorId, operation } = tx;
    const o = operation || (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
    if (!o) throw notFound('operation');
    if (o.delegated && !actorId) {
      const { changed } = await closeStranded(tx, o);
      return opDto(client, uid, operationId, { changed });
    }
    if (o.status === 'COMMITTED')
      throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, 'a committed operation cannot be cancelled', { status: o.status });
    if (['CANCELED', 'FAILED'].includes(o.status)) return opDto(client, uid, operationId, { changed: false });
    // Lo verificado ya no es dudoso: cancelar solo deja de instalarlo (la parte conserva su evidencia).
    const uncertain = (await sentParts(client, uid, operationId)).filter((p) => p.dispatch_state !== 'VERIFIED');
    if (uncertain.length && !isCancelling(o)) {
      // Pudo haber envío: RECONCILE con objetos retenidos; la reserva sigue HELD hasta resolver (nada se borra).
      await client.query(
        "UPDATE catalog_transfer_operations SET status = 'RECONCILE', last_error = $3 WHERE user_id = $1 AND operation_id = $2",
        [uid, operationId, CANCEL_AFTER_DISPATCH],
      );
      // Reconciliación de cada parte que pudo enviarse y aún no está verificada (nunca reenvío automático). Si su trabajo ya existía y
      // se había parado, vuelve a la cola.
      for (const { part_key: partKey } of uncertain) {
        const jobId = partJobId('reconcile', operationId, partKey);
        await enqueue({ jobId, kind: 'TRANSFER_RECONCILE', operationId, payload: { partKey } });
        await queue.wake(client, jobId);
      }
      return opDto(client, uid, operationId, { changed: true });
    }
    if (uncertain.length) return opDto(client, uid, operationId, { changed: false });
    await endWithoutInstalling(client, uid, o);
    return opDto(client, uid, operationId, { changed: true });
  }
  // Lo cancelado que ya se verificó, o cuyo envío es incierto y el proveedor no permite buscar (esperar más no lo aclara), termina CANCELED y
  // devuelve su plaza. Las partes conservan la identidad y el recibo del envío; no se reenvía ni se borra nada. → ¿la operación ya terminó?
  async function finishCancelled({ userId, era, epoch, operationId, lease } = {}) {
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const job = (
        await client.query(`SELECT state, lease_owner, lease_generation::text AS g FROM catalog_jobs WHERE job_id = $1 FOR UPDATE`, [
          lease.jobId,
        ])
      ).rows[0];
      if (!job || job.state !== 'LEASED' || job.lease_owner !== lease.owner || job.g !== String(lease.generation)) {
        throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker lease: cancellation not finished', { job_id: lease.jobId });
      }
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (['CANCELED', 'FAILED'].includes(o.status)) return true;
      if (!isCancelling(o)) return false;
      await allowWorker(client, o, lease);
      await endWithoutInstalling(client, uid, o);
      return true;
    });
  }

  // ---------- barrido del worker: importaciones abandonadas ----------
  // Reserva vencida (nadie la renovó) y ninguna parte pudo llegar al proveedor → CANCELED con la plaza liberada (reserva EXPIRED). Lo que
  // pudo enviarse no se toca: queda para la reconciliación. Cada operación en su propia transacción corta, con el lock de su
  // biblioteca y re-comprobación; sin red. Con una restauración sin reconciliar no se barre nada (mismo cierre que el reclamo de jobs).
  // Solo bibliotecas que libraryTx.mutate admite (POSTGRES, IDLE, sin cuarentena): una congelada no ocupa el lote en cada pasada.
  async function expireAbandonedImports({ limit = 20 } = {}) {
    const n = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 1));
    let rows;
    try {
      rows = (
        await pool.query(
          `SELECT r.user_id, r.operation_id, l.authority_era::text AS era,
            l.authority_epoch::text AS epoch FROM catalog_libraries l
            JOIN catalog_reservations r ON r.user_id = l.user_id AND r.state = 'HELD' AND r.expires_at <= now()
            JOIN catalog_transfer_operations o ON o.user_id = r.user_id AND o.operation_id = r.operation_id
              AND o.status IN ('PREPARED', 'TRANSFERRING')
            WHERE l.pending_count > 0 AND l.authority = 'POSTGRES' AND l.migration_state = 'IDLE'
              AND NOT EXISTS (SELECT 1 FROM control_plane_flush_quarantine q
                WHERE q.user_id = l.user_id AND q.resolved_at IS NULL)
              AND NOT EXISTS (SELECT 1 FROM catalog_operation_parts p
                WHERE p.user_id = o.user_id AND p.operation_id = o.operation_id AND ${PART_MAY_HAVE_SENT_SQL})
              AND NOT EXISTS (SELECT 1 FROM catalog_restore_runs x WHERE x.status <> 'RECONCILED')
            ORDER BY r.expires_at LIMIT $1`,
          [n],
        )
      ).rows;
    } catch (error) {
      throw sqlError(error);
    }
    const out = { expired: 0, skipped: 0, failed: 0 };
    for (const row of rows) {
      try {
        const done = await libraryTx.mutate(row.user_id, { era: row.era, epoch: row.epoch }, async ({ client, uid }) => {
          const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, row.operation_id])).rows[0];
          if (!o || !['PREPARED', 'TRANSFERRING'].includes(o.status)) return false;
          const held =
            (
              await client.query(
                `SELECT 1 FROM catalog_reservations
                  WHERE user_id = $1 AND operation_id = $2 AND state = 'HELD' AND expires_at <= now() FOR UPDATE`,
                [uid, row.operation_id],
              )
            ).rows.length > 0;
          if (!held || (await sentParts(client, uid, row.operation_id)).length) return false; // renovada o con un envío nuevo entre medias
          await endWithoutInstalling(client, uid, o, { lastError: 'RESERVATION_EXPIRED', reservationState: 'EXPIRED' });
          return true;
        });
        out[done ? 'expired' : 'skipped']++;
      } catch {
        out.failed++;
      } // biblioteca congelada, época cambiada o fallo puntual: la próxima pasada lo reintenta
    }
    return out;
  }

  return { cancelOperation, cancel, finishCancelled, expireAbandonedImports };
}

module.exports = { endWithoutInstalling, createTransferCancel };
