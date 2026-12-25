'use strict';
// Reglas de la purga: por qué un beat o un objeto no se puede borrar todavía, y qué significa cada error del proveedor.

// Motivos de item (CHECK de 0033): el beat sigue en la papelera.
const BLOCK_REASONS = Object.freeze([
  'OPAQUE_REFERENCE',
  'SHARED_OBJECT',
  'RETENTION_WINDOW',
  'RESTORE_HOLD',
  'CLEANUP_DISABLED',
  'PENDING_OPERATION',
  'JOURNAL_UNAVAILABLE',
  'PROVIDER_UNCERTAIN',
  'BEAT_STATE',
]);
// Motivos de objeto de limpieza: KEPT = terminal, otro lo usa; DEFERRED = pendiente sin efecto externo, reanudable; REJECTED/tope = operador.
const KEPT_REASONS = Object.freeze(['SHARED_OBJECT', 'RETENTION_WINDOW']);
const DEFERRED_REASONS = Object.freeze([
  'RESTORE_HOLD',
  'CLEANUP_DISABLED',
  'JOURNAL_UNAVAILABLE',
  'TRANSPORT_UNAVAILABLE',
  'PENDING_OPERATION',
]);
const REJECTED_REASON = 'PROVIDER_REJECTED';
const PARKED_REASON = 'PROVIDER_UNCERTAIN';

// Evaluaciones puras (también las usa la prueba unitaria).
// Beat: lo que impide sacarlo del catálogo (sigue en la papelera, restaurable).
function evaluateBeatBlock({ opaque = false, pendingOperations = 0 } = {}) {
  if (opaque) return 'OPAQUE_REFERENCE';
  if (pendingOperations > 0) return 'PENDING_OPERATION';
  return null;
}

// Objeto de limpieza: referencias ajenas y retención (KEPT) antes que los flags de la biblioteca (DEFERRED).
// Versiones vivas o retenidas de OTROS usuarios que apuntan al mismo mensaje (copias guardadas). También para el futuro borrado de cuentas:
// MASTER no borrará esos mensajes. Ola 7: también los pedidos vivos de la tienda (pagados, en disputa o cobrándose con PayPal) que leen ese mensaje,
// sean de quien sean: el comprador conserva sus archivos aunque el vendedor purgue el beat. → número de referencias
async function crossUserLiveRefs(queryable, { userId, chatId, messageId } = {}) {
  return (
    await queryable.query(
      `SELECT (SELECT count(*)::int FROM store_order_parts p
        JOIN store_orders so ON so.order_id = p.order_id
        WHERE p.chat_id = $2 AND p.message_id = $3::bigint
          AND (so.status IN ('PAID', 'DISPUTED')
            OR (so.status = 'PENDING' AND so.source_version IS NOT NULL))) + (SELECT count(*)::int
        FROM catalog_media_objects o
        JOIN catalog_part_locations l ON l.user_id = o.user_id AND l.object_id = o.object_id
        JOIN catalog_file_versions fv ON fv.user_id = l.user_id AND fv.generation_id = l.generation_id AND fv.file_id = l.file_id
        WHERE o.provider = 'telegram' AND o.chat_id = $2 AND o.message_id = $3::bigint AND o.user_id <> $1
          AND (catalog_has_history_ref(l.user_id,l.generation_id,l.file_id) OR fv.status NOT IN ('DELETED', 'RETIRED')
            OR (fv.status = 'RETIRED' AND fv.retained_until > now()))) AS n`,
      [userId, String(chatId), String(messageId)],
    )
  ).rows[0].n;
}
function evaluateObjectBlock({ otherLiveRefs = 0, retainedUntilFuture = false, restoreHold = false, cleanupEnabled = true } = {}) {
  if (otherLiveRefs > 0) return 'SHARED_OBJECT';
  if (retainedUntilFuture) return 'RETENTION_WINDOW';
  if (restoreHold) return 'RESTORE_HOLD';
  if (!cleanupEnabled) return 'CLEANUP_DISABLED';
  return null;
}

// Error del proveedor en deleteMessage: un RPC rechazado (permanente o credencial) no se aplicó → REJECTED; un rechazo transitorio (flood)
// tampoco se aplicó → NOT_APPLIED; todo lo demás (timeout, red, sin clasificar) pudo aplicarse → UNCERTAIN. Nada aquí prueba ausencia.
function classifyProviderError(error) {
  const c = error && error.classification;
  if (error && error.code === 'CREDENTIAL_REVOKED') return { outcome: 'REJECTED', transient: false, reason: 'REVOKED' };
  if (c && c.kind === 'PERMANENT') return { outcome: 'REJECTED', transient: false, reason: c.code || 'PERMANENT' };
  if (c && c.kind === 'REJECTED' && c.effectPossible === false)
    return { outcome: 'NOT_APPLIED', transient: true, reason: c.code || 'REJECTED', retryAfterMs: Number(c.retryAfterMs) || 15_000 };
  return { outcome: 'UNCERTAIN', transient: true, reason: (c && c.code) || (error && error.code) || 'PROVIDER' };
}

module.exports = {
  BLOCK_REASONS,
  KEPT_REASONS,
  DEFERRED_REASONS,
  REJECTED_REASON,
  PARKED_REASON,
  evaluateBeatBlock,
  crossUserLiveRefs,
  evaluateObjectBlock,
  classifyProviderError,
};
