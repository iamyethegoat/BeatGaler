'use strict';
// Filas de una transferencia: formas de sus identificadores, SQL de lectura, su DTO y la regla de «pudo enviarse».

const crypto = require('crypto');
const { notFound } = require('./cursor');

const RESERVATION_TTL_MS = 15 * 60_000;
const RESERVATION_MAX_MS = 24 * 60 * 60_000;
const SHA_RE = /^[0-9a-f]{64}$/;
const SENDER_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const DOCUMENT_ID_RE = /^-?[0-9]{1,20}$/; // id de documento de Telegram (int64), como en provider_document_id
// Remitente de una operación y de sus partes antes del ticket. Una parte sin atar no se despacha.
const UNBOUND = 'UNBOUND';
// `last_error` de una operación cancelada cuando algo pudo haberse enviado ya.
const CANCEL_AFTER_DISPATCH = 'CANCEL_AFTER_DISPATCH';
// Cancelada y aún sin cerrar: lo que llegue después (recibo, verificación) se anota en su parte, pero ya no se instala nunca.
const CLOSED = Object.freeze(['COMMITTED', 'CANCELED', 'FAILED']);
const isCancelling = (o) => o.last_error === CANCEL_AFTER_DISPATCH && !CLOSED.includes(o.status);

// Únicos estados en los que ninguna parte puede haber llegado al proveedor (VERIFYING/READY/CONFLICT ya tienen recibo o verificación).
const DISCARDABLE_STATUSES = Object.freeze(['PREPARED', 'TRANSFERRING', 'RECONCILE']);

// Una parte (alias `p`) PUDO llegar al proveedor salvo prueba en contra. La prueba: nunca se despachó, o cada despacho tiene su ticket
// cerrado como fallo SIN efecto informado por el navegador (FAILED: rechazo, subida fallida, permanente, revocado, abortado). Un ticket vivo
// o sin informe, un envío incierto o enviado, un recibo, una verificación o un despacho sin ticket (gateway) cuentan como posible envío:
// esa operación no se cancela ni se descarta, la resuelve la reconciliación (nunca un reenvío a ciegas). Una sola lectura agregada de tickets.
const PART_MAY_HAVE_SENT_SQL = `(p.dispatch_state NOT IN ('PENDING', 'DISPATCHED')
  OR (SELECT count(*) FILTER (WHERE c.status <> 'FAILED') > 0
    OR p.attempts > count(*) FILTER (WHERE c.status = 'FAILED')
    FROM catalog_transfer_capabilities c
    WHERE c.user_id = p.user_id AND c.operation_id = p.operation_id AND c.part_key = p.part_key))`;
const SENT_PARTS_SQL = `SELECT p.part_key, p.dispatch_state FROM catalog_operation_parts p
  WHERE p.user_id = $1 AND p.operation_id = $2 AND ${PART_MAY_HAVE_SENT_SQL}`;

// random_id de Telegram: entero firmado de 64 bits, uniforme, como string decimal. Se persiste antes del efecto.
function randomInt64String(bytes = crypto.randomBytes) {
  const b = bytes(8);
  return b.readBigInt64BE(0).toString();
}
// Id de la versión de archivo que instala una operación: el uuid entero de la operación (122 bits aleatorios) más el slot. Antes eran 8 hex
// (32 bits), que podían chocar con otra operación de la misma biblioteca y su generación (clave primaria de catalog_file_versions).
const fileIdPrefix = (operationId) => `f-${operationId.slice(4)}-`;
const fileIdOf = (operationId, slotKey) => `${fileIdPrefix(operationId)}${slotKey.replace(':', '_')}`;
// Alta prepend: rango menor que el mínimo de los beats ACTIVE, sin renumerar. También la usa la copia guardada (saved-copies).
async function prependRank(client, uid, gen) {
  const rank = (
    await client.query(
      `SELECT coalesce(min(manual_rank), 1000)::text AS r FROM catalog_beats
        WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE'`,
      [uid, gen],
    )
  ).rows[0].r;
  return (BigInt(rank) - 1000n).toString();
}
// Ruta heredada de la versión de archivo de un slot: MASTER → $.master, FILES:3 → $.files[3].
const legacyPathOf = (slotKey) => `$.${slotKey.toLowerCase().replace('files:', 'files[')}${slotKey.startsWith('FILES:') ? ']' : ''}`;
// Plazas de la cuota. Una copia guardada ACTIVE no ocupa plaza; tiene su propio límite (saved-copies).
const USAGE_SQL = `SELECT l.active_count::int AS a, l.trash_count::int AS t, l.purging_count::int AS p, l.pending_count::int AS n,
  (SELECT count(*)::int FROM catalog_beat_copies c
    WHERE c.user_id = l.user_id AND c.generation_id = l.active_generation_id AND c.state = 'ACTIVE') AS copies
  FROM catalog_libraries l
  WHERE l.user_id = $1`;
const int64 = (s) => typeof s === 'string' && /^-?[0-9]{1,19}$/.test(s) && BigInt(s) >= -(2n ** 63n) && BigInt(s) <= 2n ** 63n - 1n;
// Cuota: active + trash + purging + pending contra Access (max_beats; null = sin límite). Nunca lee library_beats ni INDEX.
// `intent.guest` (T5) admite un beat por encima del límite.
const quotaExtra = (intent) => (intent && intent.guest === true ? 1 : 0);

const OP_SQL = `SELECT o.operation_id, o.kind, o.status, o.beat_id, o.expected_version::text AS expected_version, o.generation_id,
  o.authority_era::text AS authority_era, o.authority_epoch::text AS authority_epoch, o.idempotency_key,
  o.request_hash, o.intent_json, o.result_json, o.chat_id, o.sender_id, o.reservation_id,
  o.declared_bytes::text AS declared_bytes, o.last_error, o.created_at, o.updated_at, o.completed_at,
  EXISTS (SELECT FROM catalog_cowork_operations c
    WHERE c.user_id = o.user_id AND c.operation_id = o.operation_id) AS delegated
  FROM catalog_transfer_operations o
  WHERE o.user_id = $1 AND o.operation_id = $2`;
const PARTS_SQL = `SELECT p.part_key, p.slot_key, p.role, p.part_index, p.filename, p.mime,
  p.declared_size::text AS declared_size, p.plain_size::text AS plain_size, p.declared_sha256, p.random_id,
  p.sender_id, p.chat_id, p.dispatch_state, p.dispatched_at, p.receipt_json, p.receipt_hash,
  p.provider_message_id::text AS provider_message_id, p.provider_document_id,
  p.verified_size::text AS verified_size, p.verified_sha256, p.verified_at, p.attempts
  FROM catalog_operation_parts p
  WHERE p.user_id = $1 AND p.operation_id = $2 ORDER BY p.slot_key, p.part_index`;
const RES_SQL = `SELECT reservation_id, state, expires_at, max_until, renewals, created_at FROM catalog_reservations
  WHERE user_id = $1 AND operation_id = $2`;
async function opDto(client, uid, operationId, extra = {}) {
  const o = (await client.query(OP_SQL, [uid, operationId])).rows[0];
  if (!o) throw notFound('operation');
  const parts = (await client.query(PARTS_SQL, [uid, operationId])).rows;
  const res = (await client.query(RES_SQL, [uid, operationId])).rows[0] || null;
  return {
    operationId: o.operation_id,
    kind: o.kind,
    status: o.status,
    beatId: o.beat_id,
    expectedVersion: o.expected_version,
    generationId: o.generation_id,
    authorityEra: o.authority_era,
    epoch: o.authority_epoch,
    intent: JSON.parse(o.intent_json),
    result: o.result_json ? JSON.parse(o.result_json) : null,
    lastError: o.last_error,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    completedAt: o.completed_at,
    // Identidad de envío expuesta solo en lo necesario para la transferencia por gateway: nunca chat ni token.
    parts: parts.map((p) => ({
      partKey: p.part_key,
      slotKey: p.slot_key,
      role: p.role,
      partIndex: p.part_index,
      filename: p.filename,
      mime: p.mime,
      declaredSize: p.declared_size,
      declaredSha256: p.declared_sha256,
      dispatchState: p.dispatch_state,
      dispatchedAt: p.dispatched_at,
      verified: p.dispatch_state === 'VERIFIED',
      verifiedSize: p.verified_size,
      verifiedSha256: p.verified_sha256,
      attempts: p.attempts,
    })),
    reservation: res
      ? {
          reservationId: res.reservation_id,
          state: res.state,
          expiresAt: res.expires_at,
          maxUntil: res.max_until,
          renewals: res.renewals,
        }
      : null,
    progress: {
      total: parts.length,
      verified: parts.filter((p) => p.dispatch_state === 'VERIFIED').length,
      receipts: parts.filter((p) => p.dispatch_state === 'RECEIPT').length,
    },
    ...extra,
  };
}
// Partes que pudieron llegar al proveedor; vacío = ninguna.
const sentParts = async (client, uid, operationId) => (await client.query(SENT_PARTS_SQL, [uid, operationId])).rows;

module.exports = {
  RESERVATION_TTL_MS,
  RESERVATION_MAX_MS,
  SHA_RE,
  SENDER_RE,
  DOCUMENT_ID_RE,
  UNBOUND,
  CANCEL_AFTER_DISPATCH,
  isCancelling,
  DISCARDABLE_STATUSES,
  PART_MAY_HAVE_SENT_SQL,
  randomInt64String,
  fileIdPrefix,
  fileIdOf,
  prependRank,
  legacyPathOf,
  USAGE_SQL,
  int64,
  quotaExtra,
  OP_SQL,
  PARTS_SQL,
  opDto,
  sentParts,
};
