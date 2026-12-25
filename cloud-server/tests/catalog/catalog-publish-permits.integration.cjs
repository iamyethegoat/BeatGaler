'use strict';
// P-6/P-7 — Permisos de publicación sobre PostgreSQL real aislado: límites del plan por ventana (lote entero o nada, con la hora en que vuelve a
// haber sitio), registro de lo publicado para avisar de duplicados, aislamiento entre usuarios y era y época exigidas.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const { buildPublishPermits } = require('../../catalog/publish-permits.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();
let seq = 0;

async function withDb(fn) {
  const h = await db.createCatalogTestDb(); const pool = new Pool({ ...h.config, max: 6 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [require('crypto').createHash('sha256').update('x').digest('hex')]);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
const authorityOf = (pool) => authority.createCatalogAuthority({ pool });
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await authorityOf(pool).provisionLibrary({ userId: id })).context;
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch };
}
const fails = async (promise) => { try { await promise; return null; } catch (error) { return [error.status, error.code, error.detail && (error.detail.reason || error.detail.window) || null]; } };

test('permisos de publicación: cuentan por día y por mes, el lote va entero o no va, y dicen qué se publicó', () => withDb(async (pool) => {
  const limits = { youtubePerDay: 3, youtubePerMonth: 5 };
  const permits = buildPublishPermits({ pool, authority: authorityOf(pool), resolveAccess: async () => limits });
  const a = await nativeLibrary(pool); const b = await nativeLibrary(pool);

  assert.deepEqual(await permits.status({ userId: a.userId }), { published: {}, used: { day: 0, month: 0 }, limits: { day: 3, month: 5 } });

  const first = await permits.grant({ ...a, beatIds: ['b1', 'b2'] });
  assert.deepEqual([first.used, Object.keys(first.published).sort()], [{ day: 2, month: 2 }, ['b1', 'b2']]);
  assert.ok(Date.now() - Date.parse(first.published.b1) < 60_000, 'la fecha es la del permiso');

  // Dos más no caben hoy: no se concede ninguno, y la respuesta dice cuándo vuelve a haber sitio.
  const error = await permits.grant({ ...a, beatIds: ['b3', 'b4'] }).catch((e) => e);
  assert.deepEqual([error.status, error.code, error.detail.window, error.detail.limit, error.detail.used, error.detail.requested], [409, 'PUBLISH_LIMIT', 'day', 3, 2, 2]);
  assert.ok(Date.parse(error.detail.retry_at) > Date.now() + 23 * 3600_000, 'un día después del permiso más antiguo');
  assert.deepEqual((await permits.status({ userId: a.userId })).used, { day: 2, month: 2 });

  // Publicar otra vez el mismo beat es otro permiso; la fecha que se recuerda es la última.
  await permits.grant({ ...a, beatIds: ['b1'] });
  assert.deepEqual((await permits.status({ userId: a.userId })).used, { day: 3, month: 3 });

  // Con el día libre, manda el mes: tres permisos de hace dos días más tres nuevos pasan de cinco.
  await pool.query("UPDATE catalog_publish_permits SET granted_at = now() - interval '2 days' WHERE user_id = $1", [a.userId]);
  assert.deepEqual((await permits.status({ userId: a.userId })).used, { day: 0, month: 3 });
  assert.deepEqual(await fails(permits.grant({ ...a, beatIds: ['c1', 'c2', 'c3'] })), [409, 'PUBLISH_LIMIT', 'month']);
  await permits.grant({ ...a, beatIds: ['c1', 'c2'] });
  // Lo que pasó hace más de 30 días ya no cuenta, pero sigue constando como publicado.
  await pool.query("UPDATE catalog_publish_permits SET granted_at = now() - interval '31 days' WHERE user_id = $1 AND beat_id = 'b2'", [a.userId]);
  const later = await permits.status({ userId: a.userId });
  assert.deepEqual([later.used, 'b2' in later.published], [{ day: 2, month: 4 }, true]);

  // Cada usuario tiene su cuenta; la era y la época son obligatorias; la forma se valida.
  assert.deepEqual((await permits.status({ userId: b.userId })).used, { day: 0, month: 0 });
  assert.deepEqual(await fails(permits.grant({ userId: b.userId, beatIds: ['x'] })), [400, 'CATALOG_ERA_REQUIRED', null]);
  for (const beatIds of [[], ['x', 'x'], [''], [7], 'x', Array.from({ length: 101 }, (_, i) => `x${i}`)]) {
    assert.equal((await fails(permits.grant({ ...b, beatIds })))[1], 'INPUT_INVALID', JSON.stringify(beatIds).slice(0, 40));
  }

}));
