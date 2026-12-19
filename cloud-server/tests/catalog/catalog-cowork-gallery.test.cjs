'use strict';
// Ola 6 · galería mixta con pool falso (sin red ni DB): parseo de shared, bandera apagada sin rastro de Cowork, cursores, plan del dueño,
// fichas sin datos privados y el operador de la rama propia. Lo que hace la SQL lo mide catalog-cowork-gallery.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const queries = require('../../catalog/queries.js');
const authority = require('../../catalog/authority.js');
const gallery = require('../../catalog/cowork-gallery.js');

const KEYS = [{ kid: 'k1', secret: crypto.randomBytes(32) }];
const ON = Object.freeze({ historyEnabled: true, coworkEnabled: true });
const LIB = { user_id: 'u1', vault_id: 'v1', authority: 'POSTGRES', migration_state: 'IDLE', authority_era: 'era-1', authority_epoch: '1', revision: '5', active_generation_id: 'native-g',
  active_count: '2', trash_count: '0', purging_count: '0', pending_count: '0', restore_hold: true, cleanup_enabled: false };
const OWN = (i) => ({ id: `b${i}`, version: '1', state: 'ACTIVE', name: `Beat ${i}`, bpm: '120', key: 'Cm', rating: 5, color: null, color2: null, has_artwork: false, manual_rank: String(i),
  tags: ['Trap'], files: [], k0: '250', k1: String(i), k2: `b${i}`, ko: 'u1' });
const SHARED = (i) => ({ ...OWN(i), id: `s${i}`, rating: 4, shared: true, visibility: 'PUBLIC', k0: '255', k2: `s${i}`, ko: 'u9', grant_id: 'g-1', grant_version: '2', owner_era: 'era-9',
  owner_epoch: '3', owner_card: { userId: 'u9', handle: 'nine', displayName: 'nine' } });

function fakePool({ owners = [], rows = [], sharedCount = '0' } = {}) {
  const statements = [];
  const client = {
    async query(sql, params) {
      const text = String(sql); statements.push({ sql: text, params: params || [] });
      if (/FROM control_plane_flush_quarantine WHERE user_id = \$1/.test(text)) return { rows: [] };
      if (/FROM catalog_libraries l WHERE/.test(text)) return { rows: [LIB] };
      if (/FROM catalog_native_activation/.test(text)) return { rows: [{ environment_id: 'lab', run_id: 'r', transport_bot_ids: '["Bot20"]', direct_token_exposure: 'FRESH_BOTS', activated_at: new Date() }] };
      if (/SELECT DISTINCT user_id FROM catalog_cowork/.test(text)) return { rows: owners.map((user_id) => ({ user_id })) };
      if (/^SELECT count\(\*\)::text AS n FROM \(SELECT DISTINCT ON/.test(text)) return { rows: [{ n: sharedCount }] };
      if (/^WITH sh AS MATERIALIZED[\s\S]*shared_total/.test(text)) return { rows: (rows.length ? rows : [{ id: null }]).map((r) => ({ ...r, shared_total: sharedCount })) };
      if (/FROM catalog_beats b/.test(text)) return { rows };
      if (/count\(\*\)::text AS n FROM (catalog_facets|merged)/.test(text)) return { rows: [{ n: '0' }] };
      return { rows: [] };
    },
    release() {},
  };
  return { statements, client, connect: async () => client, query: client.query };
}
const lastList = (pool) => pool.statements.filter((s) => /FROM catalog_beats b WHERE|pick AS/.test(s.sql)).at(-1);
const make = (pool, opts = {}) => queries.createCatalogQueries({ pool, authority: authority.createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' }),
  cursorKeys: KEYS, ...opts });

test('parseListRequest: shared solo existe con Cowork; sin él, la petición y su hash son los de siempre', () => {
  const plain = queries.parseListRequest({ shared: 'only', q: 'x' });
  assert.equal(JSON.stringify(plain), JSON.stringify(queries.parseListRequest({ q: 'x' })), 'sin Cowork se ignora como cualquier parámetro desconocido');
  const on = queries.parseListRequest({ q: 'x' }, { cowork: true });
  assert.deepEqual([on.mix, on.shared, on.filterHash], [true, undefined, plain.filterHash], 'sin shared, el mismo hash de filtros');
  const only = queries.parseListRequest({ q: 'x', shared: 'only' }, { cowork: true });
  assert.deepEqual([only.mix, only.shared], [true, 'only']);
  assert.notEqual(only.filterHash, on.filterHash, 'shared=only liga el cursor');
  for (const q of [{ state: 'TRASH' }, { visibility: 'PRIVATE' }, { folder: `fo-${crypto.randomUUID()}` }]) {
    assert.equal(queries.parseListRequest(q, { cowork: true }).mix, false, JSON.stringify(q));
    assert.throws(() => queries.parseListRequest({ ...q, shared: 'only' }, { cowork: true }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'SHARED_SCOPE');
  }
  // Sueltos (la galería por defecto con carpetas) también mezcla: lo compartido no está en ninguna carpeta mía. shared=only, sin loose.
  const loose = queries.parseListRequest({ loose: 'true' }, { cowork: true });
  assert.deepEqual([loose.mix, loose.loose, loose.filterHash], [true, true, queries.parseListRequest({ loose: 'true' }).filterHash]);
  assert.throws(() => queries.parseListRequest({ loose: 'true', shared: 'only' }, { cowork: true }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'SHARED_SCOPE');
  assert.throws(() => queries.parseListRequest({ shared: 'ONLY' }, { cowork: true }), (e) => e.detail.reason === 'ENUM');
  assert.throws(() => queries.parseListRequest({ shared: ['only', 'only'] }, { cowork: true }), (e) => e.detail.reason === 'REPEATED_SCALAR');
});

test('bandera apagada (o sin resolveAccess): mismas sentencias y mismo cable que sin configuración; nada nombra Cowork', async () => {
  const run = async (opts) => {
    const pool = fakePool({ owners: ['u9'], rows: [OWN(1)] });
    const q = make(pool, opts);
    const list = await q.listBeats({ userId: 'u1', query: { shared: 'only', limit: '1' } });
    const loose = await q.listBeats({ userId: 'u1', query: { loose: 'true', limit: '1' } });
    const facets = await q.listFacets({ userId: 'u1' });
    return { wire: JSON.stringify([list, loose, facets]), sql: pool.statements.map((s) => s.sql) };
  };
  const base = await run({});
  for (const opts of [{ catalogConfig: { ...ON, coworkEnabled: false }, resolveAccess: async () => ({}) }, { catalogConfig: ON }]) {
    const other = await run(opts);
    assert.deepEqual(other.sql, base.sql);
    assert.equal(other.wire.replace(/"(next|previous|resume)Cursor":"[^"]+"/g, ''), base.wire.replace(/"(next|previous|resume)Cursor":"[^"]+"/g, ''));
    assert.equal(other.sql.some((s) => /catalog_cowork|pick/.test(s)), false);
  }
  assert.equal(/"owner"|"grant"|totalShared|sharedFacet/.test(base.wire), false);
});

test('Cowork sin permisos: la rama propia de siempre con el dueño en la tupla; owner/grant null; SHARED = 0; cursor sin mix → 409', async () => {
  const pool = fakePool({ owners: [], rows: [OWN(1), OWN(2)] });
  const q = make(pool, { catalogConfig: ON, resolveAccess: async () => ({}) });
  const page = await q.listBeats({ userId: 'u1', query: { limit: '1' } });
  assert.deepEqual([page.items[0].owner, page.items[0].grant, page.totalShared, page.totalMatched, page.totalLibrary], [null, null, 0, 2, 2]);
  const list = pool.statements.find((s) => /FROM catalog_beats b WHERE/.test(s.sql) && /LIMIT 2/.test(s.sql));
  assert.match(list.sql, /b\.user_id AS ko FROM catalog_beats b WHERE b\.user_id = \$1/);
  assert.equal(/catalog_cowork|pick/.test(list.sql), false, 'sin dueños no hay rama compartida');
  const payload = JSON.parse(Buffer.from(page.nextCursor.split('.')[0], 'base64url').toString('utf8'));
  assert.deepEqual([payload.mix, payload.boundary.tuple], [true, ['250', '1', 'b1', 'u1']]);
  // El cursor siguiente compara la tupla sola con el operador ajustado al dueño constante.
  await q.listBeats({ userId: 'u1', query: { limit: '1', cursor: page.nextCursor } });
  assert.match(lastList(pool).sql, /ROW\(\(255 - b\.rating_display\), b\.manual_rank, b\.beat_id COLLATE "C"\) > ROW\(/);
  const plain = make(fakePool({ rows: [OWN(1), OWN(2)] }));
  const old = await plain.listBeats({ userId: 'u1', query: { limit: '1' } });
  await assert.rejects(q.listBeats({ userId: 'u1', query: { limit: '1', cursor: old.nextCursor } }), { code: 'CURSOR_STALE', status: 409 });
  await assert.rejects(plain.listBeats({ userId: 'u1', query: { limit: '1', cursor: page.nextCursor } }), { code: 'CURSOR_STALE', status: 409 });
  const facets = await q.listFacets({ userId: 'u1' });
  assert.deepEqual(facets.sharedFacet, { key: 'SHARED', label: 'Shared', count: 0, fixed: true });
  assert.equal((await q.listFacets({ userId: 'u1', query: { scope: 'TRASH' } })).sharedFacet, null);
});

test('Cowork con permisos: unión por keyset, fila compartida decorada sin puntuación ni punto del dueño; solo dueños con plan', async () => {
  const seen = [];
  const resolveAccess = async (id) => { seen.push(id); if (id === 'u8') throw new Error('plan lookup failed'); return id === 'u9' ? {} : null; };
  const pool = fakePool({ owners: ['u7', 'u8', 'u9'], rows: [OWN(1), SHARED(2)], sharedCount: '1' });
  const q = make(pool, { catalogConfig: ON, resolveAccess });
  const page = await q.listBeats({ userId: 'u1', query: { limit: '5' } });
  assert.deepEqual(seen.sort(), ['u7', 'u8', 'u9']);
  const union = pool.statements.find((s) => /pick AS/.test(s.sql));
  assert.ok(union.params.some((p) => Array.isArray(p) && p.length === 1 && p[0] === 'u9'), 'sin plan (o sin poder resolverlo) no entra');
  assert.match(union.sql, /UNION ALL/);
  assert.match(union.sql, /c\.guest_id=\$1 AND c\.state='ACTIVE' AND c\.user_id=ANY\(\$4::text\[\]\)/);
  assert.match(union.sql, /255::int AS s0/, 'lo compartido ordena como sin puntuar');
  assert.deepEqual([page.totalShared, page.totalMatched], [1, 3]);
  const [own, shared] = page.items;
  assert.deepEqual([own.owner, own.grant, own.rating], [null, null, 5]);
  assert.deepEqual({ rating: shared.rating, shared: shared.shared, copy: shared.copy, owner: shared.owner, grant: shared.grant, visibility: shared.visibility },
    { rating: null, shared: false, copy: null, owner: { userId: 'u9', handle: 'nine', displayName: 'nine' }, grant: { grantId: 'g-1', grantVersion: '2', era: 'era-9', epoch: '3' }, visibility: 'PUBLIC' });
  // shared=only: sin la rama propia ni sus parámetros ($2/$3 sin nombrar romperían el tipado de PostgreSQL).
  await q.listBeats({ userId: 'u1', query: { shared: 'only' } });
  const only = lastList(pool);
  assert.equal(/b\.generation_id = \$2/.test(only.sql), false);
  assert.equal(only.params.length, 2);
  // Las facetas suman lo compartido.
  await q.listFacets({ userId: 'u1' });
  assert.ok(pool.statements.some((s) => /WITH sh AS[\s\S]*FROM merged f/.test(s.sql)));
});

test('sueltos (loose=true, la galería por defecto con carpetas) también mezcla: loose filtra mi rama, nunca la compartida', async () => {
  const pool = fakePool({ owners: ['u9'], rows: [OWN(1), SHARED(2)], sharedCount: '1' });
  const q = make(pool, { catalogConfig: ON, resolveAccess: async () => ({}) });
  const page = await q.listBeats({ userId: 'u1', query: { loose: 'true', limit: '5' } });
  const union = lastList(pool);
  const pick = union.sql.slice(union.sql.indexOf('pick AS ('));
  const ownBranch = pick.slice(0, pick.indexOf('FROM sh b'));
  const sharedBranch = pick.slice(pick.indexOf('FROM sh b'), pick.indexOf(' LIMIT ', pick.indexOf('FROM sh b')));
  assert.match(ownBranch, /NOT EXISTS \(SELECT 1 FROM catalog_beat_sharing s WHERE s\.owner_user_id = b\.user_id AND s\.beat_id = b\.beat_id AND s\.folder_id IS NOT NULL\)/);
  assert.equal(/catalog_beat_sharing/.test(sharedBranch), false, 'lo compartido no está en ninguna carpeta mía');
  assert.deepEqual(page.items.map((i) => [i.id, i.owner?.userId ?? null]), [['b1', null], ['s2', 'u9']]);
  // Sueltos es un filtro de lo mío: sin includeTotal no hay total (como sin Cowork); con él, mis sueltos contados más lo compartido.
  assert.deepEqual([page.totalShared, page.totalMatched], [1, null]);
  const payload = JSON.parse(Buffer.from(page.resumeCursor.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(payload.mix, true);
  const counted = await q.listBeats({ userId: 'u1', query: { loose: 'true', includeTotal: 'true' } });
  const ownCount = pool.statements.filter((s) => /^SELECT count\(\*\)::text AS n FROM catalog_beats b WHERE/.test(s.sql)).at(-1);
  assert.match(ownCount.sql, /s\.folder_id IS NOT NULL/);
  assert.equal(pool.statements.some((s) => /^WITH sh AS MATERIALIZED[\s\S]*SELECT count\(\*\)::text AS n FROM sh b/.test(s.sql)), false, 'sin q ni tags, lo compartido ya está contado');
  assert.equal(counted.totalShared, 1);
});

test('ownOperator: (tupla, yo) frente a (frontera, dueño) con el dueño constante', () => {
  // La regla se comprueba contra la comparación de filas completa en las ocho combinaciones.
  const cmp = (a, b) => Math.sign(Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const after of [true, false]) for (const inclusive of [true, false]) for (const [uid, bo] of [['u1', 'u0'], ['u1', 'u1'], ['u1', 'u2']]) {
    for (const t of [-1, 0, 1]) { // tupla frente a la frontera
      const full = t !== 0 ? (after ? t > 0 : t < 0) : (after ? (inclusive ? cmp(uid, bo) >= 0 : cmp(uid, bo) > 0) : (inclusive ? cmp(uid, bo) <= 0 : cmp(uid, bo) < 0));
      const op = queries.ownOperator(after, inclusive, uid, bo);
      const reduced = { '>': t > 0, '>=': t >= 0, '<': t < 0, '<=': t <= 0 }[op];
      assert.equal(reduced, full, JSON.stringify({ after, inclusive, uid, bo, t, op }));
    }
  }
});

test('cowork-gallery: la ficha del dueño solo lleva datos públicos; decorate deja lo mío intacto', () => {
  assert.equal(/email|line|colors/.test(gallery.OWNER_CARD_SQL), false);
  const mine = { id: 'b1', rating: 3 };
  assert.deepEqual(gallery.decorate(mine, {}), { id: 'b1', rating: 3, owner: null, grant: null });
});
