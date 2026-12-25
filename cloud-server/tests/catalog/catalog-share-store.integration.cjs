'use strict';
// Ola 3 · S2 — packs y enlaces del dueño contra PostgreSQL real aislado (solo CI: `node scripts/catalog-check.cjs integration`). Piezas reales:
// share-store sobre door-store.doorCommands, door-tokens con un anillo de prueba, los límites del plan Free de plan-definitions
// (access-runtime.catalogLimits) y la selección de commands. Beats sembrados en SQL (sin archivos: aquí no se lee ningún byte).
// Cubre las pruebas S2 de DISENO-OLA3 §6: límites atómicos, caducado/borrado/apagado al contar, idempotencia, If-Match, rutas estables y
// token fuera de result_json, un enlace por beat, pack desde una selección, PACK_TOO_SMALL, pack ajeno y el resumen (sharedBeatIds). Etiqueta
// FAKE: sin proveedor real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const queries = require('../../catalog/queries.js');
const commands = require('../../catalog/commands.js');
const codec = require('../../catalog/beat-projection.js');
const { rebuildDerivedProjections } = require('../../catalog/facets.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { doorCommands } = require('../../catalog/door-store.js');
const { createDoorTokens, TOKEN_RE } = require('../../catalog/door-tokens.js');
const { createShareStore } = require('../../catalog/share-store.js');
const { catalogLimits } = require('../../access-runtime.js');
const { PLAN_DEFINITIONS } = require('../../plan-definitions.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget(); // sin destino aprobado el archivo falla, no se salta
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const H = crypto.createHash('sha256').update('x').digest('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 8 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
// Un share-store como lo montará el ensamblado; otro proceso = otra instancia con el mismo anillo.
function sharesOf(pool, plan = 'free') {
  const libraryTx = createLibraryTx({ pool, authority: auth(pool), variant: 'shares' });
  return createShareStore({ libraryTx, doorCommands: doorCommands(libraryTx), tokens: createDoorTokens({ keyring: testKeyring() }),
    resolveAccess: async () => catalogLimits({ quotas: PLAN_DEFINITIONS[plan].quotas }), selections: commands.selectedBeatIdsInTx });
}
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  return { userId: id, generationId: ctx.generation_id, era: ctx.authority_era, epoch: ctx.authority_epoch };
}
// n beats ACTIVE b0000… en orden manual, como catalog-commands.integration.
async function seedBeats(pool, lib, n) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    for (let i = 0; i < n; i++) {
      const beat = { id: `b${String(i).padStart(4, '0')}`, name: `Beat ${i}`, bpm: '120', key: 'Cm', rating: i % 5, tags: ['all'] };
      const p = codec.projectBeat(beat); const json = JSON.stringify(beat);
      await c.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, name, bpm_text, key_text, rating, color, color2, bpm_sort_class, bpm_sort, sort_order, manual_rank,
          has_artwork, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
        VALUES ($1,$2,$3,'ACTIVE',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [lib.userId, lib.generationId, beat.id, p.name, p.bpmText, p.keyText, p.rating, p.color, p.color2, p.bpmSortClass, p.bpmSort, p.sortOrder, String(i * 1000),
        p.hasArtwork, json, sha(json), Buffer.byteLength(json, 'utf8'), p.nameDisplay, p.nameSearch, p.keyDisplay, p.keySearch, p.bpmDisplay, p.ratingDisplay]);
      for (const t of p.tags) await c.query('INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [lib.userId, lib.generationId, beat.id, t.position, t.label, t.normKey, t.searchKey]);
    }
    await c.query(`UPDATE catalog_libraries SET active_count = (SELECT count(*) FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE') WHERE user_id = $1`, [lib.userId, lib.generationId]);
    await rebuildDerivedProjections(c, lib);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  return Array.from({ length: n }, (_, i) => `b${String(i).padStart(4, '0')}`);
}
const hdrOf = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
const doorRow = async (pool, doorId) => (await pool.query('SELECT kind, mode, state, token_hash, token_kek_version, expires_at FROM access_doors WHERE door_id = $1', [doorId])).rows[0];

test('S2 límites del plan Free: 3 packs vivos (apagado cuenta; caducado y borrado no), 20 beats por pack, y dos creaciones a la vez con 2 vivos → gana una', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool);
  const beats = await seedBeats(pool, A, 25);
  const s = sharesOf(pool);
  const create = (over = {}) => s.createPack({ ...hdrOf(A), idempotencyKey: key(), title: 'Quick Pack', beatIds: beats.slice(0, 2), expires: '7d', ...over });

  // (2) beats por pack
  await rejects(create({ beatIds: beats.slice(0, 21) }), 'PACK_BEATS_LIMIT', (e) => e.status === 409 && e.detail.max === 20 && e.detail.count === 21);
  const p1 = (await create({ beatIds: beats.slice(0, 20) })).pack;
  assert.deepEqual([p1.beatCount, p1.state], [20, 'ON']);
  await rejects(s.addPackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: p1.packId, expectedVersion: p1.version, beatIds: [beats[20]] }), 'PACK_BEATS_LIMIT',
    (e) => e.detail.max === 20 && e.detail.count === 21);
  const same = await s.addPackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: p1.packId, expectedVersion: p1.version, beatIds: [beats[0]] });
  assert.equal(same.pack.version, p1.version, 'a beat already in the pack is ignored: no change, no new version');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM access_door_packs')).rows[0].n, 1, 'a rejected pack leaves nothing');

  // (1) y (3): tres vivos; el cuarto no; apagado sigue contando; borrado y caducado no
  const p2 = (await create()).pack;
  const p3 = (await create()).pack;
  await rejects(create(), 'PACK_LIMIT', (e) => e.status === 409 && e.detail.max === 3 && e.detail.live === 3);
  const off = (await s.updatePack({ ...hdrOf(A), idempotencyKey: key(), packId: p3.packId, expectedVersion: p3.version, linkOn: false })).pack;
  assert.equal(off.state, 'OFF');
  await rejects(create(), 'PACK_LIMIT', (e) => e.detail.live === 3);
  await s.deletePack({ ...hdrOf(A), idempotencyKey: key(), packId: p2.packId, expectedVersion: p2.version });
  const p4 = (await create()).pack;
  await rejects(create(), 'PACK_LIMIT');
  await pool.query("UPDATE access_doors SET expires_at = now() - interval '1 second' WHERE door_id = $1", [p4.packId]);
  assert.equal((await s.getPack({ userId: A.userId, packId: p4.packId })).state, 'EXPIRED');
  await rejects(s.updatePack({ ...hdrOf(A), idempotencyKey: key(), packId: p4.packId, expectedVersion: p4.version, linkOn: true }), 'PACK_EXPIRED', (e) => e.status === 409);
  const sum = await s.summary({ userId: A.userId });
  assert.deepEqual(sum.packs.map((p) => [p.packId, p.state]), [[p3.packId, 'OFF'], [p1.packId, 'ON']], 'ON and OFF, newest first; no expired or deleted pack');
  assert.deepEqual(sum.limits, { maxPacks: 3, maxPackBeats: 20, livePacks: 2 });

  // (1) con 2 vivos, dos creaciones a la vez: exactamente una pasa (la biblioteca está bloqueada mientras se cuenta)
  const race = await Promise.allSettled([create(), create()]);
  assert.deepEqual(race.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(race.find((r) => r.status === 'rejected').reason.code, 'PACK_LIMIT');
  assert.equal((await s.summary({ userId: A.userId })).limits.livePacks, 3);

  // Bajada de plan: lo creado sigue; con Studio cabe más
  const studio = sharesOf(pool, 'highest_paid');
  assert.equal((await studio.createPack({ ...hdrOf(A), idempotencyKey: key(), title: 'Big', beatIds: beats, expires: 'never' })).pack.beatCount, 25);
  await rejects(create(), 'PACK_LIMIT', (e) => e.detail.live === 4);
  assert.equal((await s.summary({ userId: A.userId })).packs.length, 4, 'what the higher plan made keeps working');
}));

test('S2 idempotencia, If-Match, rutas derivadas y estables, token fuera de result_json; pack ajeno → 404; PACK_TOO_SMALL', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  const beats = await seedBeats(pool, A, 6);
  await seedBeats(pool, B, 1);
  const s = sharesOf(pool);
  const body = { title: '  Night pack ', beatIds: [beats[2], beats[0], beats[1]], expires: '30d' };

  // (4) repetición
  const k = key();
  const first = await s.createPack({ ...hdrOf(A), idempotencyKey: k, ...body });
  const pack = first.pack;
  assert.equal(first.replay, false);
  assert.match(pack.packId, /^door-[0-9a-f-]{36}$/);
  assert.deepEqual([pack.title, pack.state, pack.version, pack.plays, pack.beatCount], ['Night pack', 'ON', '1', 0, 3]);
  assert.deepEqual(pack.beats.map((b) => [b.beatId, b.position]), [[beats[2], 0], [beats[0], 1], [beats[1], 2]], 'in the given order');
  assert.deepEqual(pack.beats[1], { beatId: beats[0], position: 1, name: 'Beat 0', bpm: '120', key: 'Cm', color: null, color2: null, hasArtwork: false, artwork: null });
  assert.deepEqual(pack.coverBeatIds, [beats[2], beats[0], beats[1]]);
  // Each candidate comes with its current cover (or null), so the owner's row and page decrypt it without reading the beat first.
  assert.deepEqual(pack.covers.map((c) => c.beatId), pack.coverBeatIds);
  for (const c of pack.covers) assert.ok(c.artwork === null || (typeof c.artwork.fileId === 'string' && typeof c.artwork.revision === 'string'));
  for (const b of pack.beats) assert.ok(b.artwork === null || (b.hasArtwork && typeof b.artwork.fileId === 'string'));
  const again = await s.createPack({ ...hdrOf(A), idempotencyKey: k, ...body });
  assert.deepEqual([again.replay, again.pack.packId, again.pack.path], [true, pack.packId, pack.path]);
  await rejects(s.createPack({ ...hdrOf(A), idempotencyKey: k, ...body, expires: '7d' }), 'IDEMPOTENCY_MISMATCH', (e) => e.status === 409);
  const row = await doorRow(pool, pack.packId);
  assert.deepEqual([row.kind, row.mode, row.state, row.token_kek_version], ['PACK', 'OPEN', 'ACTIVE', 1]);
  const days = (Date.parse(row.expires_at) - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days <= 30, `expires in 30 days (${days})`);

  // (6) ruta: /p/<22>, igual en cada lectura y en otro proceso con el mismo anillo; solo su sha256 en SQL; el token en ningún result_json
  const token = pack.path.slice(3);
  assert.ok(pack.path.startsWith('/p/') && TOKEN_RE.test(token));
  assert.equal(row.token_hash, sha(token));
  assert.equal((await s.getPack({ userId: A.userId, packId: pack.packId })).path, pack.path);
  assert.equal((await sharesOf(pool).getPack({ userId: A.userId, packId: pack.packId })).path, pack.path, 'another process');
  assert.equal((await s.summary({ userId: A.userId })).packs[0].path, pack.path);
  const link = await s.linkForBeat({ ...hdrOf(A), idempotencyKey: key(), beatId: beats[3] });
  assert.ok(link.link.path.startsWith('/l/') && TOKEN_RE.test(link.link.path.slice(3)));
  const results = (await pool.query('SELECT result_json FROM access_door_requests')).rows.map((r) => r.result_json).join('\n');
  for (const secret of [token, link.link.path.slice(3), pack.path, link.link.path]) assert.equal(results.includes(secret), false, 'nothing derivable from a token is stored');

  // (5) If-Match
  const patch = (over) => s.updatePack({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, ...over });
  await rejects(patch({ title: 'x' }), 'PRECONDITION_REQUIRED', (e) => e.status === 428);
  await rejects(patch({ expectedVersion: '2', title: 'x' }), 'VERSION_CONFLICT', (e) => e.status === 409 && e.detail.current_version === '1');
  const renamed = (await patch({ expectedVersion: '1', title: 'Renamed' })).pack;
  assert.deepEqual([renamed.title, renamed.version, renamed.path], ['Renamed', '2', pack.path], 'a title bumps the version; the link stays');
  assert.equal((await patch({ expectedVersion: '2', title: 'Renamed', linkOn: true })).pack.version, '2', 'no change, no new version');
  await rejects(s.addPackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, expectedVersion: '1', beatIds: [beats[4]] }), 'VERSION_CONFLICT');
  const added = (await s.addPackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, expectedVersion: '2', beatIds: [beats[5], beats[0], beats[4]] })).pack;
  assert.deepEqual([added.version, added.beats.map((b) => [b.beatId, b.position])], ['3', [[beats[2], 0], [beats[0], 1], [beats[1], 2], [beats[5], 3], [beats[4], 4]]]);
  await rejects(s.addPackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, expectedVersion: '3', beatIds: ['b-missing'] }), 'NOT_FOUND');

  // (9) quitar hasta dejar dos: nunca menos (un pack es de 2 o más beats; uno solo va por su enlace)
  const removed = (await s.removePackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, expectedVersion: '3', beatIds: [beats[2], beats[0], beats[1], 'b-not-there'] })).pack;
  assert.deepEqual([removed.version, removed.beats.map((b) => b.beatId)], ['4', [beats[5], beats[4]]]);
  await rejects(s.removePackBeats({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, expectedVersion: '4', beatIds: [beats[4]] }), 'PACK_TOO_SMALL',
    (e) => e.status === 409 && e.detail.min === 2 && e.detail.count === 1);
  await rejects(s.createPack({ ...hdrOf(A), idempotencyKey: key(), title: 'One', beatIds: [beats[3]], expires: '7d' }), 'PACK_TOO_SMALL', (e) => e.detail.count === 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM access_doors WHERE owner_user_id = $1 AND kind = 'PACK'", [A.userId])).rows[0].n, 1, 'a refused pack leaves no door');

  // (10) pack ajeno (y un enlace que no es pack) → 404 sin distinguir
  const asB = { ...hdrOf(B), idempotencyKey: key(), packId: pack.packId, expectedVersion: '4' };
  await rejects(s.getPack({ userId: B.userId, packId: pack.packId }), 'NOT_FOUND');
  await rejects(s.updatePack({ ...asB, title: 'mine' }), 'NOT_FOUND');
  await rejects(s.addPackBeats({ ...asB, beatIds: ['b0000'] }), 'NOT_FOUND');
  await rejects(s.deletePack(asB), 'NOT_FOUND');
  await rejects(s.getPack({ userId: A.userId, packId: link.link.linkId }), 'NOT_FOUND');
  await rejects(s.updateLink({ ...hdrOf(A), idempotencyKey: key(), linkId: pack.packId, expectedVersion: '4', linkOn: false }), 'NOT_FOUND');
  assert.equal((await doorRow(pool, pack.packId)).state, 'ACTIVE');

  // Borrar: REVOKED, fuera de las listas; su repetición devuelve lo mismo; después, 404
  const kd = key();
  const del = await s.deletePack({ ...hdrOf(A), idempotencyKey: kd, packId: pack.packId, expectedVersion: '4' });
  assert.deepEqual(del, { packId: pack.packId, deleted: true, replay: false });
  assert.deepEqual(await s.deletePack({ ...hdrOf(A), idempotencyKey: kd, packId: pack.packId, expectedVersion: '4' }), { packId: pack.packId, deleted: true, replay: true });
  assert.equal((await doorRow(pool, pack.packId)).state, 'REVOKED');
  await rejects(s.getPack({ userId: A.userId, packId: pack.packId }), 'NOT_FOUND');
  await rejects(s.deletePack({ ...hdrOf(A), idempotencyKey: key(), packId: pack.packId, expectedVersion: '5' }), 'NOT_FOUND');
  assert.deepEqual((await s.summary({ userId: A.userId })).packs, []);
}));

test('S2 enlace de un beat: uno para siempre, la descarga depende del beat; pedirlo otra vez lo enciende; PATCH con If-Match', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool);
  const beats = await seedBeats(pool, A, 2);
  const s = sharesOf(pool);
  const ask = (over = {}) => s.linkForBeat({ ...hdrOf(A), idempotencyKey: key(), beatId: beats[0], ...over });

  // (7)
  const first = await ask();
  assert.deepEqual([first.created, first.replay, first.link.state, first.link.version, first.link.beatId], [true, false, 'ON', '1', beats[0]]);
  assert.equal((await doorRow(pool, first.link.linkId)).expires_at, null);
  const second = await ask();
  assert.deepEqual([second.created, second.link], [false, first.link], 'the same link, unchanged');
  const off = await s.updateLink({ ...hdrOf(A), idempotencyKey: key(), linkId: first.link.linkId, expectedVersion: '1', linkOn: false });
  assert.deepEqual([off.link.state, off.link.version, off.link.path], ['OFF', '2', first.link.path]);
  const on = await ask();
  assert.deepEqual([on.created, on.link.linkId, on.link.state, on.link.version, on.link.path], [false, first.link.linkId, 'ON', '3', first.link.path]);
  assert.deepEqual((await ask()).link, on.link);
  await rejects(s.updateLink({ ...hdrOf(A), idempotencyKey: key(), linkId: first.link.linkId, linkOn: false }), 'PRECONDITION_REQUIRED');
  await rejects(s.updateLink({ ...hdrOf(A), idempotencyKey: key(), linkId: first.link.linkId, expectedVersion: '4', linkOn: false }), 'VERSION_CONFLICT');
  assert.deepEqual((await pool.query('SELECT count(*)::int AS n FROM access_door_links WHERE owner_user_id = $1', [A.userId])).rows[0].n, 1, 'never a second link');
  await rejects(ask({ beatId: 'b-missing' }), 'NOT_FOUND');
  // a dos a la vez sobre un beat sin enlace: uno lo crea, el otro recibe el mismo
  const both = await Promise.all([ask({ beatId: beats[1] }), ask({ beatId: beats[1] })]);
  assert.deepEqual([both[0].link.linkId === both[1].link.linkId, both.map((x) => x.created).sort()], [true, [false, true]]);
}));

test('S2 pack desde una selección: los seleccionados de ese momento, en el orden del conjunto; la selección no cambia ni se congela', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool);
  const beats = await seedBeats(pool, A, 8);
  const s = sharesOf(pool);
  const cmd = commands.createCatalogCommands({ pool, authority: auth(pool) });
  const q = queries.createCatalogQueries({ pool, authority: auth(pool), cursorKeys: [{ kid: 'k1', secret: crypto.randomBytes(32) }] });
  const hdr = hdrOf(A);
  const set = await q.createQuerySet({ userId: A.userId, query: {}, consumer: { id: 'tab', kind: 'SELECTION' } });
  while ((await q.stepQuerySet({ userId: A.userId, setId: set.setId, batch: 240 })).status === 'BUILDING');
  const sel = await cmd.createSelection({ ...hdr, setId: set.setId, sort: 'manual', defaultSelected: false, consumerId: 'tab' });
  const picked = await cmd.applySelectionOp({ ...hdr, selectionId: sel.selectionId, selectionVersion: '0', idempotencyKey: key(), op: { kind: 'INCLUDE_IDS', beatIds: [beats[6], beats[1], beats[4]] } });
  const selection = { selectionId: sel.selectionId, selectionVersion: picked.selectionVersion };
  const make = (over = {}) => s.createPack({ ...hdr, idempotencyKey: key(), title: 'From selection', selection, expires: 'never', ...over });

  const pack = (await make()).pack;
  assert.deepEqual(pack.beats.map((b) => b.beatId), [beats[1], beats[4], beats[6]], 'the set order (manual), not the click order');
  assert.equal(pack.expiresAt, null);
  const after = await cmd.getSelection({ userId: A.userId, selectionId: sel.selectionId });
  assert.deepEqual([after.status, after.selectionVersion, after.count], ['ACTIVE', picked.selectionVersion, 3], 'the selection is neither frozen nor changed');
  await cmd.applySelectionOp({ ...hdr, selectionId: sel.selectionId, selectionVersion: picked.selectionVersion, idempotencyKey: key(), op: { kind: 'EXCLUDE_IDS', beatIds: [beats[1]] } });
  assert.deepEqual((await s.getPack({ userId: A.userId, packId: pack.packId })).beats.map((b) => b.beatId), [beats[1], beats[4], beats[6]], 'a later change does not touch the pack');
  await rejects(make(), 'SELECTION_CONFLICT', (e) => e.status === 409); // la versión de antes
  // Select All; una selección inexistente; una de otra revisión de la biblioteca
  const all = await cmd.createSelection({ ...hdr, setId: set.setId, sort: 'manual', defaultSelected: true, consumerId: 'tab-all' });
  assert.equal((await make({ selection: { selectionId: all.selectionId, selectionVersion: '0' } })).pack.beatCount, 8);
  await rejects(make({ selection: { selectionId: 'sel-nope', selectionVersion: '0' } }), 'NOT_FOUND');
  await pool.query("UPDATE catalog_libraries SET revision = revision + 1 WHERE user_id = $1", [A.userId]);
  await rejects(make({ selection: { selectionId: all.selectionId, selectionVersion: '0' } }), 'SELECTION_CONFLICT', () => true);
  assert.equal((await cmd.getSelection({ userId: A.userId, selectionId: all.selectionId })).status, 'ACTIVE', 'a stale selection is reported, not marked');
}));

test('S2 resumen: packs ON y OFF, enlaces y sharedBeatIds solo de puertas encendidas y vigentes, sin beats en la papelera', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool);
  const beats = await seedBeats(pool, A, 7);
  const s = sharesOf(pool);
  const cmd = commands.createCatalogCommands({ pool, authority: auth(pool) });
  const hdr = hdrOf(A);
  const pack = async (ids) => (await s.createPack({ ...hdr, idempotencyKey: key(), title: 'P', beatIds: ids, expires: '7d' })).pack;
  const on = await pack([beats[0], beats[1]]);
  const off = await pack([beats[2], beats[6]]);
  await s.updatePack({ ...hdr, idempotencyKey: key(), packId: off.packId, expectedVersion: off.version, linkOn: false });
  const expired = await pack([beats[3], beats[6]]);
  await pool.query("UPDATE access_doors SET expires_at = now() - interval '1 second' WHERE door_id = $1", [expired.packId]);
  await s.linkForBeat({ ...hdr, idempotencyKey: key(), beatId: beats[4] });
  const l5 = (await s.linkForBeat({ ...hdr, idempotencyKey: key(), beatId: beats[5] })).link;
  await s.updateLink({ ...hdr, idempotencyKey: key(), linkId: l5.linkId, expectedVersion: l5.version, linkOn: false });
  await pool.query("INSERT INTO access_door_stats(owner_user_id, door_id, plays, downloads, saves) VALUES ($1, $2, 12, 3, 1)", [A.userId, on.packId]);
  await cmd.trashBeats({ ...hdr, idempotencyKey: key(), items: [{ beatId: beats[1], expectedVersion: '1' }] });

  const sum = await s.summary({ userId: A.userId });
  assert.deepEqual(sum.sharedBeatIds, [beats[0], beats[4]]);
  assert.deepEqual(sum.packs.map((p) => [p.packId, p.state, p.beatCount, p.coverBeatIds, p.plays, p.downloads, p.saves]), [[off.packId, 'OFF', 2, [beats[2], beats[6]], 0, 0, 0], [on.packId, 'ON', 1, [beats[0]], 12, 3, 1]]);
  assert.deepEqual(Object.keys(sum.packs[0]).sort(), ['beatCount', 'coverBeatIds', 'covers', 'createdAt', 'downloads', 'expiresAt', 'packId', 'path', 'plays', 'saves', 'state', 'title', 'version']);
  assert.ok(!Number.isNaN(Date.parse(sum.packs[0].createdAt)), 'the summary carries the creation date the pack days are counted from');
  assert.deepEqual(sum.links.map((l) => [l.beatId, l.state]), [[beats[4], 'ON'], [beats[5], 'OFF']]);
  assert.deepEqual(Object.keys(sum.links[0]).sort(), ['beatId', 'linkId', 'path', 'state', 'version']);
  assert.deepEqual(sum.limits, { maxPacks: 3, maxPackBeats: 20, livePacks: 2 });
  assert.deepEqual((await s.getPack({ userId: A.userId, packId: on.packId })).beats.map((b) => b.beatId), [beats[0]], 'only ACTIVE beats');
  // la papelera esconde el beat del enlace también; al restaurarlo vuelve
  await cmd.trashBeats({ ...hdr, idempotencyKey: key(), items: [{ beatId: beats[4], expectedVersion: '1' }] });
  const hidden = await s.summary({ userId: A.userId });
  assert.deepEqual([hidden.sharedBeatIds, hidden.links.map((l) => l.beatId)], [[beats[0]], [beats[5]]]);
}));
