'use strict';
// once(): una orden repetida con la misma clave devuelve lo guardado sin volver a aplicarse, y cada dominio sigue en su tabla y con su clave.
const test = require('node:test');
const assert = require('node:assert/strict');
const { once, priorResult, accountRequest, requestHash } = require('../../catalog/requests');

function fakeClient() {
  const rows = new Map();
  const statements = [];
  return {
    rows,
    statements,
    async query(sql, params) {
      statements.push(sql);
      const insert = sql.startsWith('INSERT');
      const table = sql.match(/(?:FROM|INTO) (\w+)/)[1];
      const key = [table, ...(insert ? params.slice(0, -2) : params)].join('|');
      if (!insert) return { rows: rows.has(key) ? [rows.get(key)] : [] };
      const [hash, result] = params.slice(-2);
      rows.set(key, { request_hash: hash, result_json: result });
      return { rowCount: 1, rows: [] };
    },
  };
}
const hashA = requestHash('order', 'k1', { a: 1 });
const hashB = requestHash('order', 'k1', { a: 2 });

test('misma clave y mismo contenido: se aplica una vez y se repite el resultado; otro contenido: 409 sin aplicar', async () => {
  const client = fakeClient();
  let applied = 0;
  const run = (hash) => once(client, accountRequest('u1', 'k1', hash), async () => ({ n: ++applied }));
  assert.deepEqual(await run(hashA), { n: 1, replay: false });
  assert.deepEqual(await run(hashA), { n: 1, replay: true });
  await assert.rejects(run(hashB), (e) => e.code === 'IDEMPOTENCY_MISMATCH' && e.status === 409);
  assert.equal(applied, 1);
  assert.deepEqual(await priorResult(client, accountRequest('u1', 'k1', hashA)), { n: 1, replay: true });
  assert.equal(await priorResult(client, accountRequest('u2', 'k1', hashA)), null, 'la clave es de cada cuenta');
});

test('si la orden falla no se guarda nada: el reintento la aplica', async () => {
  const client = fakeClient();
  const request = accountRequest('u1', 'k1', hashA);
  await assert.rejects(once(client, request, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(client.rows.size, 0);
  assert.deepEqual(await once(client, request, async () => ({ ok: true })), { ok: true, replay: false });
});

test('cada tabla con sus columnas de clave, y solo la social tolera que otra transacción guarde a la vez', async () => {
  const client = fakeClient();
  const apply = async () => ({ ok: true });
  await once(client, { table: 'catalog_cowork_requests', key: { user_id: 'u', actor_id: 'a', idempotency_key: 'k' }, hash: hashA }, apply);
  await once(client, { table: 'social_requests', key: { user_id: 'u', idempotency_key: 'k' }, hash: hashA, keepFirst: true }, apply);
  assert.deepEqual(client.statements, [
    'SELECT request_hash, result_json FROM catalog_cowork_requests WHERE user_id = $1 AND actor_id = $2 AND idempotency_key = $3',
    'INSERT INTO catalog_cowork_requests(user_id, actor_id, idempotency_key, request_hash, result_json) VALUES ($1, $2, $3, $4, $5)',
    'SELECT request_hash, result_json FROM social_requests WHERE user_id = $1 AND idempotency_key = $2',
    'INSERT INTO social_requests(user_id, idempotency_key, request_hash, result_json) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
  ]);
  const cowork = { table: 'catalog_cowork_requests', key: { user_id: 'u', actor_id: 'a', idempotency_key: 'k' }, hash: hashB, mismatch: 'other text' };
  await assert.rejects(once(client, cowork, apply), /other text/);
});
