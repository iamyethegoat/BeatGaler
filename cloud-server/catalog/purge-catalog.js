'use strict';
// Fase de catálogo de una purga: pedirla, enumerar los beats de la papelera y sacarlos de la biblioteca con su manifiesto de limpieza.

const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const facets = require('./facets');
const { releaseHolds } = require('./file-keys');
const { evaluateBeatBlock, PARKED_REASON } = require('./purge-rules');
const { OBJECT_MAX_ATTEMPTS, PURGE_SQL, purgeDto, libFlags, hasActiveJob, finishPurgeRow } = require('./purge-rows');

const ENUMERATE_BATCH = 50;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function createPurgeCatalogPhase({ libraryTx, libraryHeaders, hasGateway, hasJournal, metrics, randomUUID }) {
  const enqueueCleanupJob = (enqueue, purgeId) =>
    enqueue({ jobId: `job-pclean-${randomUUID()}`.slice(0, 64), kind: 'PURGE', operationId: purgeId, payload: { purgeId } });

  // ---------- catálogo: un beat sale definitivamente de la biblioteca (TRASH, o PURGING de antes de E81) → PURGED ----------
  async function purgeFromCatalog(client, uid, gen, beatId, purgeId, fromState, revision, objectsTotal, publish) {
    const ids = [uid, gen, beatId];
    await client.query(
      `UPDATE catalog_cowork
        SET state='CLOSED', closed_at=now(), reason='PURGE', closed_by=$1, version=version+1
        WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND state<>'CLOSED'`,
      ids,
    );
    await client.query('DELETE FROM catalog_history_files WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3', ids);
    await client.query('DELETE FROM catalog_beat_history WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3', ids);
    // Ola 6 (0094): las estrellas personales de los colaboradores sobre este beat se van con él.
    await client.query('DELETE FROM catalog_personal_ratings WHERE owner_id=$1 AND generation_id=$2 AND beat_id=$3', ids);
    const facetsBefore = await facets.snapshotGroups(client, uid, gen, [beatId]);
    await client.query(
      `UPDATE catalog_beats SET state = 'PURGED', version = version + 1, updated_at = now()
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`,
      [uid, gen, beatId],
    );
    await client.query(
      `UPDATE catalog_file_versions SET status = 'DELETED'
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND status <> 'DELETED'`,
      [uid, gen, beatId],
    );
    // Ola 5: una copia guardada suelta aquí las claves del autor (sus retenciones) y su procedencia queda RELEASED, en la misma transacción.
    if (
      (
        await client.query(
          `UPDATE catalog_beat_copies SET state = 'RELEASED', released_at = now()
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND state = 'ACTIVE'`,
          [uid, gen, beatId],
        )
      ).rowCount
    ) {
      const fileIds = (
        await client.query(`SELECT file_id FROM catalog_file_versions WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
          uid,
          gen,
          beatId,
        ])
      ).rows.map((r) => r.file_id);
      await releaseHolds(client, { holderUserId: uid, generationId: gen, fileIds });
    }
    // Facetas por delta (la faceta TRASH deja de contar el beat; los grupos siguen al estado por FK ON UPDATE CASCADE), bajo el lock de biblioteca.
    await facets.applyFacetDelta(client, uid, gen, facetsBefore, await facets.snapshotGroups(client, uid, gen, [beatId]), revision);
    // tombstone CATALOG (R11: compatible con el exportador) en la misma transacción que el PURGED; 0026 lo prohíbe mientras el beat está vivo
    await client.query(
      `INSERT INTO catalog_tombstones(user_id, generation_id, beat_id, source, deleted_at, assets_known)
        VALUES ($1, $2, $3, 'CATALOG', now(), true)
        ON CONFLICT (user_id, generation_id, beat_id) DO UPDATE SET deleted_at = coalesce(catalog_tombstones.deleted_at, now())`,
      [uid, gen, beatId],
    );
    // concesiones de medios vivas: el beat ya no es accesible (media.js también lo niega por estado)
    await client.query(
      `UPDATE catalog_media_grants SET status = 'REVOKED'
        WHERE user_id = $1 AND status = 'ACTIVE'
          AND object_id IN (SELECT object_id FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2 AND beat_id = $3)`,
      [uid, purgeId, beatId],
    );
    // 0029 no define BEAT_PURGED: evento OPERATION_STATUS con payload explícito (kind PURGE, status PURGED)
    await publish({
      counters: fromState === 'PURGING' ? { purging: -1 } : { trash: -1 },
      events: [
        {
          kind: 'OPERATION_STATUS',
          beatId,
          version: null,
          operationId: purgeId,
          payload: { kind: 'PURGE', status: 'PURGED', beatId, objects: objectsTotal },
        },
      ],
    });
    await client.query(
      `UPDATE catalog_purge_items
        SET status = 'PURGED', block_reason = NULL, purged_at = now(), enumerated_at = coalesce(enumerated_at, now()),
          objects_total = $4
        WHERE user_id = $1 AND purge_id = $2 AND beat_id = $3`,
      [uid, purgeId, beatId, objectsTotal],
    );
    metrics.purged++;
  }

  // Estados anteriores a E81 (beats que quedaron en PURGING, purgas DELETING): el catálogo se cierra igual que ahora (PURGED) y sus objetos
  // pendientes siguen como limpieza durable del mismo manifiesto. Bajo el lock de biblioteca.
  async function settlePriorPurging(client, uid, gen, revision, publish) {
    const rows = (
      await client.query(
        `SELECT b.beat_id,
          (SELECT i.purge_id FROM catalog_purge_items i
            JOIN catalog_purges p ON p.user_id = i.user_id AND p.purge_id = i.purge_id
            WHERE i.user_id = b.user_id AND i.beat_id = b.beat_id AND p.generation_id = b.generation_id
            ORDER BY p.created_at DESC LIMIT 1) AS purge_id
          FROM catalog_beats b
          WHERE b.user_id = $1 AND b.generation_id = $2 AND b.state = 'PURGING' ORDER BY b.beat_id COLLATE "C" FOR UPDATE`,
        [uid, gen],
      )
    ).rows;
    for (const r of rows) {
      if (!r.purge_id) continue; // sin manifiesto no hay de dónde sacar sus referencias: se deja para el operador (no se inventa)
      const n = (
        await client.query(`SELECT count(*)::int AS n FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2 AND beat_id = $3`, [
          uid,
          r.purge_id,
          r.beat_id,
        ])
      ).rows[0].n;
      await purgeFromCatalog(client, uid, gen, r.beat_id, r.purge_id, 'PURGING', revision, n, publish);
    }
    const live = (await client.query("SELECT purge_id FROM catalog_purges WHERE user_id = $1 AND status = 'DELETING' FOR UPDATE", [uid]))
      .rows;
    for (const p of live) {
      await client.query(
        `UPDATE catalog_purge_items SET status = 'BLOCKED', block_reason = 'BEAT_STATE'
          WHERE user_id = $1 AND purge_id = $2 AND status IN ('PENDING', 'ENUMERATED', 'DELETING')`,
        [uid, p.purge_id],
      );
      await finishPurgeRow(client, uid, p.purge_id);
    }
    return rows.length + live.length;
  }

  // Reanudación explícita: lo diferido cuya causa ya no aplica vuelve a PENDING, lo incierto aparcado vuelve a reconciliarse (solo consulta),
  // y cada purga con trabajo accionable y sin job vivo recibe uno. REJECTED y el tope de intentos no se tocan (operador).
  async function resumeCleanupTx(client, uid, enqueue) {
    const flags = await libFlags(client, uid);
    const ready = [];
    if (!flags.restore_hold) ready.push('RESTORE_HOLD');
    if (!flags.restore_hold && flags.cleanup_enabled) ready.push('CLEANUP_DISABLED');
    if (hasJournal()) ready.push('JOURNAL_UNAVAILABLE');
    if (hasGateway()) ready.push('TRANSPORT_UNAVAILABLE');
    ready.push('PENDING_OPERATION');
    const requeued = (
      await client.query(
        `UPDATE catalog_purge_objects SET status = 'PENDING', block_reason = NULL
          WHERE user_id = $1 AND status = 'BLOCKED' AND block_reason = ANY($2::text[]) AND attempts < $3`,
        [uid, ready, OBJECT_MAX_ATTEMPTS],
      )
    ).rowCount;
    const unparked = hasGateway()
      ? (
          await client.query(
            'UPDATE catalog_purge_objects SET block_reason = NULL WHERE user_id = $1 AND status = $2 AND block_reason = $3',
            [uid, 'UNCERTAIN', PARKED_REASON],
          )
        ).rowCount
      : 0;
    const purges = (
      await client.query(
        `SELECT DISTINCT purge_id FROM catalog_purge_objects
          WHERE user_id = $1
            AND (status IN ('PENDING', 'JOURNALED', 'DELETING') OR (status = 'UNCERTAIN' AND block_reason IS NULL))`,
        [uid],
      )
    ).rows;
    let jobs = 0;
    for (const p of purges)
      if (!(await hasActiveJob(client, uid, p.purge_id))) {
        await enqueueCleanupJob(enqueue, p.purge_id);
        jobs++;
      }
    metrics.resumed += requeued + unparked;
    return { requeued, unparked, jobs };
  }

  // ---------- POST /operations {kind: PURGE, scope: ALL_TRASH | {beatIds}} → 202 ----------
  async function requestPurge({ userId, era, epoch, idempotencyKey, scope = 'ALL_TRASH', beatIds = null } = {}) {
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) throw inputInvalid('IDEMPOTENCY_KEY');
    const kind = scope === 'ITEMS' || Array.isArray(beatIds) ? 'ITEMS' : scope === 'ALL_TRASH' ? 'ALL_TRASH' : null;
    if (!kind) throw inputInvalid('PURGE_SCOPE');
    const ids = kind === 'ITEMS' ? [...new Set((beatIds || []).map(String))] : [];
    if (kind === 'ITEMS' && (ids.length === 0 || ids.length > 240)) throw inputInvalid('PURGE_ITEMS', { max: 240 });
    const hash = sha256Hex(canonicalJson({ kind, ids }));
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, enqueue, publish }) => {
      const replay = (
        await client.query(`SELECT purge_id, request_hash FROM catalog_purges WHERE user_id = $1 AND idempotency_key = $2`, [
          uid,
          idempotencyKey,
        ])
      ).rows[0];
      if (replay) {
        if (replay.request_hash !== hash)
          throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {
            operation_id: replay.purge_id,
          });
        return purgeDto(client, uid, replay.purge_id, { replay: true, created: false });
      }
      const gen = ctx.generation_id;
      await settlePriorPurging(client, uid, gen, ctx.revision, publish);
      // Solo la fase de catálogo (ENUMERATING, breve y sin Telegram) es exclusiva; la limpieza física de purgas anteriores no impide otra.
      const live = (
        await client.query("SELECT purge_id FROM catalog_purges WHERE user_id = $1 AND status = 'ENUMERATING' FOR UPDATE", [uid])
      ).rows[0];
      if (live) {
        if (!(await hasActiveJob(client, uid, live.purge_id))) {
          await enqueueCleanupJob(enqueue, live.purge_id);
          const e = new CatalogQueryError('PURGE_IN_PROGRESS', 409, 'another purge is already in progress for this library', {
            operation_id: live.purge_id,
            resumed: true,
          });
          e.commit = true;
          throw e;
        }
        throw new CatalogQueryError('PURGE_IN_PROGRESS', 409, 'another purge is already in progress for this library', {
          operation_id: live.purge_id,
        });
      }
      // límite de papelera capturado en la revisión actual: lo enviado a la papelera después queda fuera (TAREAS §T15.1)
      const limit = (
        await client.query(
          `SELECT coalesce(max(export_position), -1)::int AS p FROM catalog_trash_entries
            WHERE user_id = $1 AND generation_id = $2 AND beat_state = 'TRASH'`,
          [uid, gen],
        )
      ).rows[0].p;
      if (kind === 'ITEMS') {
        const rows = (
          await client.query(
            'SELECT beat_id, state FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = ANY($3::text[])',
            [uid, gen, ids],
          )
        ).rows;
        const byId = new Map(rows.map((r) => [r.beat_id, r.state]));
        const bad = ids.filter((id) => byId.get(id) !== 'TRASH');
        if (bad.length)
          throw new CatalogQueryError('BEAT_NOT_IN_TRASH', 409, 'only beats in TRASH can be purged', { beat_ids: bad.slice(0, 20) });
      }
      const purgeId = `op-purge-${randomUUID()}`;
      await client.query(
        `INSERT INTO catalog_purges(user_id, purge_id, generation_id, authority_epoch, base_revision, scope, limit_position,
          idempotency_key, request_hash, status, enumeration_cursor, total_items)
          VALUES ($1, $2, $3, $4::bigint, $5::bigint, $6, $7, $8, $9, 'ENUMERATING', -1, $10)`,
        [
          uid,
          purgeId,
          gen,
          ctx.authority_epoch,
          ctx.revision,
          kind,
          kind === 'ALL_TRASH' && limit >= 0 ? limit : null,
          idempotencyKey,
          hash,
          kind === 'ITEMS' ? ids.length : 0,
        ],
      ); // papelera vacía → limit NULL (ningún item entra)
      if (kind === 'ITEMS')
        for (const id of ids)
          await client.query(`INSERT INTO catalog_purge_items(user_id, purge_id, beat_id, status) VALUES ($1, $2, $3, 'PENDING')`, [
            uid,
            purgeId,
            id,
          ]);
      // el worker (C8) recorre la papelera en lotes y luego limpia objetos; el job nace en la misma transacción que la intención
      await enqueue({ jobId: `job-purge-${purgeId}`.slice(0, 64), kind: 'PURGE', operationId: purgeId, payload: { purgeId } });
      // una acción explícita del usuario reanuda la limpieza diferida de purgas anteriores (si su causa ya no aplica)
      await resumeCleanupTx(client, uid, enqueue);
      metrics.requested++;
      return purgeDto(client, uid, purgeId, { replay: false, created: true, status: 'ENUMERATING' });
    });
  }

  // ---------- fase de catálogo (worker): lotes ≤50 → manifiesto de limpieza + PURGED en la misma transacción ----------
  async function enumerateStep({ userId, purgeId, batch = ENUMERATE_BATCH } = {}) {
    const h = await libraryHeaders(userId);
    return libraryTx.continuePurge(userId, h, async ({ client, ctx, uid, publish }) => {
      const p = (await client.query(`${PURGE_SQL} FOR UPDATE`, [uid, purgeId])).rows[0];
      if (!p) throw notFound('purge');
      if (p.status !== 'ENUMERATING') return { purgeId, status: p.status, enumerated: 0, done: true };
      if (p.generation_id !== ctx.generation_id || p.authority_epoch !== ctx.authority_epoch) {
        await client.query(
          `UPDATE catalog_purges
            SET status = 'BLOCKED', last_error = 'EPOCH_CHANGED', completed_at = now(), updated_at = now()
            WHERE user_id = $1 AND purge_id = $2`,
          [uid, purgeId],
        );
        return { purgeId, status: 'BLOCKED', enumerated: 0, done: true };
      }
      const gen = p.generation_id;
      const n = Math.min(ENUMERATE_BATCH, Math.max(1, batch));
      let rows;
      if (p.scope === 'ALL_TRASH') {
        rows = (
          await client.query(
            `SELECT t.beat_id, t.export_position FROM catalog_trash_entries t
              WHERE t.user_id = $1 AND t.generation_id = $2 AND t.beat_state = 'TRASH' AND t.export_position > $3
                AND t.export_position <= $4
              ORDER BY t.export_position LIMIT $5`,
            [uid, gen, p.enumeration_cursor, p.limit_position, n],
          )
        ).rows;
        for (const r of rows)
          await client.query(
            `INSERT INTO catalog_purge_items(user_id, purge_id, beat_id, status)
              VALUES ($1, $2, $3, 'PENDING')
              ON CONFLICT DO NOTHING`,
            [uid, purgeId, r.beat_id],
          );
      } else {
        rows = (
          await client.query(
            `SELECT i.beat_id, 0 AS export_position FROM catalog_purge_items i
              WHERE i.user_id = $1 AND i.purge_id = $2 AND i.status = 'PENDING' ORDER BY i.beat_id COLLATE "C" LIMIT $3`,
            [uid, purgeId, n],
          )
        ).rows;
      }
      let enumerated = 0;
      const block = (beatId, reason) =>
        client.query(
          `UPDATE catalog_purge_items
            SET status = 'BLOCKED', block_reason = $4, enumerated_at = now()
            WHERE user_id = $1 AND purge_id = $2 AND beat_id = $3`,
          [uid, purgeId, beatId, reason],
        );
      for (const r of rows) {
        const b = (
          await client.query(`SELECT state FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 FOR UPDATE`, [
            uid,
            gen,
            r.beat_id,
          ])
        ).rows[0];
        if (!b || b.state !== 'TRASH') {
          await block(r.beat_id, 'BEAT_STATE');
          continue;
        }
        // manifiesto de objetos: versiones (todas: actuales, retenidas, STAGED, REVIEW) → partes → ubicaciones PRIMARY; recibos no confirmados →
        // objetos sin vincular
        const locs = (
          await client.query(
            `SELECT l.object_id, l.reference_class, l.file_id, l.part_index, o.chat_id, o.message_id::text AS message_id
              FROM catalog_file_versions fv
              JOIN catalog_file_parts fp ON fp.user_id = fv.user_id AND fp.generation_id = fv.generation_id
                AND fp.file_id = fv.file_id
              JOIN catalog_part_locations l ON l.user_id = fp.user_id AND l.generation_id = fp.generation_id
                AND l.file_id = fp.file_id AND l.part_index = fp.part_index AND l.location = 'PRIMARY'
              LEFT JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id
              WHERE fv.user_id = $1 AND fv.generation_id = $2 AND fv.beat_id = $3 AND fv.status <> 'DELETED'`,
            [uid, gen, r.beat_id],
          )
        ).rows;
        const pendingOps = (
          await client.query(
            `SELECT count(*)::int AS n FROM catalog_transfer_operations o
              WHERE o.user_id = $1 AND o.beat_id = $2
                AND o.status IN ('PREPARED', 'TRANSFERRING', 'VERIFYING', 'READY', 'RECONCILE')`,
            [uid, r.beat_id],
          )
        ).rows[0].n;
        // Identidad física desconocida (OPAQUE) o transferencia en vuelo (sus recibos aún pueden cambiar): el beat sigue en la papelera, intacto.
        const reason = evaluateBeatBlock({
          opaque: locs.some((l) => l.reference_class !== 'KNOWN' || !l.object_id),
          pendingOperations: pendingOps,
        });
        if (reason) {
          await block(r.beat_id, reason);
          continue;
        }
        const receipts = (
          await client.query(
            `SELECT p.chat_id, p.provider_message_id::text AS message_id, p.provider_document_id, p.receipt_json
              FROM catalog_operation_parts p
              JOIN catalog_transfer_operations o ON o.user_id = p.user_id AND o.operation_id = p.operation_id
              WHERE p.user_id = $1 AND o.beat_id = $2 AND o.status <> 'COMMITTED' AND p.provider_message_id IS NOT NULL`,
            [uid, r.beat_id],
          )
        ).rows;
        const objects = new Map();
        for (const l of locs)
          objects.set(l.object_id, {
            objectId: l.object_id,
            fileId: l.file_id,
            partIndex: l.part_index,
            chatId: l.chat_id,
            messageId: l.message_id,
          });
        for (const rc of receipts) {
          // objeto sin vincular (recibo de una operación no confirmada, p. ej. REPLACE en CONFLICT): su identidad física se registra antes de
          // poder borrarlo (el journal y la confirmación necesitan una fila de catalog_media_objects); nunca se borra por intuición.
          const oid = `tg:${rc.chat_id}:${rc.message_id}`;
          const exists = (await client.query('SELECT 1 FROM catalog_media_objects WHERE user_id = $1 AND object_id = $2', [uid, oid])).rows
            .length;
          if (!exists) {
            const sender = (() => {
              try {
                const j = JSON.parse(rc.receipt_json || '{}');
                return j && j.senderId != null && /^-?[0-9]{1,20}$/.test(String(j.senderId)) ? String(j.senderId) : null;
              } catch {
                return null;
              }
            })();
            await client.query(
              `INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, sender_id,
                verified_at, status)
                VALUES ($1, $2, 'telegram', $3, $4::bigint, $5, $6, now(), 'PRESENT')
                ON CONFLICT DO NOTHING`,
              [uid, oid, rc.chat_id, rc.message_id, rc.provider_document_id, sender],
            );
          }
          if (!objects.has(oid))
            objects.set(oid, { objectId: oid, fileId: null, partIndex: null, chatId: rc.chat_id, messageId: rc.message_id });
        }
        // manifiesto ANTES de sacar el beat del catálogo (misma transacción): las referencias de limpieza nunca se pierden
        for (const o of objects.values())
          await client.query(
            `INSERT INTO catalog_purge_objects(user_id, purge_id, object_id, beat_id, file_id, part_index, chat_id, message_id,
              status)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, 'PENDING')
              ON CONFLICT DO NOTHING`,
            [uid, purgeId, o.objectId, r.beat_id, o.fileId, o.partIndex, o.chatId, o.messageId],
          );
        await purgeFromCatalog(client, uid, gen, r.beat_id, purgeId, 'TRASH', ctx.revision, objects.size, publish);
        enumerated++;
        metrics.itemsEnumerated++;
      }
      const cursor = p.scope === 'ALL_TRASH' && rows.length ? Number(rows[rows.length - 1].export_position) : p.enumeration_cursor;
      const done = rows.length < n;
      await client.query(`UPDATE catalog_purges SET enumeration_cursor = $3, updated_at = now() WHERE user_id = $1 AND purge_id = $2`, [
        uid,
        purgeId,
        cursor,
      ]);
      const status = done ? await finishPurgeRow(client, uid, purgeId) : 'ENUMERATING';
      return { purgeId, status, enumerated, done };
    });
  }

  return { requestPurge, enumerateStep, settlePriorPurging, resumeCleanupTx };
}

module.exports = { ENUMERATE_BATCH, createPurgeCatalogPhase };
