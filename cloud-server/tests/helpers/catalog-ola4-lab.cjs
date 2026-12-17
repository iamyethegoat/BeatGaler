'use strict';
// Ola 4 · laboratorio común de las pruebas con PostgreSQL de la ola (S1/S4 y S2/S5): DB efímera por prueba (catalog-test-db, descriptor
// fail-closed), biblioteca nativa, beats escritos por SQL con la proyección JS y filas de compartir. Sin Telegram.
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('./catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const codec = require('../../catalog/beat-projection.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const KEYS = [{ kid: 'k1', secret: crypto.randomBytes(32) }];
const H = crypto.createHash('sha256').update('x').digest('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const uuid = () => crypto.randomUUID();

async function withDb(fn, { migrations, activate = true } = {}) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 6 });
  try {
    await mig.applyMigrations(pool, migrations);
    if (activate) await activateLab(pool);
    return await fn(pool, h);
  } finally { await pool.end(); await h.cleanup(); }
}
async function activateLab(pool) {
  await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
  await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
    VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
}
let seq = 0;
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  return { userId: id, generationId: ctx.generation_id, era: ctx.authority_era, epoch: ctx.authority_epoch };
}
async function seedBeats(pool, lib, n, { prefix = 'b', state = 'ACTIVE' } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const beat = { id: `${prefix}${String(i).padStart(3, '0')}`, name: `${prefix.toUpperCase()} beat ${String(i).padStart(3, '0')}`, bpm: String(90 + i), key: 'Am', rating: 0, tags: [`t${i % 2}`] };
    const p = codec.projectBeat(beat); const json = JSON.stringify(beat);
    await pool.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, name, bpm_text, key_text, rating, color, color2, bpm_sort_class, bpm_sort, sort_order, manual_rank,
        has_artwork, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
    [lib.userId, lib.generationId, beat.id, state, p.name, p.bpmText, p.keyText, p.rating, p.color, p.color2, p.bpmSortClass, p.bpmSort, p.sortOrder, String((seq * 1000 + i) * 1000),
      p.hasArtwork, json, sha(json), Buffer.byteLength(json, 'utf8'), p.nameDisplay, p.nameSearch, p.keyDisplay, p.keySearch, p.bpmDisplay, p.ratingDisplay]);
    for (const t of p.tags) await pool.query('INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [lib.userId, lib.generationId, beat.id, t.position, t.label, t.normKey, t.searchKey]);
    out.push(beat.id);
  }
  await pool.query(`UPDATE catalog_libraries SET active_count = (SELECT count(*) FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE'),
    trash_count = (SELECT count(*) FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND state = 'TRASH') WHERE user_id = $1`, [lib.userId, lib.generationId]);
  return out;
}
let k = 0;
const hdr = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch, idempotencyKey: `k-${++k}` });
const rejects = (p, code, status) => assert.rejects(p, (e) => { assert.equal(e.code, code, e.message); if (status) assert.equal(e.status, status); return true; });
const sharingOf = async (pool, lib, beatId) => (await pool.query('SELECT privacy, folder_id, published_at, version::text AS version FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = $2', [lib.userId, beatId])).rows[0] || null;
const revisionOf = async (pool, lib) => (await pool.query('SELECT revision::text AS r FROM catalog_libraries WHERE user_id = $1', [lib.userId])).rows[0].r;
const lastEvent = async (pool, lib) => (await pool.query('SELECT kind, revision::text AS revision, payload_json FROM catalog_events WHERE user_id = $1 ORDER BY event_seq DESC LIMIT 1', [lib.userId])).rows[0];
const ids = (page) => page.items.map((i) => i.id);
const rawSharing = (pool, lib, beatId, privacy, folderId = null) => pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id) VALUES ($1, $2, $3, $4)
  ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET privacy = EXCLUDED.privacy, folder_id = EXCLUDED.folder_id, version = catalog_beat_sharing.version + 1`, [lib.userId, beatId, privacy, folderId]);

module.exports = { db, mig, Pool, ENV_ON, KEYS, H, sha, uuid, withDb, activateLab, auth, nativeLibrary, seedBeats, hdr, rejects, sharingOf, revisionOf, lastEvent, ids, rawSharing };
