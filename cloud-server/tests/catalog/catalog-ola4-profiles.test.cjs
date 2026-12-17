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

test('S5: el DTO público conserva la calificación, incluido cero', async () => {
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
  assert.deepEqual((await gallery.beats({ handle: profile.handle })).items.map(beat => beat.rating), [4, 0]);
  assert.equal((await gallery.beat({ handle: profile.handle, beatId: 'b1' })).beat.rating, 4);
});

test('People: public card projection, pagination and private username fallback', async () => {
  const { searchDiscoverable, loadUserCards } = require('../../catalog/social-profiles');
  const rows = [{ id: 'a', handle: 'mika', line: 'Producer', image_id: 'photo', email: 'private', profile_id: 'hidden' },
    { id: 'b', username: 'friend' }];
  const client = { query: async () => ({ rows }) };
  const page = await searchDiscoverable(client, { q: 'mi', limit: 1, excludeIds: ['self'] });
  assert.deepEqual(page, { cards: [{ userId: 'a', handle: 'mika', displayName: 'mika', line: 'Producer', avatar: { imageId: 'photo' } }], next: 'mika' });
  const cards = await loadUserCards(client, ['a', 'b']);
  assert.deepEqual(cards.get('a'), page.cards[0]);
  assert.deepEqual(cards.get('b'), { userId: 'b', handle: 'friend', displayName: 'friend', line: '', avatar: null });
});

test('ensureProfileInTx creates one open PROFILE door governed by the beat download switch', async () => {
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
  assert.deepEqual(doors, [{ uid: 'a', kind: 'PROFILE', mode: 'OPEN', rights: 'LISTEN_DOWNLOAD' }]);
});
