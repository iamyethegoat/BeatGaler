'use strict';
// Limpieza física de una purga: un objeto por paso, con diario antes de borrar y ninguna espera del proveedor dentro de una transacción.

const { notFound } = require('./cursor');
const { PurgeStepError } = require('./library-tx');
const {
  KEPT_REASONS,
  REJECTED_REASON,
  PARKED_REASON,
  crossUserLiveRefs,
  evaluateObjectBlock,
  classifyProviderError,
} = require('./purge-rules');
const { OBJECT_MAX_ATTEMPTS, PURGE_SQL, libFlags } = require('./purge-rows');

// ---------- fase de limpieza física (worker): un objeto por paso ----------
async function nextObject(client, uid, purgeId) {
  return (
    (
      await client.query(
        `SELECT po.object_id, po.beat_id, po.file_id, po.part_index, po.chat_id, po.message_id::text AS message_id, po.status,
          po.journal_ref, po.journal_sha256, po.attempts
          FROM catalog_purge_objects po
          WHERE po.user_id = $1 AND po.purge_id = $2
            AND (po.status IN ('PENDING', 'JOURNALED', 'DELETING') OR (po.status = 'UNCERTAIN' AND po.block_reason IS NULL))
          ORDER BY po.attempts, po.beat_id COLLATE "C", po.object_id COLLATE "C" LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [uid, purgeId],
      )
    ).rows[0] || null
  );
}
// Bloqueos (bajo lock de biblioteca y luego objeto): referencias vivas de otros beats u otra generación protegida, retención vigente, flags.
async function blockReasonFor(client, uid, gen, po, flags) {
  // READ COMMITTED: check references in a fresh statement after acquiring the physical lock.
  await client.query('SELECT catalog_lock_message($1,$2)', [po.chat_id, po.message_id]);
  const barrier = await client.query(
    `SELECT FROM catalog_media_objects
      WHERE chat_id=$1 AND message_id=$2 AND user_id<>$3 AND status IN ('DELETING','DELETED') LIMIT 1`,
    [po.chat_id, po.message_id, uid],
  );
  if (barrier.rows.length) return 'SHARED_OBJECT';
  const others = (
    await client.query(
      `SELECT count(*)::int AS n FROM catalog_part_locations l
        JOIN catalog_file_versions fv ON fv.user_id = l.user_id AND fv.generation_id = l.generation_id AND fv.file_id = l.file_id
        WHERE l.user_id = $1 AND l.object_id = $2
          AND (catalog_has_history_ref(l.user_id,l.generation_id,l.file_id)
            OR ((fv.beat_id <> $3 OR fv.generation_id <> $4) AND fv.status NOT IN ('DELETED', 'RETIRED')))`,
      [uid, po.object_id, po.beat_id, gen],
    )
  ).rows[0].n;
  const retained = (
    await client.query(
      `SELECT count(*)::int AS n FROM catalog_part_locations l
        JOIN catalog_file_versions fv ON fv.user_id = l.user_id AND fv.generation_id = l.generation_id AND fv.file_id = l.file_id
        WHERE l.user_id = $1 AND l.object_id = $2 AND fv.beat_id <> $3 AND fv.status = 'RETIRED'
          AND fv.retained_until IS NOT NULL AND fv.retained_until > now()`,
      [uid, po.object_id, po.beat_id],
    )
  ).rows[0].n;
  const otherGenRefs = (
    await client.query(
      `SELECT count(*)::int AS n FROM catalog_part_locations l
        JOIN catalog_generations g ON g.user_id = l.user_id AND g.generation_id = l.generation_id
        WHERE l.user_id = $1 AND l.object_id = $2 AND l.generation_id <> $3 AND g.status = 'RETIRED'`,
      [uid, po.object_id, gen],
    )
  ).rows[0].n; // generaciones RETIRED protegidas hasta su retención (0027)
  const otherUsers = await crossUserLiveRefs(client, { userId: uid, chatId: po.chat_id, messageId: po.message_id }); // Ola 5: copias guardadas
  return evaluateObjectBlock({
    otherLiveRefs: others + otherGenRefs + otherUsers,
    retainedUntilFuture: retained > 0,
    restoreHold: flags.restore_hold,
    cleanupEnabled: flags.cleanup_enabled,
  });
}
const countDeleted = (client, uid, purgeId, beatId) =>
  client.query(
    `UPDATE catalog_purge_items
      SET objects_deleted = (SELECT count(*) FROM catalog_purge_objects
        WHERE user_id = $1 AND purge_id = $2 AND beat_id = $3 AND status = 'DELETED')
      WHERE user_id = $1 AND purge_id = $2 AND beat_id = $3`,
    [uid, purgeId, beatId],
  );

function createPurgeCleanup({ pool, libraryTx, libraryHeaders, gateway, journal, hasGateway, hasJournal, metrics }) {
  const { translateError: sqlError } = libraryTx;

  // Escritura fuera de transacción tras una llamada externa: nunca pisa un resultado DELETED (un worker con lease vencido llega tarde).
  // `attempts` (opcional) la condiciona además a seguir siendo el dueño del intento: reclamación optimista antes de cualquier efecto externo.
  async function markObject(uid, purgeId, objectId, patch, { attempts = null } = {}) {
    const sets = [];
    const params = [uid, purgeId, objectId];
    for (const [k, v] of Object.entries(patch)) {
      params.push(v);
      sets.push(`${k} = $${params.length}`);
    }
    let guard = "status <> 'DELETED'";
    if (attempts != null) {
      params.push(attempts);
      guard = `status = 'PENDING' AND attempts = $${params.length}`;
    }
    return (
      await pool
        .query(
          `UPDATE catalog_purge_objects SET ${sets.join(', ')} WHERE user_id = $1 AND purge_id = $2 AND object_id = $3 AND ${guard}`,
          params,
        )
        .catch((e) => {
          throw sqlError(e);
        })
    ).rowCount;
  }
  // DELETED condicionado a la generación de borrado (un objeto re-adoptado o restaurado no se marca); recuento del item.
  async function confirmDeleted(userId, purgeId, po, evidence) {
    return libraryTx.continuePurge(userId, await libraryHeaders(userId), async ({ client, uid }) => {
      const r = await client.query(
        `UPDATE catalog_media_objects SET status = 'DELETED'
          WHERE user_id = $1 AND object_id = $2 AND status = 'DELETING' AND deletion_generation = $3 RETURNING object_id`,
        [uid, po.object_id, po.generation],
      );
      if (!r.rows.length) {
        await client.query(
          `UPDATE catalog_purge_objects
            SET status = 'UNCERTAIN', block_reason = $4, last_error = 'DELETION_GENERATION_MISMATCH'
            WHERE user_id = $1 AND purge_id = $2 AND object_id = $3`,
          [uid, purgeId, po.object_id, PARKED_REASON],
        );
        metrics.objectsUncertain++;
        return { purgeId, objectId: po.object_id, deleted: false, outcome: 'UNCERTAIN', reason: 'GENERATION_MISMATCH' };
      }
      await client.query(
        `UPDATE catalog_purge_objects
          SET status = 'DELETED', block_reason = NULL, deleted_at = now(), last_error = NULL
          WHERE user_id = $1 AND purge_id = $2 AND object_id = $3`,
        [uid, purgeId, po.object_id],
      );
      await client.query(`UPDATE catalog_media_grants SET status = 'REVOKED' WHERE user_id = $1 AND object_id = $2 AND status = 'ACTIVE'`, [
        uid,
        po.object_id,
      ]);
      await countDeleted(client, uid, purgeId, po.beat_id);
      metrics.objectsDeleted++;
      return { purgeId, objectId: po.object_id, deleted: true, outcome: 'DELETED', evidence };
    });
  }
  async function cleanupStep({ userId, purgeId } = {}) {
    // (1) tx corta: siguiente objeto; revalidar bajo lock de biblioteca (ya tomado por requireLibraryForMutation) y luego objeto
    const h = await libraryHeaders(userId);
    const picked = await libraryTx.continuePurge(userId, h, async ({ client, ctx, uid }) => {
      const p = (await client.query(PURGE_SQL, [uid, purgeId])).rows[0];
      if (!p) throw notFound('purge');
      const po = await nextObject(client, uid, purgeId);
      if (!po) return { none: true, status: p.status };
      const obj = (
        await client.query(
          `SELECT status, deletion_generation, chat_id, message_id::text FROM catalog_media_objects
            WHERE user_id = $1 AND object_id = $2 FOR UPDATE`,
          [uid, po.object_id],
        )
      ).rows[0];
      const set = (status, reason, extra = '') =>
        client.query(
          `UPDATE catalog_purge_objects SET status = $4, block_reason = $5${extra}
            WHERE user_id = $1 AND purge_id = $2 AND object_id = $3`,
          [uid, purgeId, po.object_id, status, reason],
        );
      // (la FK de catalog_purge_objects garantiza la fila física) ya borrado por otra purga → confirmado sin otra llamada
      if (obj.status === 'DELETED') {
        await client.query(
          `UPDATE catalog_purge_objects
            SET status = 'DELETED', block_reason = NULL, deleted_at = coalesce(deleted_at, now()),
              journal_ref = coalesce(journal_ref, 'prior')
            WHERE user_id = $1 AND purge_id = $2 AND object_id = $3`,
          [uid, purgeId, po.object_id],
        );
        await countDeleted(client, uid, purgeId, po.beat_id);
        return { none: false, outcome: 'DELETED', skipped: true };
      }
      // un intento anterior pudo llegar a Telegram (incierto, o reinicio tras el journal): solo se consulta, nunca se reenvía a ciegas
      if (po.status !== 'PENDING')
        return { none: false, reconcile: true, po: { ...po, generation: obj.deletion_generation || p.generation_id }, uid };
      if (po.attempts >= OBJECT_MAX_ATTEMPTS) {
        await set('BLOCKED', PARKED_REASON);
        metrics.objectsUncertain++;
        return { none: false, outcome: 'UNCERTAIN', reason: 'MAX_ATTEMPTS', objectId: po.object_id };
      }
      if (obj.chat_id !== po.chat_id || obj.message_id !== po.message_id) {
        await set('BLOCKED', 'PENDING_OPERATION');
        return { none: false, outcome: 'DEFERRED', reason: 'PENDING_OPERATION', objectId: po.object_id };
      }
      const reason = await blockReasonFor(client, uid, p.generation_id, po, await libFlags(client, uid));
      if (reason && KEPT_REASONS.includes(reason)) {
        await set('BLOCKED', reason);
        metrics.objectsKept++;
        return { none: false, outcome: 'KEPT', reason, objectId: po.object_id };
      }
      const defer = async (why) => {
        await set('BLOCKED', why);
        metrics.objectsDeferred++;
        return { none: false, outcome: 'DEFERRED', reason: why, objectId: po.object_id };
      };
      if (reason) return defer(reason);
      if (!hasGateway()) return defer('TRANSPORT_UNAVAILABLE');
      if (!hasJournal()) return defer('JOURNAL_UNAVAILABLE');
      // el mismo objeto físico con un borrado en vuelo en otra purga: esa fila lleva el resultado; esta espera sin efecto externo
      const elsewhere = (
        await client.query(
          `SELECT 1 FROM catalog_purge_objects
            WHERE user_id = $1 AND object_id = $2 AND purge_id <> $3
              AND (status IN ('JOURNALED', 'DELETING', 'UNCERTAIN') OR (status = 'PENDING' AND attempts > 0))
            LIMIT 1`,
          [uid, po.object_id, purgeId],
        )
      ).rows.length;
      if (elsewhere) return defer('PENDING_OPERATION');
      if (obj.status !== 'DELETING')
        await client.query(
          "UPDATE catalog_media_objects SET status = 'DELETING', deletion_generation = $3 WHERE user_id = $1 AND object_id = $2",
          [uid, po.object_id, p.generation_id],
        );
      await client.query(
        'UPDATE catalog_purge_objects SET attempts = attempts + 1 WHERE user_id = $1 AND purge_id = $2 AND object_id = $3',
        [uid, purgeId, po.object_id],
      );
      return {
        none: false,
        po: {
          ...po,
          attempt: po.attempts + 1,
          generation: obj.status === 'DELETING' && obj.deletion_generation ? obj.deletion_generation : p.generation_id,
        },
        uid,
      };
    });
    if (!picked.po) return { purgeId, ...picked };
    const { po, uid } = picked;
    if (picked.reconcile) {
      // (R) reconciliación segura: solo lectura en el proveedor
      let absence;
      try {
        absence = await gateway.probeAbsence({ chatId: po.chat_id, messageId: Number(po.message_id) });
      } catch (error) {
        absence = null;
        await markObject(uid, purgeId, po.object_id, {
          status: 'UNCERTAIN',
          block_reason: PARKED_REASON,
          last_error: `RECONCILE: ${String(error?.code || error?.message || error).slice(0, 200)}`,
        });
        metrics.objectsUncertain++;
        return { purgeId, objectId: po.object_id, deleted: false, outcome: 'UNCERTAIN', reconciled: false };
      }
      if (absence && absence.absent === true) return confirmDeleted(userId, purgeId, po, absence.evidence);
      // presente: el borrado anterior no se aplicó → puede intentarse otra vez (tope de intentos existente)
      await markObject(uid, purgeId, po.object_id, {
        status: 'PENDING',
        block_reason: null,
        last_error: `RECONCILED_PRESENT: ${absence && absence.evidence}`,
      });
      return { purgeId, objectId: po.object_id, deleted: false, outcome: 'PENDING', reconciled: true };
    }
    // (2) journal externo: append + verify ANTES del delete. Sin persistencia demostrada no hay delete (diferido, sin efecto externo).
    let journalRef = po.journal_ref;
    let journalSha = po.journal_sha256;
    if (!journalRef) {
      try {
        const entry = {
          userId: uid,
          purgeId,
          objectId: po.object_id,
          beatId: po.beat_id,
          fileId: po.file_id,
          partIndex: po.part_index,
          chatId: po.chat_id,
          messageId: Number(po.message_id),
          generation: po.generation,
          kind: 'DELETE_INTENT',
        };
        const j = await journal.append(entry);
        const ok = j && j.ref && j.sha256 && (await journal.verify(j.ref, j.sha256));
        if (!ok) throw Object.assign(new Error('journal persistence could not be verified'), { code: 'JOURNAL_UNVERIFIED' });
        journalRef = j.ref;
        journalSha = j.sha256;
      } catch (error) {
        metrics.journalFailures++;
        metrics.objectsDeferred++;
        await markObject(
          uid,
          purgeId,
          po.object_id,
          {
            status: 'BLOCKED',
            block_reason: 'JOURNAL_UNAVAILABLE',
            last_error: `JOURNAL: ${String(error?.code || error?.message || error).slice(0, 200)}`,
          },
          { attempts: po.attempt },
        );
        return { purgeId, objectId: po.object_id, deleted: false, outcome: 'DEFERRED', reason: 'JOURNAL_UNAVAILABLE' };
      }
    }
    // a partir de aquí el borrado puede llegar a Telegram: la fila queda DELETING (un reinicio la reconcilia, no la reenvía). Solo el dueño del
    // intento vigente la reclama: otro worker que tomó el mismo objeto después (intento posterior) gana y este no envía nada.
    const claimed = await markObject(
      uid,
      purgeId,
      po.object_id,
      { journal_ref: journalRef, journal_sha256: journalSha, status: 'DELETING', block_reason: null },
      { attempts: po.attempt },
    );
    if (!claimed) return { purgeId, objectId: po.object_id, deleted: false, outcome: 'SKIPPED', reason: 'CLAIMED_ELSEWHERE' };
    // (3) remoto: borrar y comprobar ausencia con lector autorizado (sin SQL retenido)
    try {
      await gateway.deleteMessage({ chatId: po.chat_id, messageId: Number(po.message_id) });
    } catch (error) {
      const c = classifyProviderError(error);
      if (c.outcome === 'NOT_APPLIED') {
        await markObject(uid, purgeId, po.object_id, { status: 'PENDING', last_error: `NOT_APPLIED: ${c.reason}` });
        throw new PurgeStepError('PURGE_PROVIDER_BUSY', `provider rejected the delete for now (${c.reason})`, {
          transient: true,
          retryAfterMs: c.retryAfterMs,
          reason: c.reason,
        });
      }
      if (c.outcome === 'REJECTED') {
        // el RPC no se aplicó; si el mensaje ya no existe (p. ej. MESSAGE_ID_INVALID) la consulta lo demuestra
        const gone = await gateway.probeAbsence({ chatId: po.chat_id, messageId: Number(po.message_id) }).catch(() => null);
        if (gone && gone.absent === true) return confirmDeleted(userId, purgeId, po, gone.evidence);
        await markObject(uid, purgeId, po.object_id, {
          status: 'BLOCKED',
          block_reason: REJECTED_REASON,
          last_error: `${c.reason}: ${String(error?.message || error).slice(0, 180)}`,
        });
        metrics.objectsRejected++;
        return { purgeId, objectId: po.object_id, deleted: false, outcome: 'REJECTED', reason: c.reason };
      }
      await markObject(uid, purgeId, po.object_id, {
        status: 'UNCERTAIN',
        last_error: `${c.reason}: ${String(error?.message || error).slice(0, 180)}`,
      });
      metrics.objectsUncertain++;
      return { purgeId, objectId: po.object_id, deleted: false, outcome: 'UNCERTAIN', reason: c.reason };
    }
    let absence = null;
    try {
      absence = await gateway.probeAbsence({ chatId: po.chat_id, messageId: Number(po.message_id) });
    } catch (error) {
      absence = { absent: false, evidence: `PROBE: ${String(error?.code || error?.message || error).slice(0, 120)}` };
    }
    if (absence && absence.absent === true) return confirmDeleted(userId, purgeId, po, absence.evidence);
    await markObject(uid, purgeId, po.object_id, {
      status: 'UNCERTAIN',
      last_error: `UNPROVEN_AFTER_DELETE: ${absence && absence.evidence}`,
    });
    metrics.objectsUncertain++;
    return { purgeId, objectId: po.object_id, deleted: false, outcome: 'UNCERTAIN', reason: 'UNPROVEN_AFTER_DELETE' };
  }

  return { cleanupStep };
}

module.exports = { createPurgeCleanup };
