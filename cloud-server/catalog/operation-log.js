'use strict';
// Registro de las mutaciones en catalog_operations: repetición con la misma clave y alta de la operación con su resultado.

const { canonicalJson } = require('./authority');
const { CatalogQueryError } = require('./cursor');
const { requireIdempotencyKey } = require('./requests');

// Idempotencia C5: misma clave y mismo hash → resultado persistido; distinto → 409 sin efectos.
async function idempotency(client, uid, key, hash) {
  requireIdempotencyKey(key);
  const r = (
    await client.query(
      'SELECT operation_id, request_hash, result_json, status FROM catalog_operations WHERE user_id = $1 AND idempotency_key = $2',
      [uid, key],
    )
  ).rows[0];
  if (!r) return null;
  if (r.request_hash !== hash)
    throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {
      operation_id: r.operation_id,
    });
  return { replay: true, operationId: r.operation_id, result: r.result_json ? JSON.parse(r.result_json) : null, status: r.status };
}

function createOperationLog({ randomUUID }) {
  async function recordOperation(client, uid, ctx, { kind, key, hash, payload, result, status = 'COMPLETED', extra = {} }) {
    const operationId = `op-${randomUUID()}`;
    await client.query(
      `INSERT INTO catalog_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind, idempotency_key,
        request_hash, payload_json, result_json, status, set_id, selection_id, selection_version, expected_revision,
        total_frozen, frontier_beat_id, completed_at)
        VALUES ($1, $2, $3, $4::uuid, $5::bigint, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::bigint, $16::bigint, $17, CASE
          WHEN $11 IN ('COMPLETED','PARTIAL','CANCELLED') THEN now() ELSE NULL END)`,
      [
        uid,
        operationId,
        ctx.generation_id,
        ctx.authority_era,
        ctx.authority_epoch,
        kind,
        key,
        hash,
        canonicalJson(payload),
        result ? canonicalJson(result) : null,
        status,
        extra.setId || null,
        extra.selectionId || null,
        extra.selectionVersion ?? null,
        extra.expectedRevision ?? null,
        extra.totalFrozen ?? 0,
        extra.frontierBeatId || null,
      ],
    );
    return operationId;
  }

  return { recordOperation };
}

module.exports = { idempotency, createOperationLog };
