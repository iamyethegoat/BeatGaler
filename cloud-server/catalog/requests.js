'use strict';
// Órdenes que se pueden repetir sin efecto doble: cada una guarda su resultado con la clave que puso el cliente.
//  - Misma clave y mismo contenido → el resultado guardado con `replay: true`; misma clave y otro contenido → 409 IDEMPOTENCY_MISMATCH.
//  - El hash nombra la orden (`op`), así una clave nunca cruza órdenes.
//  - Corre dentro de la transacción del llamador (su `mutate` o la suya propia): la repetición, el cambio y su resultado van en el mismo COMMIT.
//  - Cada dominio tiene su tabla y sus columnas de clave (`request`: { table, key, hash }): la de catalog_requests (0070) es de las órdenes
//    que no tienen tabla propia (perfiles, carpetas, denuncias); es por cuenta, no por biblioteca: quien denuncia puede no tener biblioteca.
// Sin red.

const { canonicalJson, sha256Hex } = require('./authority');
const { CLIENT_KEY_RE } = require('./contract');
const { CatalogQueryError, inputInvalid } = require('./cursor');

function requireIdempotencyKey(key) {
  if (typeof key !== 'string' || !CLIENT_KEY_RE.test(key)) throw inputInvalid('IDEMPOTENCY_KEY');
}

// Validación previa a abrir la transacción → hash de la petición.
function requestHash(op, idempotencyKey, request) {
  requireIdempotencyKey(idempotencyKey);
  return sha256Hex(canonicalJson({ op, ...request }));
}

// → { ...resultado, replay: true } de una petición ya hecha, o null. `table` y los nombres de `key` son constantes del código, nunca de fuera.
async function priorResult(client, { table, key, hash, mismatch = 'idempotency key was used with a different request' }) {
  const where = Object.keys(key).map((column, i) => `${column} = $${i + 1}`).join(' AND ');
  const prior = (await client.query(`SELECT request_hash, result_json FROM ${table} WHERE ${where}`, Object.values(key))).rows[0];
  if (!prior) return null;
  if (prior.request_hash !== hash) throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, mismatch, {});
  return { ...JSON.parse(prior.result_json), replay: true };
}

// → { ...resultado, replay }. `apply` corre solo la primera vez y devuelve un objeto JSON (≤ 16 KiB, CHECK de cada tabla).
// `keepFirst`: si otra transacción guardó la misma clave a la vez, se queda la suya en lugar de fallar.
async function once(client, request, apply) {
  const prior = await priorResult(client, request);
  if (prior) return prior;
  const result = await apply();
  const { table, key, hash, keepFirst = false } = request;
  const columns = [...Object.keys(key), 'request_hash', 'result_json'];
  await client.query(
    `INSERT INTO ${table}(${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})${keepFirst ? ' ON CONFLICT DO NOTHING' : ''}`,
    [...Object.values(key), hash, canonicalJson(result)],
  );
  return { ...result, replay: false };
}

const accountRequest = (userId, idempotencyKey, hash) =>
  ({ table: 'catalog_requests', key: { user_id: userId, idempotency_key: idempotencyKey }, hash });

// Orden del dueño sobre su biblioteca: validada antes de abrir la transacción; dentro de su `mutate`, la repetición y el cambio.
function mutateOnce(libraryTx, op, { userId, era, epoch, idempotencyKey }, request, apply) {
  const hash = requestHash(op, idempotencyKey, request);
  return libraryTx.mutate(userId, { era, epoch }, (tx) => once(tx.client, accountRequest(tx.uid, idempotencyKey, hash), () => apply(tx)));
}

module.exports = { requireIdempotencyKey, requestHash, priorResult, once, accountRequest, mutateOnce };
