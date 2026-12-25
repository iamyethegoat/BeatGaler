'use strict';
// allow-bots de la CLI de operador contra PostgreSQL efímero.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Pool } = require('pg');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const { createCatalogCli } = require('../../operator/catalog-cli.js');

const H = 'c'.repeat(64);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-catalog-cli-int-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let fileN = 0;
const write = (value) => { const p = path.join(TMP, `m-${++fileN}.json`); fs.writeFileSync(p, JSON.stringify(value)); return p; };

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 6 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
    return await fn(pool, h);
  } finally { await pool.end(); await h.cleanup(); }
}
const rejects = (p, code, stop = null) => assert.rejects(p, (e) => { assert.equal(e.code, code, `código esperado ${code}, recibido ${e.code}: ${e.message}`); if (stop) assert.equal(e.stop, stop); return true; });
const snapshot = async (pool) => (await pool.query("SELECT md5(string_agg(x::text, '|')) AS h FROM catalog_native_activation x")).rows[0].h;

test('allow-bots: dry-run sin efectos; bot desconocido o en cuarentena → STOP sin escribir; apply amplía la lista al final, conserva manifest_sha256, deja audit_events y el bot ya es elegible para los arriendos de los cajones; repetir = no-op', () => withDb(async (pool) => {
  const { createDrawers } = require('../../catalog/drawers.js');
  // Ola 2: los tres bots son miembros ACTIVE del cajón abierto de la familia A; solo la lista de la activación los separa.
  await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
  await pool.query("INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id, state, opened_at) VALUES ('dr-a1', 'A', '-1009000000001', 'Master01', 'OPEN', now())");
  await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot21'), ('Bot22')");
  await pool.query("UPDATE transport_bots SET family_id = 'A' WHERE id IN ('Bot20', 'Bot21', 'Bot22')");
  await pool.query("INSERT INTO transport_drawer_members(drawer_id, bot_id, state, rights, verified_at) SELECT 'dr-a1', id, 'ACTIVE', 'POST_ONLY', now() FROM transport_bots WHERE id IN ('Bot20', 'Bot21', 'Bot22')");
  await pool.query("UPDATE transport_bots SET quarantined = true WHERE id = 'Bot22'");
  const c = createCatalogCli({ pool });
  const eligible = () => createDrawers({ pool }).prewarmCandidates(8);
  assert.deepEqual(await eligible(), ['Bot20'], 'antes: solo la lista de la activación');
  const manifest = { environment_id: 'lab', add_bot_ids: ['Bot21'], approval_ref: 'owner-allow-bots-lab' };
  const before = await snapshot(pool);
  const audits = async () => (await pool.query("SELECT subject_id, details FROM audit_events WHERE event_type = 'catalog_native.allow_bots'")).rows;
  const dry = (await c.run(['allow-bots', '--manifest', write(manifest)])).result;
  assert.equal(dry.outcome, 'WOULD_ALLOW'); assert.deepEqual(dry.plan.result, ['Bot20', 'Bot21']);
  assert.equal(await snapshot(pool), before, 'dry-run sin efectos'); assert.equal((await audits()).length, 0);
  await rejects(c.run(['allow-bots', '--manifest', write({ ...manifest, add_bot_ids: ['Bot21', 'Bot99'] }), '--apply']), 'TRANSPORT_BOT_UNKNOWN', 'STOP-ENV');
  await rejects(c.run(['allow-bots', '--manifest', write({ ...manifest, add_bot_ids: ['Bot22'] }), '--apply']), 'TRANSPORT_BOT_NOT_READY', 'STOP-ENV');
  await rejects(c.run(['allow-bots', '--manifest', write({ ...manifest, environment_id: 'otro' }), '--apply']), 'ENVIRONMENT_MISMATCH', 'STOP-ENV');
  assert.equal(await snapshot(pool), before, 'ningún STOP escribe'); assert.equal((await audits()).length, 0);
  const applied = (await c.run(['allow-bots', '--manifest', write(manifest), '--apply'])).result;
  assert.equal(applied.outcome, 'ALLOWED'); assert.deepEqual(applied.transport_bot_ids, ['Bot20', 'Bot21']);
  const row = (await pool.query('SELECT transport_bot_ids, manifest_sha256 FROM catalog_native_activation')).rows[0];
  assert.equal(row.transport_bot_ids, '["Bot20","Bot21"]'); assert.equal(row.manifest_sha256, H, 'manifest_sha256 de activate intacto');
  const audit = await audits();
  assert.equal(audit.length, 1); assert.equal(audit[0].subject_id, 'lab');
  assert.deepEqual(audit[0].details.added, ['Bot21']); assert.deepEqual(audit[0].details.previous, ['Bot20']); assert.equal(audit[0].details.approval_ref, 'owner-allow-bots-lab');
  assert.deepEqual(await eligible(), ['Bot20', 'Bot21'], 'después: el bot nuevo es elegible; el de cuarentena sigue fuera');
  assert.equal((await c.run(['allow-bots', '--manifest', write(manifest), '--apply'])).result.outcome, 'ALREADY_ALLOWED');
  assert.equal((await audits()).length, 1);
}));
