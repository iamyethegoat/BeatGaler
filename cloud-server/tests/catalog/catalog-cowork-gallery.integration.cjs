'use strict';
// Ola 6 · galería mixta contra PostgreSQL real aislado (suite integration de scripts/catalog-check.cjs). Decisión del propietario
// (19-dic-2026): lo que un amigo me comparte por un permiso Cowork ACTIVE sale mezclado con mis beats en GET /beats (orden, búsqueda,
// tags, facetas), marcado con su dueño, y `shared=only` deja solo eso. Permisos reales (cowork.js: invitar, aceptar, dejar, retirar),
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

// El mundo: yo (guest) con 8 beats, A con 7 (carpeta de 3 + un beat suelto compartido + uno compartido también por la carpeta), B con 4
// (uno con el mismo beatId, nombre y rank que uno mío). Permisos reales por cowork.js.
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
  const grant = async (owner, target) => {
    const g = await cowork.grants.invite({ userId: owner.userId, era: owner.era, epoch: owner.epoch, idempotencyKey: key(), friendId: me.userId, ...target });
    await cowork.grants.accept({ userId: me.userId, era: owner.era, epoch: owner.epoch, idempotencyKey: key(), grantId: g.grantId, ifMatch: '"1"' });
    return g.grantId;
  };
  const grants = { folder: await grant(a, { folderId: folder }), a4: await grant(a, { beatId: 'a4' }), a1: await grant(a, { beatId: 'a1' }), same: await grant(b, { beatId: 'same-id' }) };
  // Un permiso PENDING y uno de un desconocido para mí no cuentan.
  await cowork.grants.invite({ userId: b.userId, era: b.era, epoch: b.epoch, idempotencyKey: key(), friendId: me.userId, beatId: 'b1' });
  return { m, me, a, b, stranger, q, cowork, folder, grants, noPlan, resolveAccess };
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
  assert.equal(a1.grant.grantId, w.grants.a1, 'a1 llega por su propio permiso, no por la carpeta');
  assert.deepEqual([a1.grant.grantVersion, a1.grant.era, a1.grant.epoch], ['2', a.era, a.epoch]);
  assert.deepEqual([a1.rating, a1.shared, a1.copy, a1.tags], [null, false, null, ['trap', 'Lofi']], 'nunca la puntuación del dueño');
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
  // Por puntuación, lo compartido cuenta como sin puntuar: todo lo mío puntuado va antes.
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

test('sueltos (loose=true, la galería por defecto con carpetas): mis beats sin carpeta y todo lo compartido, con keyset, totales y edge=last', () => withDb(async (pool) => {
  const w = await world(pool);
  const { me, a, b, q } = w;
  const off = queries.createCatalogQueries({ pool, authority: w.m.a, catalogConfig: OFF, cursorKeys: KEYS, resolveAccess: w.resolveAccess });
  const plain = queries.createCatalogQueries({ pool, authority: w.m.a, cursorKeys: KEYS });
  await folderOf(pool, me, ['m1', 'm2']); // dos míos en una carpeta: fuera de sueltos
  const shared = [`${a.userId}/a1`, `${a.userId}/a2`, `${a.userId}/a3`, `${a.userId}/a4`, `${b.userId}/same-id`];
  const looseMine = ['me/m3', 'me/m4', 'me/m5', 'me/m6', 'me/m7', 'me/same-id'];
  for (const sort of ['rating', 'name', 'manual', 'bpm']) {
    for (const order of ['asc', 'desc']) {
      const one = await q.listBeats({ userId: me.userId, query: { loose: 'true', sort, order, limit: '240', includeTotal: 'true' } });
      const all = one.items.map(shareKey);
      // a1–a3 están en una carpeta de A, no mía: siguen saliendo; m1 y m2 (en mi carpeta), no.
      assert.deepEqual([...all].sort(), [...looseMine, ...shared].sort(), `${sort} ${order}`);
      assert.deepEqual([one.totalMatched, one.totalShared, one.totalLibrary], [11, 5, 8]);
      const { keys, pages } = await walk(q, me.userId, { loose: 'true', sort, order, limit: '3' });
      assert.deepEqual(keys, all, `${sort} ${order}: páginas = una página`);
      assert.deepEqual(pages.map((p) => p.startOrdinal), [0, 3, 6, 9]);
      assert.equal(pages[0].totalMatched, null, 'sueltos es un filtro: sin includeTotal, sin total (como sin Cowork)');
      const back = []; let p = pages.at(-1);
      for (;;) { back.unshift(...p.items.map(shareKey)); if (!p.previousCursor) break; p = await q.listBeats({ userId: me.userId, query: { loose: 'true', sort, order, limit: '3', cursor: p.previousCursor } }); }
      assert.deepEqual(back, all, `${sort} ${order}: hacia atrás`);
      const last = await q.listBeats({ userId: me.userId, query: { loose: 'true', sort, order, limit: '3', edge: 'last' } });
      assert.deepEqual([last.items.map(shareKey), last.startOrdinal, last.nextCursor], [all.slice(-3), 8, null]);
      // El mismo orden que la galería entera, quitando lo que está en mis carpetas.
      const whole = (await q.listBeats({ userId: me.userId, query: { sort, order, limit: '240' } })).items.map(shareKey);
      assert.deepEqual(all, whole.filter((k) => k !== 'me/m1' && k !== 'me/m2'));
    }
  }
  // q y tags sobre las dos ramas; loose nunca mira las carpetas del dueño.
  const trap = await q.listBeats({ userId: me.userId, query: { loose: 'true', includeTag: 'trap', includeTotal: 'true' } });
  assert.deepEqual([trap.items.map(shareKey).sort(), trap.totalMatched], [['me/m6', `${a.userId}/a1`].sort(), 2]);
  const alpha = await q.listBeats({ userId: me.userId, query: { loose: 'true', q: 'alpha', includeTotal: 'true', sort: 'name' } });
  assert.deepEqual([alpha.items.map(shareKey).sort(), alpha.totalMatched], [['me/m7', 'me/same-id', `${a.userId}/a1`, `${a.userId}/a4`, `${b.userId}/same-id`].sort(), 5]);
  // Un cursor de sueltos de antes de la galería mixta es viejo (409).
  const old = await plain.listBeats({ userId: me.userId, query: { loose: 'true', limit: '2' } });
  await assert.rejects(q.listBeats({ userId: me.userId, query: { loose: 'true', limit: '2', cursor: old.nextCursor } }), { code: 'CURSOR_STALE', status: 409 });
  // Bandera apagada: sueltos byte a byte como siempre (solo lo mío).
  for (const query of [{ loose: 'true' }, { loose: 'true', sort: 'name', limit: '2', includeTotal: 'true' }, { loose: 'true', edge: 'last', limit: '2' }]) {
    const x = await off.listBeats({ userId: me.userId, query }); const y = await plain.listBeats({ userId: me.userId, query });
    assert.equal(JSON.stringify(x), JSON.stringify(y), JSON.stringify(query));
    assert.equal(JSON.stringify(x).includes('"owner"'), false);
  }
  await assert.rejects(q.listBeats({ userId: me.userId, query: { loose: 'true', shared: 'only' } }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'SHARED_SCOPE');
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
  // Dejar el permiso de la carpeta: a1 sigue por su permiso propio.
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
