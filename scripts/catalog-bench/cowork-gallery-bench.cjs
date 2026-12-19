#!/usr/bin/env node
'use strict';
// Ola 6 · galería mixta: rendimiento de GET /beats con lo compartido frente a hoy (Cowork apagado), sobre una DB efímera del arnés
// (CATALOG_TEST_ADMIN_URL + CATALOG_TEST_INSTANCE_ID, cloud-server/tests/helpers/catalog-test-db.cjs; nunca el 5432 local).
// Siembra: yo 5.000 beats; dos amigos con 3.000 beats cada uno y una carpeta de 500 compartida conmigo (permisos reales de cowork.js);
// con 0094, mis estrellas personales en la mitad de lo compartido.
// Mide p50/p95 (ms) de la primera página y de una página profunda (ordinal ~4.000, por cursores) en sort rating y name, con y sin
// q/tag, y guarda EXPLAIN (ANALYZE, BUFFERS) de la consulta unida. Uso: node scripts/catalog-bench/cowork-gallery-bench.cjs [--runs 40]
const crypto = require('crypto');
const path = require('path');
const CLOUD = path.join(__dirname, '..', '..', 'cloud-server');
const db = require(path.join(CLOUD, 'tests', 'helpers', 'catalog-test-db.cjs'));
const mig = require(path.join(CLOUD, 'postgres-migrations.js'));
const lab = require(path.join(CLOUD, 'tests', 'helpers', 'catalog-copies-lab.cjs'));
const queries = require(path.join(CLOUD, 'catalog', 'queries.js'));
const codec = require(path.join(CLOUD, 'catalog', 'beat-projection.js'));
const { rebuildDerivedProjections } = require(path.join(CLOUD, 'catalog', 'facets.js'));
const { testKeyring } = require(path.join(CLOUD, 'tests', 'helpers', 'catalog-file-keys.cjs'));
const { buildDoors } = require(path.join(CLOUD, 'catalog', 'shared-media.js'));
const { assembleOla6 } = require(path.join(CLOUD, 'catalog-assembly.js'));
const { createInbox } = require(path.join(CLOUD, 'social', 'inbox.js'));
const { catalogLimits } = require(path.join(CLOUD, 'access-runtime.js'));
const { Pool } = require(path.join(CLOUD, 'node_modules', 'pg'));

const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 40;
const KEYS = [{ kid: 'k1', secret: crypto.randomBytes(32) }];
const ON = Object.freeze({ historyEnabled: true, coworkEnabled: true, socialEnabled: true, doorsEnabled: true });
const WORDS = ['night', 'alpha', 'drill', 'gold', 'rain', 'neon', 'ghost', 'luna', 'fire', 'zen', 'echo', 'storm'];
const TAGS = ['trap', 'drill', 'lofi', 'dark', 'boom bap', 'rnb', 'house', 'afro', 'sad', 'hard'];
let rnd = 777; const rand = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rand() * a.length)];

async function seed(pool, lib, n, prefix) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const tags = [];
    for (let start = 0; start < n; start += 500) {
      const values = []; const params = [];
      for (let i = start; i < Math.min(n, start + 500); i++) {
        const beat = { id: `${prefix}${i}`, name: `${pick(WORDS)} ${pick(WORDS)} ${i}`, bpm: String(70 + Math.floor(rand() * 100)), key: pick(['Am', 'Cm', 'F#m', '']),
          tags: [...new Set([pick(TAGS), pick(TAGS)])], rating: Math.floor(rand() * 6) };
        const p = codec.projectBeat(beat); const json = JSON.stringify(beat);
        const row = [lib.userId, lib.generationId, beat.id, p.name, p.bpmText, p.keyText, p.rating, p.bpmSortClass, p.bpmSort, String(i * 1000), json,
          crypto.createHash('sha256').update(json).digest('hex'), Buffer.byteLength(json), p.nameDisplay, p.nameSearch, p.keyDisplay, p.keySearch, p.bpmDisplay, p.ratingDisplay];
        values.push(`(${row.map((_, j) => `$${params.length + j + 1}`).join(',')},'ACTIVE',false)`); params.push(...row);
        for (const t of p.tags) tags.push([lib.userId, lib.generationId, beat.id, t.position, t.label, t.normKey, t.searchKey]);
      }
      await c.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, name, bpm_text, key_text, rating, bpm_sort_class, bpm_sort, manual_rank, legacy_json, legacy_sha256,
        legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display, state, has_artwork) VALUES ${values.join(',')}`, params);
    }
    for (let i = 0; i < tags.length; i += 1000) {
      const chunk = tags.slice(i, i + 1000);
      await c.query(`INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ${chunk.map((_, k) => `(${[1, 2, 3, 4, 5, 6, 7].map((x) => `$${k * 7 + x}`).join(',')})`).join(',')}`, chunk.flat());
    }
    await c.query("UPDATE catalog_libraries SET active_count = (SELECT count(*) FROM catalog_beats WHERE user_id = $1 AND state = 'ACTIVE') WHERE user_id = $1", [lib.userId]);
    await rebuildDerivedProjections(c, lib);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
async function time(fn) { const t = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t) / 1e6; }

async function main() {
  db.validateAdminTarget();
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 6 });
  // Traza de las sentencias (para el EXPLAIN): cada conexión nueva del pool pasa por aquí.
  const seen = []; let tracing = false;
  pool.on('connect', (client) => { const q0 = client.query.bind(client); client.query = (...args) => { if (tracing) seen.push(args.slice(0, 2)); return q0(...args); }; });
  try {
    await mig.applyMigrations(pool); await lab.prepareLab(pool);
    const m = lab.modules(pool);
    const me = await lab.nativeLibrary(pool); const a = await lab.nativeLibrary(pool); const b = await lab.nativeLibrary(pool);
    await seed(pool, me, 5000, 'm'); await seed(pool, a, 3000, 'a'); await seed(pool, b, 3000, 'b');
    const resolveAccess = async () => catalogLimits(null);
    const keyring = testKeyring();
    const doors = buildDoors({ catalogConfig: ON, enabled: true, pool, authority: m.a, fileKeys: m.fileKeys, keyring, resolveAccess });
    const on = queries.createCatalogQueries({ pool, authority: m.a, catalogConfig: ON, cursorKeys: KEYS, resolveAccess });
    const off = queries.createCatalogQueries({ pool, authority: m.a, cursorKeys: KEYS });
    const { cowork } = assembleOla6({ pool, authority: m.a, catalogConfig: ON, fileKeys: m.fileKeys, keyring, queries: on, doors, social: { inbox: createInbox({ pool }) }, resolveAccess });
    let k = 0;
    for (const owner of [a, b]) {
      const folderId = `fo-${crypto.randomUUID()}`;
      await pool.query('INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, $3)', [owner.userId, folderId, 'Shared']);
      await pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id) SELECT $1, beat_id, 'PRIVATE', $2 FROM catalog_beats
        WHERE user_id = $1 ORDER BY random() LIMIT 500`, [owner.userId, folderId]);
      await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES (least($1::text,$2::text),greatest($1::text,$2::text))', [owner.userId, me.userId]);
      const g = await cowork.grants.invite({ userId: owner.userId, era: owner.era, epoch: owner.epoch, idempotencyKey: `b${++k}`, friendId: me.userId, folderId });
      await cowork.grants.accept({ userId: me.userId, era: owner.era, epoch: owner.epoch, idempotencyKey: `b${++k}`, grantId: g.grantId, ifMatch: '"1"' });
    }
    // 0094: mis estrellas personales en la mitad de lo compartido (si el esquema las tiene), para medir sort=rating con ellas.
    if ((await pool.query("SELECT to_regclass('catalog_personal_ratings') IS NOT NULL AS t")).rows[0].t) {
      await pool.query(`INSERT INTO catalog_personal_ratings(viewer_id, owner_id, generation_id, beat_id, grant_id, rating)
        SELECT c.guest_id, c.user_id, c.generation_id, s.beat_id, c.grant_id, 1 + abs(hashtext(s.beat_id)) % 5 FROM catalog_cowork c
        JOIN catalog_beat_sharing s ON s.owner_user_id = c.user_id AND s.folder_id = c.folder_id
        WHERE c.guest_id = $1 AND c.state = 'ACTIVE' AND abs(hashtext(s.beat_id)) % 2 = 0`, [me.userId]);
    }
    await pool.query('ANALYZE');
    const first = await on.listBeats({ userId: me.userId, query: {} });
    console.log('seed', { mine: first.totalLibrary, shared: first.totalShared, matched: first.totalMatched });

    const results = [];
    const cases = [['rating', {}], ['name', {}], ['rating', { q: 'ni' }], ['name', { q: 'gold' }], ['rating', { includeTag: 'trap' }], ['rating', { shared: 'only' }]];
    for (const [sort, extra] of cases) {
      for (const [label, q] of [['today', off], ['mixed', on]]) {
        if (label === 'today' && extra.shared) continue;
        const query = { sort, limit: '100', ...extra };
        // Página profunda: el cursor que llega a ~4.000 (o a la última si hay menos).
        let page = await q.listBeats({ userId: me.userId, query }); let cursor = null;
        while (page.nextCursor && page.startOrdinal + 100 < 4000) { cursor = page.nextCursor; page = await q.listBeats({ userId: me.userId, query: { ...query, cursor } }); }
        const firstMs = []; const deepMs = [];
        for (let i = 0; i < RUNS; i++) {
          firstMs.push(await time(() => q.listBeats({ userId: me.userId, query })));
          if (cursor) deepMs.push(await time(() => q.listBeats({ userId: me.userId, query: { ...query, cursor } })));
        }
        results.push({ sort, filter: JSON.stringify(extra), mode: label, firstP50: +pct(firstMs, 50).toFixed(1), firstP95: +pct(firstMs, 95).toFixed(1),
          deepOrdinal: page.startOrdinal, deepP50: deepMs.length ? +pct(deepMs, 50).toFixed(1) : null, deepP95: deepMs.length ? +pct(deepMs, 95).toFixed(1) : null });
      }
    }
    console.table(results);

    // EXPLAIN de la consulta unida (primera página y profunda, sort rating) tal como la emite queries.js.
    tracing = true;
    const p1 = await on.listBeats({ userId: me.userId, query: { limit: '100' } });
    let deep = p1; for (let i = 0; i < 40 && deep.nextCursor; i++) deep = await on.listBeats({ userId: me.userId, query: { limit: '100', cursor: deep.nextCursor } });
    tracing = false;
    const unions = seen.filter(([sql]) => /pick AS/.test(sql));
    for (const [name, [sql, params]] of [['first', unions[0]], ['deep', unions.at(-1)]]) {
      const plan = (await pool.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${sql}`, params)).rows.map((r) => r['QUERY PLAN']);
      console.log(`\n--- EXPLAIN ${name} page (sort rating, limit 100) ---\n${plan.join('\n')}`);
    }
  } finally { await pool.end(); await h.cleanup(); }
}
main().catch((e) => { console.error(e); process.exit(1); });
