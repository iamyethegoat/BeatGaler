'use strict';
// Ola 4 · S2 (reglas del @, entradas de perfiles) y S5 (entradas y cursores de la galería pública) sin DB: lo que se rechaza antes de abrir
// una transacción. El comportamiento con PostgreSQL está en catalog-ola4-public.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const rules = require('../../catalog/handle-rules.js');
const { createProfiles } = require('../../catalog/profiles.js');
const { createPublicGallery, LIMITS } = require('../../catalog/public-gallery.js');
const { createCursorSigner } = require('../../catalog/cursor.js');
const { publicBeatSql } = require('../../catalog/public-visibility.js');

const rejects = (p, code, reason) => assert.rejects(p, (e) => { assert.equal(e.code, code, e.message); if (reason) assert.equal(e.detail?.reason, reason); return true; });
// Una transacción que no debe abrirse: la entrada se rechaza antes.
const closedTx = { read: () => assert.fail('no transaction expected'), mutate: () => assert.fail('no transaction expected') };
const closedPool = { connect: () => assert.fail('no connection expected') };
const signer = createCursorSigner({ keys: [{ kid: 'k1', secret: crypto.randomBytes(32) }] });

test('S2: forma del @, normalización, reservadas', () => {
  for (const [raw, h] of [['purp4821', 'purp4821'], ['  @Purp_4821 ', 'purp_4821'], ['a.b_c', 'a.b_c'], ['_x_', '_x_'], ['x'.repeat(20), 'x'.repeat(20)]]) {
    assert.equal(rules.normalizeHandle(raw), h, raw);
  }
  for (const raw of ['ab', 'x'.repeat(21), '.ab', 'ab.', 'a..b', 'pu rp', 'purp#4821', 'ñandu', '@@purp', '', null, 42, 'a'.repeat(65)]) {
    assert.equal(rules.normalizeHandle(raw), null, String(raw));
  }
  for (const h of ['gallery', 'login', 'signup', 'create', 'privacy', 'terms', 'p', 'l', 'share', 'admin', 'beatgaler']) assert.equal(rules.isReserved(h), true, h);
  assert.equal(rules.isReserved('purp4821'), false);
});

test('S2: el @ real solo viene de X; el resto lleva nombre + 4 cifras', () => {
  const x = { username: 'Purp', usernameSource: 'x' };
  const google = { username: 'purp#4821', usernameSource: 'beatgaler' };
  assert.equal(rules.xHandleOf(x), 'purp');
  assert.equal(rules.xHandleOf(google), null);
  assert.equal(rules.xHandleOf({ username: 'purp#1234', usernameSource: 'x' }), null, 'X reasignado: no es un @');
  assert.equal(rules.xHandleOf({ username: 'admin', usernameSource: 'x' }), null, 'reservado');
  assert.equal(rules.handleShapeAllowed('purp', x), true);
  assert.equal(rules.handleShapeAllowed('purp', google), false);
  assert.equal(rules.handleShapeAllowed('other', x), false, 'una cuenta de X solo usa su @ de X sin cifras');
  assert.equal(rules.handleShapeAllowed('purp4821', google), true);
  assert.equal(rules.handleShapeAllowed('newname0001', x), true);
  assert.equal(rules.handleShapeAllowed('purp482', google), false);
  for (const [username, base] of [['purp#4821', 'purp'], ['Google.Name#0001', 'google.name'], ['..a..b..', 'a.b'], ['#1', 'user'], [null, 'user'], ['ñ', 'user'], ['x'.repeat(30), 'x'.repeat(16)]]) {
    assert.equal(rules.handleBase(username), base, String(username));
    assert.ok(rules.normalizeHandle(rules.withDigits(base, 7)), `${base} + cifras es un @ válido`);
  }
  assert.equal(rules.withDigits('purp', 7), 'purp0007');
});

test('S2: putMine y checkHandle rechazan la entrada antes de abrir la transacción', async () => {
  const profiles = createProfiles({ libraryTx: closedTx, doorStore: { insertDoorInTx: async () => assert.fail('no door expected') } });
  const base = { userId: 'u1', era: '1', epoch: '1', idempotencyKey: 'k1' };
  await rejects(profiles.putMine({ ...base }), 'PRECONDITION_REQUIRED');
  await rejects(profiles.putMine({ ...base, ifMatch: '"p-1"' }), 'INPUT_INVALID', 'PRECONDITION');
  await rejects(profiles.putMine({ ...base, ifMatch: 'W/"p-1"', ifNoneMatch: '*' }), 'INPUT_INVALID', 'PRECONDITION');
  await rejects(profiles.putMine({ ...base, ifNoneMatch: '*', handle: 'a..b' }), 'INPUT_INVALID', 'HANDLE_FORMAT');
  await rejects(profiles.putMine({ ...base, ifNoneMatch: '*', line: 'x'.repeat(81) }), 'INPUT_INVALID', 'LINE');
  await rejects(profiles.putMine({ ...base, ifNoneMatch: '*', line: 'a‮b' }), 'INPUT_INVALID', 'LINE');
  await rejects(profiles.putMine({ ...base, ifNoneMatch: '*', colors: ['#aabbcc', '#ddeeff', '#000000'] }), 'INPUT_INVALID', 'COLORS');
  await rejects(profiles.putMine({ ...base, ifNoneMatch: '*', colors: ['red'] }), 'INPUT_INVALID', 'COLORS');
  await rejects(profiles.putMine({ ...base, ifNoneMatch: '*', idempotencyKey: 'bad key' }), 'INPUT_INVALID', 'IDEMPOTENCY_KEY');
  await rejects(profiles.checkHandle({ userId: 'u1', handle: '.x' }), 'INPUT_INVALID', 'HANDLE_FORMAT');
  assert.throws(() => createProfiles({ libraryTx: closedTx, doorStore: {} }), /insertDoorInTx/);
});

test('S2: las 4 cifras las asigna BeatGaler y son siempre las mismas; el @ solo cambia de nombre, y el de X no cambia', () => {
  const google = { username: 'purp#4821', usernameSource: 'beatgaler' };
  const x = { username: 'Purp', usernameSource: 'x' };
  assert.equal(rules.assignedDigits('u1', 'purp#4821'), 4821, 'las de su nombre de usuario');
  assert.equal(rules.assignedDigits('u1', 'purp#0007'), 7);
  const next = rules.assignedDigits('u1', 'purp#4821', 1);
  assert.equal(rules.assignedDigits('u1', 'purp#4821', 1), next, 'las siguientes tampoco se eligen: salen de la cuenta');
  assert.equal(rules.assignedDigits('u1', 'purp', 0), rules.assignedDigits('u1', null, 0), 'sin cifras en el nombre: las de su id');
  assert.ok(next >= 0 && next < 10000);
  assert.equal(rules.handleRefusal('mika4821', google, 'purp4821'), null, 'otro nombre, mismas cifras');
  assert.equal(rules.handleRefusal('purp1234', google, 'purp4821'), 'DIGITS', 'otras cifras');
  assert.equal(rules.handleRefusal('purp48214821', google, 'purp4821'), null);
  assert.equal(rules.handleRefusal('purp', google, 'purp4821'), 'DIGITS');
  assert.equal(rules.handleRefusal('4821', google, 'purp4821'), 'DIGITS', 'hace falta un nombre delante');
  assert.equal(rules.handleRefusal('other', x, 'purp'), 'LOCKED');
  assert.equal(rules.handleRefusal('purp4821', x, 'purp'), 'LOCKED', 'ni siquiera a uno con cifras');
  assert.equal(rules.handleRefusal('purp', x, 'old4821'), null, 'conectó X después: puede pasar a su @ de X');
  assert.equal(rules.handleRefusal('new4821', x, 'old4821'), null);
  assert.equal(rules.handleRefusal('new0001', x, 'old4821'), 'DIGITS');
});

// Una cuenta sobre un cliente SQL doble: lo que profiles.js lee y escribe de `users`, `catalog_public_profiles` y `catalog_requests`.
function fakeAccount({ username, source = 'beatgaler', handle = null, taken = [] }) {
  const state = { profile: handle ? { handle, version: 1 } : null };
  const owner = () => ({ profile_id: 'pf-1', handle: state.profile.handle, line: '', colors: '', version: String(state.profile.version), change_at: null,
    x_verified: false, held: false, public_beats: 0, public_folders: 0 });
  const client = { async query(sql, args) {
    if (sql.includes('FROM catalog_requests') || sql.startsWith('INSERT INTO catalog_requests') || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('hashtext')) return { rows: args[0].map((_, i) => ({ hash: i + 1 })) };
    if (sql.includes(' AS taken')) return { rows: [{ taken: taken.includes(args[1]) }] };
    if (sql.startsWith('SELECT username, username_source FROM users')) return { rows: [{ username, username_source: source }] };
    if (sql.startsWith('SELECT handle FROM catalog_public_profiles')) return { rows: state.profile ? [{ handle: state.profile.handle }] : [] };
    if (sql.startsWith('SELECT 1 FROM catalog_public_profiles')) return { rows: state.profile ? [{}] : [] };
    if (sql.startsWith('SELECT p.handle, p.line')) return { rows: state.profile ? [{ ...owner(), cooling: false, retry_at: null }] : [] };
    if (sql.startsWith('SELECT p.profile_id')) return { rows: state.profile ? [owner()] : [] };
    if (sql.startsWith('INSERT INTO catalog_public_profiles')) { state.profile = { handle: args[2], version: 1 }; return { rows: [] }; }
    if (sql.startsWith('UPDATE catalog_public_profiles SET handle')) { state.profile = { handle: args[1], version: state.profile.version + 1 }; return { rows: [] }; }
    if (sql.startsWith('UPDATE catalog_public_profiles SET line')) return { rows: [] };
    throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
  } };
  const tx = (uid, ...rest) => rest[rest.length - 1]({ client, uid });
  const profiles = createProfiles({ libraryTx: { read: tx, mutate: tx }, doorStore: { insertDoorInTx: async () => ({ doorId: 'door-1' }) } });
  let n = 0;
  const put = (body) => profiles.putMine({ userId: 'u1', era: '1', epoch: '1', idempotencyKey: `k-${++n}`,
    ...(state.profile ? { ifMatch: `W/"p-${state.profile.version}"` } : { ifNoneMatch: '*' }), ...body });
  return { state, profiles, put, check: (handle) => profiles.checkHandle({ userId: 'u1', handle }) };
}

test('S2 (servidor): un cambio de @ conserva las 4 cifras de la cuenta; otras cifras → 400 HANDLE_DIGITS y nada cambia', async () => {
  const a = fakeAccount({ username: 'purp#4821', handle: 'purp4821' });
  await rejects(a.put({ handle: 'purp0001' }), 'INPUT_INVALID', 'HANDLE_DIGITS');
  await rejects(a.put({ handle: 'mika9999' }), 'INPUT_INVALID', 'HANDLE_DIGITS');
  await rejects(a.put({ handle: 'mika' }), 'INPUT_INVALID', 'HANDLE_DIGITS');
  await rejects(a.check('mika9999'), 'INPUT_INVALID', 'HANDLE_DIGITS');
  assert.equal(a.state.profile.handle, 'purp4821');
  assert.deepEqual(await a.check('mika4821'), { handle: 'mika4821', available: true });
  assert.deepEqual(await a.check('purp4821'), { handle: 'purp4821', available: true }, 'el suyo');
  assert.equal((await a.put({ handle: 'Mika4821' })).profile.handle, 'mika4821');
  assert.equal((await a.put({ line: 'only the line' })).profile.handle, 'mika4821');
});

test('S2 (servidor): sin perfil todavía, las cifras son las asignadas a la cuenta (las de la sugerencia) y se respetan al crearlo', async () => {
  const a = fakeAccount({ username: 'purp#4821' });
  assert.equal((await a.profiles.getMine({ userId: 'u1' })).suggestion, 'purp4821');
  assert.equal((await a.profiles.getMine({ userId: 'u1' })).suggestion, 'purp4821', 'la misma cada vez: no es al azar');
  await rejects(a.put({ handle: 'purp1234' }), 'INPUT_INVALID', 'HANDLE_DIGITS');
  await rejects(a.check('cool0001'), 'INPUT_INVALID', 'HANDLE_DIGITS');
  assert.equal(a.state.profile, null);
  assert.equal((await a.put({ handle: 'mika4821' })).profile.handle, 'mika4821');
  // «purp4821» ya es de otro: se le asignan las siguientes de su cuenta, y son esas las que valen.
  const b = fakeAccount({ username: 'purp#4821', taken: ['purp4821'] });
  const { suggestion } = await b.profiles.getMine({ userId: 'u1' });
  assert.equal(suggestion, rules.withDigits('purp', rules.assignedDigits('u1', 'purp#4821', 1)));
  await rejects(b.put({ handle: 'mika4821' }), 'INPUT_INVALID', 'HANDLE_DIGITS');
  assert.equal((await b.put({ handle: `mika${suggestion.slice(-4)}` })).profile.handle, `mika${suggestion.slice(-4)}`);
  assert.equal((await fakeAccount({ username: 'purp#4821' }).put({})).profile.handle, 'purp4821', 'sin pedir @: el asignado');
});

test('S2 (servidor): el @ que es el usuario de X no se cambia (400 HANDLE_LOCKED), con perfil o sin él', async () => {
  const x = fakeAccount({ username: 'Purp', source: 'x', handle: 'purp' });
  await rejects(x.put({ handle: 'other' }), 'INPUT_INVALID', 'HANDLE_LOCKED');
  await rejects(x.put({ handle: 'purp4821' }), 'INPUT_INVALID', 'HANDLE_LOCKED');
  await rejects(x.check('mika4821'), 'INPUT_INVALID', 'HANDLE_LOCKED');
  assert.equal(x.state.profile.handle, 'purp');
  assert.equal((await x.put({ handle: 'purp', line: 'hi' })).profile.handle, 'purp', 'el mismo @ no es un cambio');
  const fresh = fakeAccount({ username: 'Purp', source: 'x' });
  await rejects(fresh.put({ handle: 'mika4821' }), 'INPUT_INVALID', 'HANDLE_LOCKED');
  assert.equal((await fresh.put({ handle: 'purp' })).profile.handle, 'purp');
  // Conectó X con el perfil ya hecho: puede pasar a su @ de X, o cambiar de nombre con sus cifras.
  const later = fakeAccount({ username: 'Purp', source: 'x', handle: 'old4821' });
  await rejects(later.put({ handle: 'new0001' }), 'INPUT_INVALID', 'HANDLE_DIGITS');
  assert.equal((await later.put({ handle: 'purp' })).profile.handle, 'purp');
  await rejects(later.put({ handle: 'old4821' }), 'INPUT_INVALID', 'HANDLE_LOCKED');
});

test('S5: límites, tag, ids y acceso en lote se validan antes de abrir nada', async () => {
  const g = createPublicGallery({ pool: closedPool, libraryTx: closedTx, sharedMedia: { issueSharedAccessMany: () => assert.fail('no access expected') }, cursorSigner: signer });
  await rejects(g.beats({ handle: 'purp4821', limit: LIMITS.PAGE_MAX + 1 }), 'INPUT_INVALID', 'LIMIT');
  await rejects(g.beats({ handle: 'purp4821', limit: '0' }), 'INPUT_INVALID', 'LIMIT');
  await rejects(g.beats({ handle: 'purp4821', tag: 'x'.repeat(41) }), 'INPUT_INVALID', 'TAG');
  await rejects(g.folderBeats({ handle: 'purp4821', folderId: 'usr_1' }), 'INPUT_INVALID', 'FOLDER');
  await rejects(g.beat({ handle: 'purp4821', beatId: 'x'.repeat(257) }), 'INPUT_INVALID', 'BEAT_ID');
  const item = (beatId, slotKey = 'ARTWORK') => ({ beatId, slotKey });
  for (const items of [[], Array.from({ length: 49 }, (_, i) => item(`b${i}`)), [item('b1', 'PROJECT')], [item('b1'), item('b1')],
    [item('b1', 'MASTER'), item('b2', 'MASTER'), item('b3', 'MASTER')], [{ beatId: '', slotKey: 'MASTER' }]]) {
    await rejects(g.access({ handle: 'purp4821', items }), 'INPUT_INVALID', 'ITEMS');
  }
  // @ mal formado o reservado: el mismo 404 que cualquier otra negativa, sin consultar nada.
  for (const handle of ['a..b', 'gallery', '@login', null]) await rejects(g.profile({ handle }), 'NOT_FOUND');
});

test('S5: un cursor manipulado, de otra clave o de otro tipo → 400 antes de abrir nada', async () => {
  const g = createPublicGallery({ pool: closedPool, libraryTx: closedTx, sharedMedia: { issueSharedAccessMany: () => [] }, cursorSigner: signer });
  const good = signer.sign({ kind: 'pub-beats', p: `pf-${crypto.randomUUID()}`, limit: 60, b: ['2026-12-16T10:00:00.123456Z', 'b1'] });
  const [body, mac] = good.split('.');
  const forged = Buffer.from(Buffer.from(body, 'base64url').toString('utf8').replace('b1', 'b2')).toString('base64url');
  await rejects(g.beats({ handle: 'purp4821', cursor: `${forged}.${mac}` }), 'CURSOR_INVALID');
  const other = createCursorSigner({ keys: [{ kid: 'k1', secret: crypto.randomBytes(32) }] });
  await rejects(g.beats({ handle: 'purp4821', cursor: other.sign({ kind: 'pub-beats', p: 'pf-x', limit: 60, b: ['2026-12-16T10:00:00.123456Z', 'b1'] }) }), 'CURSOR_INVALID');
  await rejects(g.folderBeats({ handle: 'purp4821', folderId: `fo-${crypto.randomUUID()}`, cursor: good }), 'CURSOR_INVALID');
  await rejects(g.beats({ handle: 'purp4821', cursor: signer.sign({ kind: 'pub-beats', p: 'pf-x', limit: 60, b: ['ayer', 'b1'] }) }), 'CURSOR_INVALID');
  await rejects(g.beats({ handle: 'purp4821', cursor: signer.sign({ kind: 'beats', tenantId: 'u1' }) }), 'CURSOR_INVALID');
});

test('S5: el predicado solo admite alias simples (ningún llamador puede inyectar SQL por un alias)', () => {
  assert.match(publicBeatSql('b', 's'), /s\.privacy = 'PUBLIC'/);
  for (const bad of ['b; DROP TABLE x', 'pv_b', 'B', '']) assert.throws(() => publicBeatSql(bad, 's'), /invalid SQL alias/);
});

test('S5: el DTO público nunca lleva estrellas (son personales), aunque el beat las tenga', async () => {
  const profile = { user_id: 'owner', profile_id: 'profile', handle: 'purp4821' };
  const source = { name: 'Beat', published_key: '2026-12-16T10:00:00.123456Z' };
  const beats = [{ ...source, beat_id: 'b1', rating: 4 }, { ...source, beat_id: 'b2', rating: 0 }];
  const pool = { connect: async () => ({
    query: async sql => ({ rows: sql.startsWith('SELECT p.user_id') ? [profile] : [] }),
    release() {},
  }) };
  const libraryTx = { read: async (uid, callback) => callback({ uid, client: { query: async (sql, params) => ({
    rows: sql.startsWith('SELECT p.profile_id') ? [profile] : params.length === 2 ? beats.filter(beat => beat.beat_id === params[1]) : beats,
  }) } }) };
  const gallery = createPublicGallery({ pool, libraryTx, sharedMedia: { issueSharedAccessMany: () => [] }, cursorSigner: signer });
  assert.deepEqual((await gallery.beats({ handle: profile.handle })).items.map(beat => 'rating' in beat), [false, false]);
  assert.equal('rating' in (await gallery.beat({ handle: profile.handle, beatId: 'b1' })).beat, false);
});

test('S5: la página pública dice el plan del dueño (solo su nombre y si es beta tester), y nada de pagos', async () => {
  const { publicPlanTag } = require('../../access-runtime.js');
  const db = (subscription, grants) => ({ query: async (sql) => ({ rows: sql.includes('billing_subscription_state') ? (subscription ? [subscription] : []) : grants }) });
  assert.deepEqual(await publicPlanTag(db(null, []), 'u1'), { label: null, betaTester: false }, 'Free no se dice');
  const now = Date.parse('2027-01-15T00:00:00Z');
  const grant = { id: 'g1', user_id: 'u1', plan_id: 'paid_entry', source: 'beta_tester', source_key: 'k', starts_at: new Date('2026-12-01T00:00:00Z'), expires_at: new Date('2027-03-31T23:59:59Z'), revoked_at: null };
  const tester = await publicPlanTag(db(null, [grant]), 'u1', () => now);
  assert.deepEqual(Object.keys(tester), ['label', 'betaTester']);
  assert.equal(tester.betaTester, true);
  assert.equal(tester.label, 'Producer');
  assert.equal((await publicPlanTag(db(null, [grant]), 'u1', () => Date.parse('2027-05-01T00:00:00Z'))).betaTester, false, 'acabada la beta ya no lo es');

  const profile = { user_id: 'owner', profile_id: 'profile', handle: 'purp4821', line: '', colors: '', public_beats: 0, public_folders: 0 };
  const pool = { connect: async () => ({ query: async () => ({ rows: [profile] }), release() {} }) };
  const libraryTx = { read: async (uid, callback) => callback({ uid, client: { query: async () => ({ rows: [profile] }) } }) };
  const base = { pool, libraryTx, sharedMedia: { issueSharedAccessMany: () => [] }, cursorSigner: signer };
  const asked = [];
  const withPlan = createPublicGallery({ ...base, planTagOf: async (uid) => { asked.push(uid); return { label: 'Producer', betaTester: true }; } });
  const seen = await withPlan.profile({ handle: 'purp4821' });
  assert.deepEqual(seen.profile.plan, { label: 'Producer', betaTester: true });
  assert.deepEqual(asked, ['owner']);
  assert.deepEqual(Object.keys(seen).sort(), ['profile', 'viewer'], 'el id del dueño no sale');
  assert.equal('plan' in (await createPublicGallery(base).profile({ handle: 'purp4821' })).profile, false);
});

test('People: public card projection, pagination and private username fallback', async () => {
  const { searchDiscoverable, loadUserCards } = require('../../catalog/social-profiles');
  const rows = [{ id: 'a', handle: 'mika', line: 'Producer', email: 'private', profile_id: 'hidden' },
    { id: 'b', username: 'friend' }];
  const client = { query: async () => ({ rows }) };
  const page = await searchDiscoverable(client, { q: 'mi', limit: 1, excludeIds: ['self'] });
  assert.deepEqual(page, { cards: [{ userId: 'a', handle: 'mika', displayName: 'mika', line: 'Producer' }], next: 'mika' });
  const cards = await loadUserCards(client, ['a', 'b']);
  assert.deepEqual(cards.get('a'), page.cards[0]);
  assert.deepEqual(cards.get('b'), { userId: 'b', handle: 'friend', displayName: 'friend', line: '' });
});

test('ensureProfileInTx creates one open PROFILE door', async () => {
  const { ensureProfileInTx } = require('../../catalog/profiles');
  const doors = [];
  let profile;
  const client = { async query(sql, args) {
    if (sql.includes('hashtext')) return { rows: [{ hash: 1 }] };
    if (sql.includes(' AS taken')) return { rows: [{ taken: false }] };
    if (sql.startsWith('INSERT INTO catalog_public_profiles')) {
      profile = { profile_id: args[1], handle: args[2], profile_door_id: args[3] };
    }
    return { rows: profile ? [profile] : [] };
  } };
  const insertDoorInTx = async (_client, uid, spec) => {
    doors.push({ uid, ...spec });
    return { doorId: 'door-1' };
  };
  const ensure = () => ensureProfileInTx(client, { uid: 'a', handle: 'mika1234', insertDoorInTx });
  assert.equal((await ensure()).created, true);
  assert.equal(profile.profile_door_id, 'door-1');
  assert.equal((await ensure()).created, false);
  assert.deepEqual(doors, [{ uid: 'a', kind: 'PROFILE', mode: 'OPEN' }]);
});
