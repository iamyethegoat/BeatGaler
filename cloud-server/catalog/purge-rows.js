'use strict';
// Filas de una purga: su SQL de lectura, su DTO y las piezas que comparten la fase de catálogo y la limpieza física.

const { notFound } = require('./cursor');
const { KEPT_REASONS, DEFERRED_REASONS, REJECTED_REASON, PARKED_REASON } = require('./purge-rules');

const OBJECT_MAX_ATTEMPTS = 8;

const PURGE_SQL = `SELECT purge_id, generation_id, authority_epoch::text AS authority_epoch, base_revision::text AS base_revision,
  scope, limit_position, status, enumeration_cursor, total_items, purged_items, blocked_items, last_error,
  created_at, updated_at, completed_at
  FROM catalog_purges
  WHERE user_id = $1 AND purge_id = $2`;
// Resumen de la limpieza física: confirmado / conservado (otro lo usa) / rechazado / incierto / pendiente (en curso o diferido).
const CLEANUP_SQL = `SELECT count(*) FILTER (WHERE status = 'DELETED')::int AS deleted,
  count(*) FILTER (WHERE status = 'BLOCKED' AND block_reason = ANY($3::text[]))::int AS kept,
  count(*) FILTER (WHERE status = 'BLOCKED' AND block_reason = $4)::int AS rejected,
  count(*) FILTER (WHERE status = 'UNCERTAIN'
    OR (status = 'BLOCKED' AND block_reason = $5))::int AS uncertain,
  count(*) FILTER (WHERE status IN ('PENDING', 'JOURNALED', 'DELETING')
    OR (status = 'BLOCKED' AND block_reason = ANY($6::text[])))::int AS pending
  FROM catalog_purge_objects
  WHERE user_id = $1 AND purge_id = $2`;
async function purgeDto(client, uid, purgeId, extra = {}) {
  const p = (await client.query(PURGE_SQL, [uid, purgeId])).rows[0];
  if (!p) throw notFound('purge');
  const items = (
    await client.query(
      `SELECT beat_id, status, block_reason, objects_total, objects_deleted FROM catalog_purge_items
        WHERE user_id = $1 AND purge_id = $2 ORDER BY beat_id COLLATE "C" LIMIT 240`,
      [uid, purgeId],
    )
  ).rows;
  const objects = (
    await client.query(
      'SELECT status, count(*)::int AS n FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2 GROUP BY status',
      [uid, purgeId],
    )
  ).rows;
  const cleanup = (await client.query(CLEANUP_SQL, [uid, purgeId, KEPT_REASONS, REJECTED_REASON, PARKED_REASON, DEFERRED_REASONS])).rows[0];
  return {
    operationId: p.purge_id,
    purgeId: p.purge_id,
    kind: 'PURGE',
    status: p.status,
    scope: p.scope,
    baseRevision: p.base_revision,
    epoch: p.authority_epoch,
    progress: {
      total: p.total_items,
      purged: p.purged_items,
      blocked: p.blocked_items,
      pending: Math.max(0, p.total_items - p.purged_items - p.blocked_items),
      objects: Object.fromEntries(objects.map((o) => [o.status, o.n])),
    },
    cleanup,
    items: items.map((i) => ({
      beatId: i.beat_id,
      status: i.status,
      blockReason: i.block_reason,
      objectsTotal: i.objects_total,
      objectsDeleted: i.objects_deleted,
    })),
    lastError: p.last_error,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    completedAt: p.completed_at,
    durable: true,
    ...extra,
  };
}
const libFlags = async (client, uid) =>
  (await client.query('SELECT restore_hold, cleanup_enabled FROM catalog_libraries WHERE user_id = $1', [uid])).rows[0];
const hasActiveJob = async (client, uid, purgeId) =>
  (
    await client.query(
      `SELECT 1 FROM catalog_jobs
        WHERE user_id = $1 AND kind = 'PURGE' AND operation_id = $2 AND state IN ('QUEUED', 'LEASED') LIMIT 1`,
      [uid, purgeId],
    )
  ).rows.length > 0;
async function finishPurgeRow(client, uid, purgeId, status = null) {
  const agg = (
    await client.query(
      `SELECT count(*) FILTER (WHERE status = 'PURGED')::int AS purged,
        count(*) FILTER (WHERE status = 'BLOCKED')::int AS blocked, count(*)::int AS total
        FROM catalog_purge_items
        WHERE user_id = $1 AND purge_id = $2`,
      [uid, purgeId],
    )
  ).rows[0];
  const final = status || (agg.blocked === 0 ? 'PURGED' : agg.purged === 0 ? 'BLOCKED' : 'PARTIAL');
  await client.query(
    `UPDATE catalog_purges
      SET status = $3, total_items = $4, purged_items = $5, blocked_items = $6, completed_at = coalesce(completed_at, now()),
        updated_at = now()
      WHERE user_id = $1 AND purge_id = $2`,
    [uid, purgeId, final, agg.total, agg.purged, agg.blocked],
  );
  return final;
}

module.exports = { OBJECT_MAX_ATTEMPTS, PURGE_SQL, purgeDto, libFlags, hasActiveJob, finishPurgeRow };
