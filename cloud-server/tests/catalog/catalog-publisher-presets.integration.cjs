'use strict';
// P-4b — Presets del Publisher sobre PostgreSQL real aislado: documento por biblioteca, versión como condición para guardar, aislamiento
// entre usuarios, era y época exigidas, límites, y que se van con la biblioteca sin tocar su revisión.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const { createPublisherPresets, PRESET_LIMITS } = require('../../catalog/publisher-presets.js');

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
const preset = (title) => ({ title, description: 'Produced by {{username}}', tags: 'trap, dark' });
const fails = async (promise) => { try { await promise; return null; } catch (error) { return [error.status, error.code, error.detail && (error.detail.reason || error.detail.current_version) || null]; } };

test('presets del Publisher: vacío al empezar, guardar con versión, conflicto sin pisar, aislamiento y borrado con la biblioteca', () => withDb(async (pool) => {
  const presets = createPublisherPresets({ pool, authority: authorityOf(pool) });
  const a = await nativeLibrary(pool); const b = await nativeLibrary(pool);
  const revision = async (lib) => (await pool.query('SELECT revision::text AS r FROM catalog_libraries WHERE user_id = $1', [lib.userId])).rows[0].r;
  const revisionBefore = await revision(a);

  assert.deepEqual(await presets.get({ userId: a.userId }), { presets: {}, version: '0' });

  const first = await presets.put({ ...a, presets: { Trap: { ...preset('{{title}} type beat'), preset: 'Trap', extra: 1 } }, expectedVersion: '0' });
  assert.deepEqual(first, { presets: { Trap: preset('{{title}} type beat') }, version: '1' }, 'solo título, descripción y etiquetas');
  assert.deepEqual(await presets.get({ userId: a.userId }), first);

  // Otro dispositivo, que aún tiene la versión 0, no pisa lo guardado.
  assert.deepEqual(await fails(presets.put({ ...a, presets: { Otro: preset('x') }, expectedVersion: '0' })), [409, 'VERSION_CONFLICT', '1']);
  assert.deepEqual(await presets.get({ userId: a.userId }), first);

  const second = await presets.put({ ...a, presets: { Trap: preset('{{title}}'), Drill: preset('drill') }, expectedVersion: '1' });
  assert.equal(second.version, '2');
  assert.deepEqual(Object.keys((await presets.get({ userId: a.userId })).presets).sort(), ['Drill', 'Trap']);
  const empty = await presets.put({ ...a, presets: {}, expectedVersion: '2' });
  assert.deepEqual(empty, { presets: {}, version: '3' });

  // Cada usuario ve solo lo suyo.
  assert.deepEqual(await presets.get({ userId: b.userId }), { presets: {}, version: '0' });
  await presets.put({ ...b, presets: { B: preset('b') }, expectedVersion: '0' });
  assert.deepEqual((await presets.get({ userId: a.userId })).presets, {});

  // Era y época del catálogo: una época antigua no guarda.
  const stale = await fails(presets.put({ ...a, epoch: String(Number(a.epoch) + 1), presets: {}, expectedVersion: '3' }));
  assert.equal(stale[0], 409);
  assert.deepEqual(await fails(presets.put({ ...a, presets: [], expectedVersion: '3' })), [400, 'INPUT_INVALID', 'PRESETS_SHAPE']);
  assert.deepEqual(await fails(presets.put({ ...a, presets: {}, expectedVersion: 'x' })), [400, 'INPUT_INVALID', 'EXPECTED_VERSION']);
  const tooMany = Object.fromEntries(Array.from({ length: PRESET_LIMITS.presets + 1 }, (_, i) => [`p${i}`, preset('t')]));
  assert.deepEqual(await fails(presets.put({ ...a, presets: tooMany, expectedVersion: '3' })), [400, 'INPUT_INVALID', 'TOO_MANY_PRESETS']);
  // El documento más grande que admiten las reglas cabe en la columna.
  const largest = Object.fromEntries(Array.from({ length: PRESET_LIMITS.presets }, (_, i) => [`${i}`.padEnd(PRESET_LIMITS.name, 'ñ'), { title: 'ñ'.repeat(PRESET_LIMITS.title), description: 'ñ'.repeat(PRESET_LIMITS.description), tags: 'ñ'.repeat(PRESET_LIMITS.tags) }]));
  assert.equal((await presets.put({ ...a, presets: largest, expectedVersion: '3' })).version, '4');

  assert.equal(await revision(a), revisionBefore, 'los presets no son catálogo: la revisión de la biblioteca no cambia');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_publisher_presets')).rows[0].n, 2);
}));
