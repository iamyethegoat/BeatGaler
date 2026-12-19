'use strict';
// Ola 6 · galería mixta contra PostgreSQL real aislado (suite integration de scripts/catalog-check.cjs). Decisiones del propietario
// (19-dic-2026): solo se colabora en carpetas; lo que un amigo me comparte por un permiso Cowork ACTIVE sale mezclado con mis beats en
// GET /beats (orden, búsqueda, tags, facetas), marcado con su dueño, y `shared=only` deja solo eso; la galería por defecto con carpetas
// (loose=true) es solo mía, la carpeta compartida sale en GET /cowork/folders y se abre con shared=only&grant=. Permisos reales (cowork.js: invitar, aceptar, dejar, retirar),
// beats sembrados por SQL con la proyección JS exacta. Bandera apagada: respuestas idénticas byte a byte. Etiqueta FAKE: sin proveedor real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const lab = require('../helpers/catalog-copies-lab.cjs');
const queries = require('../../catalog/queries.js');
const codec = require('../../catalog/beat-projection.js');
const { rebuildDerivedProjections } = require('../../catalog/facets.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');
const { buildDoors } = require('../../catalog/shared-media.js');
const { assembleOla6 } = require('../../catalog-assembly.js');
const { createInbox } = require('../../social/inbox.js');
const { catalogLimits } = require('../../access-runtime.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();

const KEYS = [{ kid: 'k1', secret: crypto.randomBytes(32) }];
const ON = Object.freeze({ historyEnabled: true, coworkEnabled: true, socialEnabled: true, doorsEnabled: true });
const OFF = Object.freeze({ ...ON, coworkEnabled: false });
let keyN = 0;
const key = () => `gal-${++keyN}`;

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 8 });
  try { await mig.applyMigrations(pool); await lab.prepareLab(pool); return await fn(pool); } finally { await pool.end(); await h.cleanup(); }
}

// Beats ACTIVE con la proyección JS exacta (rank = ordinal × 1000 desde 0 en cada biblioteca: hay empates de rank entre bibliotecas).
async function seedBeats(pool, lib, beats) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const start = Number((await c.query('SELECT count(*) AS n FROM catalog_beats WHERE user_id = $1', [lib.userId])).rows[0].n);
    let rank = start;
    for (const beat of beats) {
      const p = codec.projectBeat(beat);
      const json = JSON.stringify(beat);
      await c.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, name, bpm_text, key_text, rating, color, color2, bpm_sort_class, bpm_sort, sort_order, manual_rank,
          has_artwork, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
        VALUES ($1,$2,$3,'ACTIVE',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [lib.userId, lib.generationId, beat.id, p.name, p.bpmText, p.keyText, p.rating, p.color, p.color2, p.bpmSortClass, p.bpmSort, p.sortOrder, String((beat.rank ?? rank++) * 1000),
        p.hasArtwork, json, crypto.createHash('sha256').update(json, 'utf8').digest('hex'), Buffer.byteLength(json, 'utf8'), p.nameDisplay, p.nameSearch, p.keyDisplay, p.keySearch, p.bpmDisplay, p.ratingDisplay]);
      for (const t of p.tags) await c.query('INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [lib.userId, lib.generationId, beat.id, t.position, t.label, t.normKey, t.searchKey]);
    }
    await c.query(`UPDATE catalog_libraries SET active_count = (SELECT count(*) FROM catalog_beats WHERE user_id = $1 AND state = 'ACTIVE'), revision = revision + 1 WHERE user_id = $1`, [lib.userId]);
    await rebuildDerivedProjections(c, lib);
    await c.query('COMMIT');
    await c.query('ANALYZE catalog_beats');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
const beat = (id, name, { rating = 0, tags = [], bpm = '140', rank } = {}) => ({ id, name, bpm, key: 'Am', tags, rating, ...(rank === undefined ? {} : { rank }) });
async function folderOf(pool, lib, beatIds) {
  const folderId = `fo-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, $3)", [lib.userId, folderId, `F ${folderId.slice(3, 9)}`]);
  await addToFolder(pool, lib, folderId, beatIds);
  return folderId;
}
const addToFolder = (pool, lib, folderId, beatIds) => Promise.all(beatIds.map((id) => pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id)
  VALUES ($1, $2, 'PRIVATE', $3) ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET folder_id = EXCLUDED.folder_id, version = catalog_beat_sharing.version + 1`, [lib.userId, id, folderId])));
const befriend = (pool, a, b) => pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES (least($1::text,$2::text),greatest($1::text,$2::text)) ON CONFLICT DO NOTHING', [a.userId, b.userId]);

// El mundo: yo (guest) con 8 beats, A con 7 (carpeta de 3 + otra carpeta con a4 + un permiso de beat ANTIGUO sobre a1, que también está en
// la carpeta), B con 4 (una carpeta con same-id: mismo beatId, nombre y rank que uno mío). Permisos reales por cowork.js; el de beat, como
// los de antes del 19-dic-2026 (ya no se pueden crear): fila pendiente por SQL y aceptación real.
async function world(pool) {
  const m = lab.modules(pool);
  const me = await lab.nativeLibrary(pool);
  const a = await lab.nativeLibrary(pool);
  const b = await lab.nativeLibrary(pool);
  const stranger = await lab.nativeLibrary(pool);
  await seedBeats(pool, me, [
    beat('same-id', 'Alpha', { rating: 4, tags: ['Trap'], rank: 0 }), beat('m1', 'Night', { rating: 5, tags: ['trap', 'dark'] }), beat('m2', 'alpha', { tags: ['Lofi'] }),
    beat('m3', 'Zeta', { rating: 2, bpm: '90' }), beat('m4', 'Beta', { tags: ['Dark'] }), beat('m5', 'Night', { rating: 1, bpm: 'x' }),
    beat('m6', 'Omega', { rating: 3, tags: ['trap'] }), beat('m7', 'Alpha', { bpm: '' }),
  ]);
  await seedBeats(pool, a, [
    beat('a1', 'Alpha', { rating: 5, tags: ['trap', 'Lofi'] }), beat('a2', 'Night', { tags: ['Drill'] }), beat('a3', 'Gamma', { rating: 3, bpm: '100' }),
    beat('a4', 'Alpha', { tags: ['dark'] }), beat('a5', 'Delta', { rating: 1, tags: ['Drill'] }), beat('a6', 'Private A', { tags: ['secret'] }), beat('a7', 'Later', { tags: ['trap'] }),
  ]);
  await seedBeats(pool, b, [
    beat('same-id', 'Alpha', { rating: 4, tags: ['Trap'], rank: 0 }), beat('b1', 'Kappa', { rating: 5, tags: ['Drill'] }), beat('b2', 'Night', { bpm: '90' }), beat('b3', 'Hidden B'),
  ]);
  for (const x of [a, b, stranger]) await befriend(pool, me, x);
  const noPlan = new Set();
  const resolveAccess = async (id) => (noPlan.has(id) ? null : catalogLimits(null));
  const keyring = testKeyring();
  const doors = buildDoors({ catalogConfig: ON, enabled: true, pool, authority: m.a, fileKeys: m.fileKeys, keyring, resolveAccess });
  const q = queries.createCatalogQueries({ pool, authority: m.a, catalogConfig: ON, cursorKeys: KEYS, resolveAccess });
  const { cowork } = assembleOla6({ pool, authority: m.a, catalogConfig: ON, fileKeys: m.fileKeys, keyring, queries: q, doors, social: { inbox: createInbox({ pool }) }, resolveAccess });
  const folder = await folderOf(pool, a, ['a1', 'a2', 'a3']);
  const folders = { a4: await folderOf(pool, a, ['a4']), same: await folderOf(pool, b, ['same-id']), pending: await folderOf(pool, b, ['b1']) };
  const accept = (owner, grantId) => cowork.grants.accept({ userId: me.userId, era: owner.era, epoch: owner.epoch, idempotencyKey: key(), grantId, ifMatch: '"1"' });
  const grant = async (owner, folderId) => {
    const g = await cowork.grants.invite({ userId: owner.userId, era: owner.era, epoch: owner.epoch, idempotencyKey: key(), friendId: me.userId, folderId });
    await accept(owner, g.grantId);
    return g.grantId;
  };
  const legacyBeatGrant = async (owner, beatId) => {
    const { rows: [g] } = await pool.query('INSERT INTO catalog_cowork(user_id,generation_id,guest_id,beat_id) VALUES ($1,$2,$3,$4) RETURNING grant_id', [owner.userId, owner.generationId, me.userId, beatId]);
    await accept(owner, g.grant_id);
    return g.grant_id;
  };
  const grants = { folder: await grant(a, folder), a4: await grant(a, folders.a4), a1: await legacyBeatGrant(a, 'a1'), same: await grant(b, folders.same) };
  // Un permiso PENDING y uno de un desconocido para mí no cuentan.
  await cowork.grants.invite({ userId: b.userId, era: b.era, epoch: b.epoch, idempotencyKey: key(), friendId: me.userId, folderId: folders.pending });
  return { m, me, a, b, stranger, q, cowork, folder, folders, grants, noPlan, resolveAccess };
}
const shareKey = (i) => `${i.owner ? i.owner.userId : 'me'}/${i.id}`;
async function walk(q, userId, query) {
  const seen = []; let page = await q.listBeats({ userId, query });
  const pages = [page];
  for (;;) { seen.push(...page.items.map(shareKey)); if (!page.nextCursor) break; page = await q.listBeats({ userId, query: { ...query, cursor: page.nextCursor } }); pages.push(page); }
  return { keys: seen, pages };
}

test('galería mixta: lo compartido aparece mezclado, marcado y sin datos privados; la bandera apagada no cambia nada', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, b, q } = w;
  const page = await q.listBeats({ userId: me.userId, query: { sort: 'name', limit: '240', includeTotal: 'true' } });
  const keys = page.items.map(shareKey);
  const expectedShared = [`${a.userId}/a1`, `${a.userId}/a2`, `${a.userId}/a3`, `${a.userId}/a4`, `${b.userId}/same-id`];
  assert.deepEqual(keys.filter((k) => !k.startsWith('me/')).sort(), expectedShared.sort(), 'carpeta + sueltos, a1 una sola vez; nada pendiente ni fuera de alcance');
  assert.equal(keys.filter((k) => k.startsWith('me/')).length, 8);
  assert.deepEqual([page.totalLibrary, page.totalShared, page.totalMatched], [8, 5, 13]);
  const a1 = page.items.find((i) => i.id === 'a1');
  assert.deepEqual(a1.owner, { userId: a.userId, handle: `user${a.userId}`, displayName: `user${a.userId}` });
  assert.equal(a1.grant.grantId, w.grants.a1, 'a1 llega por su permiso de beat (anterior al 19-dic), no por la carpeta');
  assert.deepEqual([a1.grant.grantVersion, a1.grant.era, a1.grant.epoch], ['2', a.era, a.epoch]);
  assert.deepEqual([a1.rating, a1.shared, a1.copy, a1.tags], [0, false, null, ['trap', 'Lofi']], 'nunca la puntuación del dueño (5): la mía, sin estrellas aún');
  assert.equal((await pool.query("SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = 'a1'", [a.userId])).rows[0].v, a1.version, 'If-Match de sus ediciones');
  const mine = page.items.find((i) => i.id === 'm1');
  assert.deepEqual([mine.owner, mine.grant, mine.rating], [null, null, 5]);
  const wire = JSON.stringify(page);
  for (const leak of ['@fake.invalid', 'legacy', 'manual_rank', 'manualRank']) assert.equal(wire.includes(leak), false, leak);
  assert.equal(page.items.filter((i) => i.id === 'same-id').length, 2, 'mismo beatId en dos bibliotecas: dos filas distintas');

  // Bandera apagada (o sin plan resoluble): byte a byte lo de siempre, aunque haya permisos activos.
  const off = queries.createCatalogQueries({ pool, authority: w.m.a, catalogConfig: OFF, cursorKeys: KEYS, resolveAccess: w.resolveAccess });
  const plain = queries.createCatalogQueries({ pool, authority: w.m.a, cursorKeys: KEYS });
  for (const query of [{}, { sort: 'name', limit: '3' }, { q: 'al', includeTotal: 'true' }, { includeTag: 'trap', shared: 'only' }, { edge: 'last', limit: '3' }]) {
    const x = await off.listBeats({ userId: me.userId, query }); const y = await plain.listBeats({ userId: me.userId, query });
    assert.equal(JSON.stringify(x), JSON.stringify(y), JSON.stringify(query));
    assert.equal(JSON.stringify(x).includes('"owner"'), false);
    assert.equal(x.items.every((i) => !i.id.startsWith('a') && !i.id.startsWith('b')), true);
  }
  assert.equal(JSON.stringify(await off.listFacets({ userId: me.userId })), JSON.stringify(await plain.listFacets({ userId: me.userId })));
  // Un cursor de antes de encender la galería es viejo (409), no inválido.
  const old = await plain.listBeats({ userId: me.userId, query: { limit: '2' } });
  await assert.rejects(q.listBeats({ userId: me.userId, query: { limit: '2', cursor: old.nextCursor } }), { code: 'CURSOR_STALE', status: 409 });
}));

test('galería mixta: keyset estable sobre la unión en todos los órdenes, en las dos direcciones, edge=last y q/tags', () => withDb(async (pool) => {
  const { me, a, q } = await world(pool);
  for (const sort of ['rating', 'name', 'manual', 'bpm']) {
    for (const order of ['asc', 'desc']) {
      const all = (await q.listBeats({ userId: me.userId, query: { sort, order, limit: '240' } })).items.map(shareKey);
      assert.equal(new Set(all).size, 13);
      const { keys, pages } = await walk(q, me.userId, { sort, order, limit: '3' });
      assert.deepEqual(keys, all, `${sort} ${order}: páginas = una página`);
      assert.deepEqual(pages.map((p) => p.startOrdinal), [0, 3, 6, 9, 12]);
      // Hacia atrás desde la última página reproduce el mismo orden.
      const back = []; let p = pages.at(-1);
      for (;;) { back.unshift(...p.items.map(shareKey)); if (!p.previousCursor) break; p = await q.listBeats({ userId: me.userId, query: { sort, order, limit: '3', cursor: p.previousCursor } }); }
      assert.deepEqual(back, all, `${sort} ${order}: hacia atrás`);
      const last = await q.listBeats({ userId: me.userId, query: { sort, order, limit: '3', edge: 'last' } });
      assert.deepEqual([last.items.map(shareKey), last.startOrdinal, last.nextCursor], [all.slice(-3), 10, null]);
      const resumed = await q.listBeats({ userId: me.userId, query: { sort, order, limit: '3', cursor: pages[2].resumeCursor } });
      assert.deepEqual(resumed.items.map(shareKey), all.slice(6, 9), 'resume inclusivo');
      if (order === 'desc') {
        const asc = (await q.listBeats({ userId: me.userId, query: { sort, limit: '240' } })).items.map(shareKey);
        assert.deepEqual(all, [...asc].reverse(), `${sort}: desc es el espejo exacto`);
      }
    }
  }
  // Por puntuación, lo compartido ordena por MIS estrellas (aún ninguna), nunca las del dueño: todo lo mío puntuado va antes.
  const byRating = (await q.listBeats({ userId: me.userId, query: { limit: '240' } })).items;
  assert.deepEqual(byRating.slice(0, 5).map((i) => [i.id, i.owner]), [['m1', null], ['same-id', null], ['m6', null], ['m3', null], ['m5', null]]);
  assert.ok(byRating.findIndex((i) => i.id === 'a1') > 4, 'a1 (5 estrellas del dueño) no sube');
  // q (1 carácter: gramas en lo mío, LIKE en lo compartido; 3+: trigramas) y tags (any/all/exclusión) sobre las dos ramas.
  const ids = async (query) => (await q.listBeats({ userId: me.userId, query: { sort: 'name', limit: '240', includeTotal: 'true', ...query } }));
  const alpha = await ids({ q: 'alpha' });
  assert.deepEqual([alpha.items.map(shareKey).filter((k) => k.startsWith('me/')).length, alpha.items.length, alpha.totalMatched], [3, 6, 6]);
  const z = await ids({ q: 'z' });
  assert.deepEqual(z.items.map((i) => i.id), ['m3']);
  const g = await ids({ q: 'g' });
  assert.deepEqual([g.items.map((i) => i.id).sort(), g.totalMatched], [['a2', 'a3', 'm1', 'm5', 'm6'], 5], 'Night, Gamma, Omega');
  const trap = await ids({ includeTag: 'trap' });
  assert.deepEqual(trap.items.map(shareKey).sort(), ['me/m1', 'me/m6', `${a.userId}/a1`].sort());
  const drillOrDark = await ids({ includeTag: ['Drill', 'dark'], excludeTag: 'trap' });
  assert.deepEqual(drillOrDark.items.map((i) => i.id).sort(), ['a2', 'a4']);
  const paged = await walk(q, me.userId, { q: 'a', limit: '2', sort: 'bpm' });
  const one = (await q.listBeats({ userId: me.userId, query: { q: 'a', limit: '240', sort: 'bpm' } })).items.map(shareKey);
  assert.deepEqual(paged.keys, one);
}));

test('shared=only, facetas y SHARED: lo compartido solo, contadores sumados y la pseudo-faceta fija', () => withDb(async (pool) => {
  const { me, a, b, q } = await world(pool);
  const only = await q.listBeats({ userId: me.userId, query: { shared: 'only', sort: 'name', limit: '240' } });
  assert.deepEqual([only.items.length, only.totalMatched, only.totalShared, only.totalLibrary], [5, 5, 5, 8]);
  assert.ok(only.items.every((i) => i.owner && i.grant));
  const onlyPaged = await walk(q, me.userId, { shared: 'only', sort: 'name', limit: '2' });
  assert.deepEqual(onlyPaged.keys, only.items.map(shareKey));
  const onlyTrap = await q.listBeats({ userId: me.userId, query: { shared: 'only', includeTag: 'trap', includeTotal: 'true' } });
  assert.deepEqual([onlyTrap.items.map((i) => i.id), onlyTrap.totalMatched], [['a1'], 1]);
  for (const query of [{ shared: 'only', state: 'TRASH' }, { shared: 'only', loose: 'true' }, { shared: 'only', visibility: 'PUBLIC' }]) {
    await assert.rejects(q.listBeats({ userId: me.userId, query }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'SHARED_SCOPE', JSON.stringify(query));
  }
  await assert.rejects(q.listBeats({ userId: me.userId, query: { shared: 'all' } }), { code: 'INPUT_INVALID' });
  // La papelera y las vistas de mis carpetas o visibilidad siguen siendo solo mías (y sin campos nuevos).
  const trash = await q.listBeats({ userId: me.userId, query: { state: 'TRASH' } });
  assert.deepEqual([trash.items.length, Object.hasOwn(trash, 'totalShared')], [0, false]);

  const facets = await q.listFacets({ userId: me.userId });
  const count = Object.fromEntries(facets.items.map((f) => [f.key, f.count]));
  // Mías: trap 3 (Trap, trap, trap), dark 2, lofi 1. Compartidas: a1 trap+lofi, a2 drill, a4 dark, same-id(B) trap.
  assert.deepEqual(count, { trap: 5, dark: 3, lofi: 2, drill: 1 });
  assert.equal(facets.items.find((f) => f.key === 'drill').label, 'Drill', 'una clave solo compartida toma su etiqueta');
  assert.equal(facets.totalFacets, 4);
  assert.deepEqual(facets.sharedFacet, { key: 'SHARED', label: 'Shared', count: 5, fixed: true });
  const paged = await q.listFacets({ userId: me.userId, query: { limit: '2' } });
  const rest = await q.listFacets({ userId: me.userId, query: { limit: '2', cursor: paged.nextCursor } });
  assert.deepEqual([...paged.items, ...rest.items].map((f) => f.key), facets.items.map((f) => f.key));
  assert.deepEqual((await q.listFacets({ userId: me.userId, query: { q: 'dr' } })).items.map((f) => [f.key, f.count]), [['drill', 1]]);
  const active = await q.activeFacets({ userId: me.userId, keys: ['trap', 'drill', 'secret'] });
  assert.deepEqual([active.items.map((f) => [f.key, f.count]).sort(), active.missing], [[['drill', 1], ['trap', 5]], ['secret']]);
  const trashFacets = await q.listFacets({ userId: me.userId, query: { scope: 'TRASH' } });
  assert.deepEqual([trashFacets.items, trashFacets.sharedFacet], [[], null]);
  // El dueño no ve lo mío en su galería (lo compartido es de un lado).
  const ownerView = await q.listBeats({ userId: a.userId, query: { limit: '240' } });
  assert.deepEqual([ownerView.items.length, ownerView.totalShared], [7, 0]);
  assert.equal((await q.listFacets({ userId: b.userId })).sharedFacet.count, 0);
}));

test('alcance vivo: la carpeta incluye lo añadido después; dejar, retirar, romper la amistad o perder el plan lo quita', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, b, q, cowork, grants } = w;
  const sharedIds = async () => (await q.listBeats({ userId: me.userId, query: { shared: 'only', sort: 'name', limit: '240' } })).items.map((i) => i.id).sort();
  assert.deepEqual(await sharedIds(), ['a1', 'a2', 'a3', 'a4', 'same-id']);
  await addToFolder(pool, a, w.folder, ['a7']);
  assert.deepEqual(await sharedIds(), ['a1', 'a2', 'a3', 'a4', 'a7', 'same-id'], 'carpeta dinámica');
  assert.equal((await q.listFacets({ userId: me.userId })).sharedFacet.count, 6);
  // Papelera del dueño: deja de verse.
  const { rows: [v] } = await pool.query("SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = 'a7'", [a.userId]);
  await w.m.cmd.trashBeats({ ...lab.hdrOf(a), idempotencyKey: key(), items: [{ beatId: 'a7', expectedVersion: v.v }] });
  assert.deepEqual(await sharedIds(), ['a1', 'a2', 'a3', 'a4', 'same-id']);
  // Dejar el permiso de la carpeta: a1 sigue por su permiso de beat antiguo.
  await cowork.grants.leave({ userId: me.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: grants.folder, ifMatch: '"2"' });
  assert.deepEqual(await sharedIds(), ['a1', 'a4', 'same-id']);
  // El dueño retira a4.
  await cowork.grants.revoke({ userId: a.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: grants.a4, ifMatch: '"2"' });
  assert.deepEqual(await sharedIds(), ['a1', 'same-id']);
  // B pierde el plan: sus beats desaparecen y vuelven con él.
  w.noPlan.add(b.userId);
  assert.deepEqual(await sharedIds(), ['a1']);
  assert.equal((await q.listBeats({ userId: me.userId, query: {} })).totalShared, 1);
  w.noPlan.delete(b.userId);
  assert.deepEqual(await sharedIds(), ['a1', 'same-id']);
  // Un bloqueo también lo cierra (el mismo predicado que autoriza el permiso).
  await pool.query('INSERT INTO social_blocks(blocker_id, blocked_id) VALUES ($1, $2)', [b.userId, me.userId]);
  assert.deepEqual(await sharedIds(), ['a1']);
  await pool.query('DELETE FROM social_blocks');
  // Romper la amistad cierra el permiso para siempre.
  await pool.query('DELETE FROM social_friendships WHERE least(user_a,user_b) = least($1::text,$2::text) AND greatest(user_a,user_b) = greatest($1::text,$2::text)', [a.userId, me.userId]);
  assert.deepEqual(await sharedIds(), ['same-id']);
  const all = await q.listBeats({ userId: me.userId, query: { limit: '240' } });
  assert.deepEqual([all.items.length, all.totalShared, all.totalMatched], [9, 1, 9]);
  // Mi cuota y mis contadores nunca ven lo compartido.
  assert.equal((await pool.query('SELECT active_count::int AS n FROM catalog_libraries WHERE user_id = $1', [me.userId])).rows[0].n, 8);
}));

// ---------- Decisiones del propietario (19-dic-2026): solo carpetas; sueltos solo míos; la carpeta compartida junto a las mías ----------
test('solo carpetas: invitar o pedir el enlace de un beat suelto → 400 SCOPE_FOLDER_ONLY sin tocar nada; el permiso de beat antiguo se sigue cerrando', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, cowork } = w;
  const before = (await pool.query('SELECT count(*)::int AS n FROM catalog_cowork')).rows[0].n;
  const order = { userId: a.userId, era: a.era, epoch: a.epoch };
  for (const call of [() => cowork.grants.invite({ ...order, idempotencyKey: key(), friendId: me.userId, beatId: 'a5' }), () => cowork.grants.inviteLink({ ...order, idempotencyKey: key(), beatId: 'a5' })]) {
    await assert.rejects(call(), (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === 'SCOPE_FOLDER_ONLY');
  }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_cowork')).rows[0].n, before);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM social_notifications WHERE kind='COWORK_INVITE' AND user_id=$1", [me.userId])).rows[0].n, 1, 'solo la invitación pendiente de carpeta');
  // Un permiso de beat de antes se sigue leyendo (lista del invitado) y cerrando (el invitado sale).
  const legacy = (await cowork.grants.list({ userId: me.userId, side: 'received', grantId: w.grants.a1 })).items[0];
  assert.deepEqual([legacy.target, legacy.state, legacy.targetId], ['BEAT', 'ACTIVE', 'a1']);
  assert.equal((await cowork.grants.leave({ userId: me.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: w.grants.a1, ifMatch: '"2"' })).state, 'CLOSED');
}));

test('sueltos (loose=true, la galería por defecto con carpetas) es solo mío: lo compartido no sale suelto; al buscar o con tags, sí', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, q } = w;
  const plain = queries.createCatalogQueries({ pool, authority: w.m.a, cursorKeys: KEYS });
  await folderOf(pool, me, ['m1', 'm2']); // dos míos en una carpeta mía
  for (const sort of ['rating', 'name']) {
    const loose = await q.listBeats({ userId: me.userId, query: { loose: 'true', sort, limit: '240', includeTotal: 'true' } });
    const was = await plain.listBeats({ userId: me.userId, query: { loose: 'true', sort, limit: '240', includeTotal: 'true' } });
    assert.deepEqual(loose.items.map(shareKey), was.items.map(shareKey), `${sort}: los mismos que sin Cowork`);
    assert.deepEqual(loose.items.map((i) => i.id).sort(), ['m3', 'm4', 'm5', 'm6', 'm7', 'same-id']);
    assert.deepEqual([loose.totalMatched, Object.hasOwn(loose, 'totalShared'), loose.items.some((i) => i.owner)], [6, false, false]);
    const { keys } = await walk(q, me.userId, { loose: 'true', sort, limit: '2' });
    assert.deepEqual(keys, loose.items.map(shareKey), `${sort}: por páginas`);
  }
  // Al buscar o filtrar por tags (sin loose: las carpetas desaparecen) lo compartido sí sale, mezclado.
  const trap = await q.listBeats({ userId: me.userId, query: { includeTag: 'trap', includeTotal: 'true' } });
  assert.ok(trap.items.some((i) => i.owner), 'con un tag, mezclado');
  // Con la puntuación, lo compartido (sin mis estrellas aún) va después de lo mío puntuado: ordena por mis estrellas, nunca las del dueño.
  const byRating = trap.items.map((i) => Boolean(i.owner));
  assert.deepEqual(byRating, [...byRating].sort((x, y) => Number(x) - Number(y)));
}));

test('carpeta compartida abierta (shared=only&grant=): solo los beats de ese permiso, por keyset, con totales; un permiso ajeno o cerrado da una página vacía', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, b, q, cowork, grants } = w;
  for (const sort of ['rating', 'name', 'manual', 'bpm']) {
    const one = await q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.folder, sort, limit: '240' } });
    assert.deepEqual(one.items.map((i) => i.id).sort(), ['a1', 'a2', 'a3'], sort);
    assert.ok(one.items.every((i) => i.grant.grantId === grants.folder && i.owner.userId === a.userId), `${sort}: por el permiso de la carpeta, aunque a1 tenga uno de beat`);
    assert.deepEqual([one.totalMatched, one.totalShared, one.totalLibrary], [3, 3, 8]);
    const { keys, pages } = await walk(q, me.userId, { shared: 'only', grant: grants.folder, sort, limit: '2' });
    assert.deepEqual(keys, one.items.map(shareKey), `${sort}: páginas`);
    assert.deepEqual(pages.map((p) => p.startOrdinal), [0, 2]);
    const last = await q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.folder, sort, limit: '2', edge: 'last' } });
    assert.deepEqual([last.items.map(shareKey), last.startOrdinal], [one.items.map(shareKey).slice(-2), 1]);
  }
  const lofi = await q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.folder, includeTag: 'Lofi', includeTotal: 'true' } });
  assert.deepEqual([lofi.items.map((i) => i.id), lofi.totalMatched], [['a1'], 1]);
  assert.deepEqual((await q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.same } })).items.map(shareKey), [`${b.userId}/same-id`]);
  // Un cursor de la carpeta no vale para «Shared» ni para otra carpeta.
  const page = await q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.folder, limit: '2' } });
  await assert.rejects(q.listBeats({ userId: me.userId, query: { shared: 'only', limit: '2', cursor: page.nextCursor } }), (e) => [400, 409].includes(e.status));
  await assert.rejects(q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.same, limit: '2', cursor: page.nextCursor } }), (e) => [400, 409].includes(e.status));
  // Un permiso que no es mío (el de otro invitado, o uno inventado) y uno que dejé: página vacía, nada del dueño.
  const other = await lab.nativeLibrary(pool);
  await befriend(pool, a, other);
  const theirs = await cowork.grants.invite({ userId: a.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), friendId: other.userId, folderId: w.folder });
  await cowork.grants.accept({ userId: other.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: theirs.grantId, ifMatch: '"1"' });
  for (const grant of [theirs.grantId, crypto.randomUUID()]) {
    const none = await q.listBeats({ userId: me.userId, query: { shared: 'only', grant } });
    assert.deepEqual([none.items, none.totalMatched, none.totalShared], [[], 0, 0]);
  }
  await cowork.grants.leave({ userId: me.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: grants.folder, ifMatch: '"2"' });
  assert.deepEqual((await q.listBeats({ userId: me.userId, query: { shared: 'only', grant: grants.folder } })).items, []);
  await assert.rejects(q.listBeats({ userId: me.userId, query: { grant: grants.same } }), (e) => e.detail.reason === 'SHARED_SCOPE');
}));

test('GET /cowork/folders: mis carpetas compartidas con su dueño, recuento y portadas del alcance; sin pendientes, sin plan, sin retención ni amistad', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, b, cowork, grants } = w;
  const list = async () => (await cowork.reads.listFolders({ userId: me.userId })).items;
  const all = await list();
  assert.deepEqual(all.map((f) => [f.grantId, f.ownerId, f.beatCount]).sort(), [[grants.folder, a.userId, 3], [grants.a4, a.userId, 1], [grants.same, b.userId, 1]].sort(),
    'solo permisos ACTIVE de carpeta (ni el pendiente ni el de beat antiguo)');
  const f = all.find((x) => x.grantId === grants.folder);
  assert.deepEqual([f.folderId, f.grantVersion, f.era, f.epoch], [w.folder, '2', a.era, a.epoch]);
  assert.deepEqual(f.covers.map((c) => c.beatId), ['a1', 'a2', 'a3'], 'las tres primeras en el orden del dueño');
  assert.ok(f.covers.every((c) => c.artwork === null), 'beats sin portada');
  assert.deepEqual(f.owner, { userId: a.userId, handle: `user${a.userId}`, displayName: `user${a.userId}` }, 'la ficha pública, nunca más');
  assert.equal(JSON.stringify(all).includes('@fake.invalid'), false);
  // El recuento sigue el alcance: lo que se añade cuenta; un beat en la papelera, no.
  await addToFolder(pool, a, w.folder, ['a7']);
  assert.equal((await list()).find((x) => x.grantId === grants.folder).beatCount, 4);
  const { rows: [v] } = await pool.query("SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = 'a7'", [a.userId]);
  await w.m.cmd.trashBeats({ ...lab.hdrOf(a), idempotencyKey: key(), items: [{ beatId: 'a7', expectedVersion: v.v }] });
  assert.equal((await list()).find((x) => x.grantId === grants.folder).beatCount, 3);
  // Sin plan del dueño, retenida por moderación o sin amistad: fuera.
  w.noPlan.add(b.userId);
  assert.equal((await list()).some((x) => x.ownerId === b.userId), false);
  w.noPlan.delete(b.userId);
  const hold = `mh-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO moderation_holds(hold_id,target_owner_id,target_kind,target_id) VALUES ($1,$2,'FOLDER',$3)", [hold, a.userId, w.folders.a4]);
  assert.equal((await list()).some((x) => x.grantId === grants.a4), false);
  await pool.query("UPDATE moderation_holds SET state='LIFTED',lifted_at=now() WHERE hold_id=$1", [hold]);
  await pool.query('DELETE FROM social_friendships WHERE least(user_a,user_b) = least($1::text,$2::text) AND greatest(user_a,user_b) = greatest($1::text,$2::text)', [a.userId, me.userId]);
  assert.deepEqual((await list()).map((x) => x.grantId), [grants.same]);
  // Otro usuario no ve las mías.
  assert.deepEqual((await cowork.reads.listFolders({ userId: w.stranger.userId })).items, []);
}));

// ---------- Decisión del propietario (2026-12-19): estrellas personales (0094) ----------
test('estrellas personales: cada uno las suyas, ordenan lo compartido, el dueño y los demás no las ven; se borran al cerrar el último permiso o al purgar', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, b, q, cowork, grants, m } = w;
  // Otro colaborador en la misma carpeta de A.
  const other = await lab.nativeLibrary(pool);
  await befriend(pool, a, other);
  const theirs = await cowork.grants.invite({ userId: a.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), friendId: other.userId, folderId: w.folder });
  await cowork.grants.accept({ userId: other.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: theirs.grantId, ifMatch: '"1"' });
  const rate = (userId, grantId, beatId, rating) => cowork.ratings.rateBeat({ userId, grantId, beatId, rating });
  const ownerState = async () => ({
    beats: (await pool.query('SELECT beat_id, rating, rating_display, version::text AS v, legacy_json FROM catalog_beats WHERE user_id = $1 ORDER BY beat_id', [a.userId])).rows,
    lib: (await pool.query('SELECT revision::text AS r, authority_epoch::text AS e FROM catalog_libraries WHERE user_id = $1', [a.userId])).rows[0],
    audit: (await pool.query('SELECT count(*)::int AS n FROM catalog_edit_audit WHERE user_id = $1 AND beat_id IS NOT NULL', [a.userId])).rows[0].n,
    history: (await pool.query('SELECT count(*)::int AS n FROM catalog_beat_history WHERE user_id = $1', [a.userId])).rows[0].n,
    events: (await pool.query('SELECT count(*)::int AS n FROM catalog_events WHERE user_id = $1', [a.userId])).rows[0].n,
  });
  const myRev = async (lib) => (await pool.query('SELECT revision::text AS r FROM catalog_libraries WHERE user_id = $1', [lib.userId])).rows[0].r;
  const before = await ownerState();
  const revs = [await myRev(me), await myRev(other)];

  assert.deepEqual(await rate(me.userId, grants.folder, 'a2', 5), { beatId: 'a2', ownerId: a.userId, rating: 5 });
  await rate(me.userId, grants.folder, 'a3', 1); // el dueño le puso 3
  await rate(me.userId, grants.folder, 'a3', 1); // repetirla da lo mismo
  await rate(me.userId, grants.same, 'same-id', 2);
  await rate(other.userId, theirs.grantId, 'a2', 1);
  await rate(other.userId, theirs.grantId, 'a1', 4);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_personal_ratings')).rows[0].n, 5);

  // El dueño: ni su puntuación, ni sus beats, ni su versión, historial, auditoría, eventos o revisión cambian; su galería, la de siempre.
  assert.deepEqual(await ownerState(), before);
  const ownerView = (await q.listBeats({ userId: a.userId, query: { limit: '240' } })).items;
  assert.deepEqual(Object.fromEntries(ownerView.map((i) => [i.id, i.rating])), { a1: 5, a2: 0, a3: 3, a4: 0, a5: 1, a6: 0, a7: 0 });
  assert.equal((await q.listBeats({ userId: a.userId, query: { sort: 'rating', limit: '240' } })).items[0].id, 'a1', 'the owner sorts by the owner stars');
  // Ni las bibliotecas de quienes puntúan cambian (las estrellas de un compartido no son una edición de nada mío).
  assert.deepEqual([await myRev(me), await myRev(other)], revs);

  // Cada colaborador ve solo las suyas, en la galería mixta y en la lectura por el permiso (la de Edit).
  const ratings = async (lib) => Object.fromEntries((await q.listBeats({ userId: lib.userId, query: { shared: 'only', limit: '240' } })).items.map((i) => [`${i.owner.userId === a.userId ? 'A' : 'B'}/${i.id}`, i.rating]));
  assert.deepEqual(await ratings(me), { 'A/a1': 0, 'A/a2': 5, 'A/a3': 1, 'A/a4': 0, 'B/same-id': 2 });
  assert.deepEqual(await ratings(other), { 'A/a1': 4, 'A/a2': 1, 'A/a3': 0 });
  assert.equal((await cowork.reads.getBeat({ userId: me.userId, grantId: grants.folder, beatId: 'a2' })).beat.myRating, 5);
  assert.equal((await cowork.reads.getBeat({ userId: other.userId, grantId: theirs.grantId, beatId: 'a2' })).beat.myRating, 1);
  assert.equal((await cowork.reads.getBeat({ userId: me.userId, grantId: grants.folder, beatId: 'a1' })).beat.myRating, 0, 'a1: 5 stars of the owner, 4 of the other, none of mine');

  // sort=rating ordena lo compartido por mis estrellas, mezclado con lo mío por la misma tupla, en las dos direcciones y por páginas.
  for (const order of ['asc', 'desc']) {
    const all = (await q.listBeats({ userId: me.userId, query: { sort: 'rating', order, limit: '240' } })).items;
    const shown = all.map((i) => i.rating);
    assert.deepEqual(shown, [...shown].sort((x, y) => (order === 'asc' ? y - x : x - y)), `${order}: by the stars I see`);
    const { keys } = await walk(q, me.userId, { sort: 'rating', order, limit: '2' });
    assert.deepEqual(keys, all.map(shareKey), `${order}: pages = one page`);
  }
  const top = (await q.listBeats({ userId: me.userId, query: { sort: 'rating', limit: '3' } })).items.map(shareKey);
  assert.ok(top.includes(`${a.userId}/a2`), 'a2 (my 5 stars) rises with my 5-star beats');
  const onlyTop = (await q.listBeats({ userId: me.userId, query: { shared: 'only', sort: 'rating', limit: '240' } })).items.map((i) => i.id);
  assert.deepEqual(onlyTop, ['a2', 'same-id', 'a3', 'a1', 'a4'], 'my 5, 2, 1, then the unrated in the owners\' order');

  // Fuera del alcance o ajeno: el mismo 404, sin escribir nada.
  const same = (e) => e.status === 404 && e.code === 'NOT_FOUND';
  await assert.rejects(rate(me.userId, grants.folder, 'a5', 3), same, 'a5 is not in the folder');
  await assert.rejects(rate(me.userId, theirs.grantId, 'a2', 3), same, "someone else's grant");
  await assert.rejects(rate(w.stranger.userId, grants.folder, 'a2', 3), same);
  await assert.rejects(rate(a.userId, grants.folder, 'a2', 3), same, 'the owner rates on the beat itself');
  w.noPlan.add(a.userId);
  await assert.rejects(rate(me.userId, grants.folder, 'a2', 2), same, 'owner without a plan');
  w.noPlan.delete(a.userId);
  await assert.rejects(rate(me.userId, grants.folder, 'a2', 9.5), (e) => e.status === 400);
  // 0 quita las estrellas.
  await rate(me.userId, grants.folder, 'a3', 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_personal_ratings WHERE viewer_id = $1 AND beat_id = 'a3'", [me.userId])).rows[0].n, 0);
  await rate(me.userId, grants.folder, 'a3', 1);

  // Limpieza: dejar un permiso conserva mis estrellas de A mientras me quede otro permiso ACTIVE de A (a4, a1); al cerrar el último, se borran.
  const mine = async (owner) => (await pool.query('SELECT beat_id, rating FROM catalog_personal_ratings WHERE viewer_id = $1 AND owner_id = $2 ORDER BY beat_id', [me.userId, owner.userId])).rows.map((r) => [r.beat_id, r.rating]);
  await cowork.grants.leave({ userId: me.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: grants.folder, ifMatch: '"2"' });
  assert.deepEqual(await mine(a), [['a2', 5], ['a3', 1]], 'kept while another grant of A is active (invisible: not in its scope)');
  assert.equal((await ratings(me))['A/a2'], undefined);
  await cowork.grants.leave({ userId: me.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: grants.a4, ifMatch: '"2"' });
  await cowork.grants.revoke({ userId: a.userId, era: a.era, epoch: a.epoch, idempotencyKey: key(), grantId: grants.a1, ifMatch: '"2"' });
  assert.deepEqual(await mine(a), [], 'the last grant of A closed: my stars on A are gone');
  assert.deepEqual(await mine(b), [['same-id', 2]], 'B untouched');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_personal_ratings WHERE viewer_id = $1', [other.userId])).rows[0].n, 2, "the other collaborator's stay");
  // Romper la amistad cierra el permiso (0091) y con él se van las estrellas.
  await pool.query('DELETE FROM social_friendships WHERE least(user_a,user_b) = least($1::text,$2::text) AND greatest(user_a,user_b) = greatest($1::text,$2::text)', [b.userId, me.userId]);
  assert.deepEqual(await mine(b), []);
  // La purga de un beat borra las estrellas de todos sobre él.
  const { rows: [v] } = await pool.query("SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = 'a2'", [a.userId]);
  await m.cmd.trashBeats({ ...lab.hdrOf(a), idempotencyKey: key(), items: [{ beatId: 'a2', expectedVersion: v.v }] });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_personal_ratings WHERE beat_id = 'a2'")).rows[0].n, 1, 'trash alone keeps them (the beat can come back)');
  await m.purge.requestPurge({ ...lab.hdrOf(a), idempotencyKey: key(), beatIds: ['a2'] });
  await lab.drain(m, pool, a, ['PURGE']);
  assert.equal((await pool.query("SELECT state FROM catalog_beats WHERE user_id = $1 AND beat_id = 'a2'", [a.userId])).rows[0].state, 'PURGED');
  assert.deepEqual((await pool.query('SELECT beat_id FROM catalog_personal_ratings ORDER BY beat_id')).rows.map((r) => r.beat_id), ['a1'], "only the other collaborator's a1 is left");
}));
