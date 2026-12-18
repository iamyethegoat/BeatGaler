'use strict';
// Ola 4 · peticiones idempotentes de las órdenes que no tienen tabla propia (perfiles, carpetas, denuncias), en catalog_requests (0070).
//  - Misma clave y mismo contenido → el resultado guardado con `replay: true`; mismo clave y otro contenido → 409 IDEMPOTENCY_MISMATCH.
//  - El hash nombra la orden (`op`), así una clave nunca cruza órdenes. Por cuenta, no por biblioteca: quien denuncia puede no tener biblioteca.
//  - Corre dentro de la transacción del llamador (su `mutate` o la suya propia): la repetición, el cambio y su resultado van en el mismo COMMIT.
// Sin red.

const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid } = require('./cursor');

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function requireIdempotencyKey(key) {
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_RE.test(key)) throw inputInvalid('IDEMPOTENCY_KEY');
}

// Validación previa a abrir la transacción → hash de la petición.
function requestHash(op, idempotencyKey, request) {
  requireIdempotencyKey(idempotencyKey);
  return sha256Hex(canonicalJson({ op, ...request }));
}

// → { ...resultado, replay }. `apply` devuelve un objeto JSON (≤ 16 KiB, CHECK de 0070).
async function onceInTx(client, { userId, idempotencyKey, hash }, apply) {
  const prior = (await client.query('SELECT request_hash, result_json FROM catalog_requests WHERE user_id = $1 AND idempotency_key = $2', [userId, idempotencyKey])).rows[0];
  if (prior) {
    if (prior.request_hash !== hash) throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {});
    return { ...JSON.parse(prior.result_json), replay: true };
  }
  const result = await apply();
  await client.query('INSERT INTO catalog_requests(user_id, idempotency_key, request_hash, result_json) VALUES ($1, $2, $3, $4)', [userId, idempotencyKey, hash, canonicalJson(result)]);
  return { ...result, replay: false };
}

// Orden del dueño sobre su biblioteca: validada antes de abrir la transacción; dentro de su `mutate`, la repetición y el cambio.
function mutateOnce(libraryTx, op, { userId, era, epoch, idempotencyKey }, request, apply) {
  const hash = requestHash(op, idempotencyKey, request);
  return libraryTx.mutate(userId, { era, epoch }, (tx) => onceInTx(tx.client, { userId: tx.uid, idempotencyKey, hash }, () => apply(tx)));
}

module.exports = { requireIdempotencyKey, requestHash, onceInTx, mutateOnce };
