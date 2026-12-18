'use strict';
// Ola 2 · S6b — almacén de puertas sin base de datos: forma de los hechos que recibe decideAccess, caché de tipos y validación de las órdenes
// antes de abrir la transacción. La semántica SQL (puertas de otro dueño, token, miembros, idempotencia, versión, BGN04) se prueba contra
// PostgreSQL en catalog-doors.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadDoorKinds, createDoorStore, resolveToken, DOOR_BEATS_MAX, FACTS_MANY_MAX } = require('../../catalog/door-store.js');
const { createDoorTokens } = require('../../catalog/door-tokens.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');
const { DOOR_KINDS, decideAccess } = require('../../catalog/doors.js');

const OWNER = 'u-owner';
const HASH = 'c'.repeat(64);
const KIND_ROWS = Object.entries(DOOR_KINDS).map(([kind, k]) => ({ kind, priority: k.priority, download_overrides_beat: k.downloadOverridesBeat, scope: k.scope, restricted_only: k.restrictedOnly, needs_token: k.needsToken, requires_friend: k.requiresFriend }));

// Cliente de prueba: responde por la primera palabra significativa de la sentencia y apunta cada consulta. Un beat (beatRow) o varios
// (beatRows por id); las puertas sin beat_id son del primer beat pedido.
function fakeClient({ beatRow = { state: 'ACTIVE', profile_visible: false, downloadable: false }, beatRows = null, doorRows = [] } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('FROM access_door_kinds')) return { rows: KIND_ROWS };
      if (sql.startsWith('WITH ids')) return { rows: doorRows.map((r) => ({ beat_id: params[1][0], ...r })).filter((r) => params[1].includes(r.beat_id)) };
      if (sql.includes('FROM catalog_libraries l')) {
        if (beatRows) return { rows: params[1].filter((id) => beatRows[id]).map((id) => ({ beat_id: id, ...beatRows[id] })) };
        return { rows: beatRow ? [{ beat_id: params[1][0], ...beatRow }] : [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}
const noTx = { mutate: () => assert.fail('validation must reject before opening a transaction') };

// Transacción de prueba para createDoor: guarda las órdenes idempotentes y las puertas insertadas en memoria. `kinds` añade filas a la
// tabla de tipos (un tipo nuevo es una fila, no código).
function memoryTx(kinds = []) {
  const requests = new Map();
  const doors = [];
  const client = {
    async query(sql, params = []) {
      if (sql.includes('FROM access_door_kinds')) return { rows: [...KIND_ROWS, ...kinds] };
      if (sql.startsWith('SELECT request_hash')) return { rows: requests.has(params[1]) ? [requests.get(params[1])] : [] };
      if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: params[1].length }] };
      if (sql.startsWith('INSERT INTO access_doors(')) {
        const [, door_id, kind, mode, rights, token_hash, token_kek_version] = params;
        doors.push({ door_id, token_hash, token_kek_version });
        return { rows: [{ door_id, kind, mode, rights, state: 'ACTIVE', version: '1', token_kek_version, starts_at: null, expires_at: null, created_at: 0, revoked_at: null }] };
      }
      if (sql.startsWith('INSERT INTO access_door_members')) return { rowCount: params[2].length };
      if (sql.startsWith('SELECT b.beat_id AS')) return { rows: params[1].map(beatId => ({ beatId, name: 'Haze', bpm: '84', key: 'A' })) };
      if (sql.startsWith('INSERT INTO access_door_beats')) return { rows: [] };
      if (sql.startsWith('INSERT INTO access_door_requests')) { requests.set(params[1], { request_hash: params[2], result_json: params[3] }); return { rows: [] }; }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
  const published = [];
  const publish = async (p) => { published.push(p); return { revision: '2', eventSeqs: [] }; };
  return { requests, doors, published, mutate: (_userId, _hdr, fn) => fn({ client, uid: OWNER, ctx: { generation_id: 'g-1' }, publish }) };
}

test('loadDoorKinds maps access_door_kinds to the rows of DOOR_KINDS', async () => {
  const kinds = await loadDoorKinds(fakeClient());
  assert.ok(kinds instanceof Map);
  assert.deepEqual(Object.fromEntries(kinds), DOOR_KINDS);
});

test('loadFacts: beat and sharing defaults, door rows with the owner, kinds cached for the process; usable by decideAccess as is', async () => {
  const store = createDoorStore({ libraryTx: noTx });
  const at = new Date('2026-12-16T12:00:00Z');
  const doorRows = [
    { door_id: 'door-a', kind: 'LINK', mode: 'OPEN', rights: 'LISTEN', state: 'ACTIVE', starts_at: null, expires_at: at, friend_match: false, covers_beat: true, token_match: true, member_match: false },
    { door_id: 'door-b', kind: 'COWORK', mode: 'RESTRICTED', rights: 'LISTEN_DOWNLOAD', state: 'ACTIVE', starts_at: null, expires_at: null, friend_match: false, covers_beat: true, token_match: false, member_match: true },
  ];
  const c1 = fakeClient({ doorRows });
  const facts = await store.loadFacts(c1, { ownerId: OWNER, beatId: 'b-1', viewerId: 'u-v', doorTokenHash: HASH });
  assert.deepEqual(facts.beat, { ownerId: OWNER, state: 'ACTIVE', profileVisible: false, downloadable: false }, 'no sharing row: PRIVATE and not downloadable');
  assert.deepEqual(facts.doors, [
    { doorId: 'door-a', ownerId: OWNER, kind: 'LINK', mode: 'OPEN', rights: 'LISTEN', state: 'ACTIVE', startsAt: null, expiresAt: at, friendMatch: false, coversBeat: true, memberMatch: false, tokenMatch: true },
    { doorId: 'door-b', ownerId: OWNER, kind: 'COWORK', mode: 'RESTRICTED', rights: 'LISTEN_DOWNLOAD', state: 'ACTIVE', startsAt: null, expiresAt: null, friendMatch: false, coversBeat: true, memberMatch: true, tokenMatch: false },
  ]);
  const doorQuery = c1.queries.find((q) => q.sql.startsWith('WITH ids'));
  assert.deepEqual(doorQuery.params, [OWNER, ['b-1'], 'u-v', HASH]);
  assert.equal(decideAccess({ viewerId: 'u-v', beat: facts.beat, doors: facts.doors, kinds: facts.kinds, purpose: 'DOWNLOAD', now: at.getTime() - 1 }).allowed, false);
  facts.doors[1].friendMatch = true;
  const verdict = decideAccess({ viewerId: 'u-v', beat: facts.beat, doors: facts.doors, kinds: facts.kinds, purpose: 'DOWNLOAD', now: at.getTime() - 1 });
  assert.deepEqual([verdict.allowed, verdict.via && verdict.via.kind], [true, 'COWORK']);
  // visible in the profile (public-visibility.publicBeatSql in SQL) and downloadable; the kinds table is read once per store
  const c2 = fakeClient({ beatRow: { state: 'TRASH', profile_visible: true, downloadable: true } });
  const f2 = await store.loadFacts(c2, { ownerId: OWNER, beatId: 'b-2' });
  assert.deepEqual(f2.beat, { ownerId: OWNER, state: 'TRASH', profileVisible: true, downloadable: true });
  assert.equal(c2.queries.some((q) => q.sql.includes('FROM access_door_kinds')), false, 'kinds come from the process cache');
  assert.deepEqual(c2.queries.find((q) => q.sql.startsWith('WITH ids')).params, [OWNER, ['b-2'], null, null]);
  // no beat: no door query at all
  const c3 = fakeClient({ beatRow: null });
  assert.deepEqual((await store.loadFacts(c3, { ownerId: OWNER, beatId: 'b-x', viewerId: 'u-v' })).beat, null);
  assert.equal(c3.queries.some((q) => q.sql.startsWith('WITH ids')), false);
  // the store never receives a raw token: only a sha256 hex
  for (const bad of [{ doorTokenHash: 'raw-token-value' }, { doorTokenHash: HASH.toUpperCase() }, { viewerId: '' }, { ownerId: '' }, { beatId: undefined }]) {
    await assert.rejects(store.loadFacts(fakeClient(), { ownerId: OWNER, beatId: 'b-1', viewerId: null, doorTokenHash: null, ...bad }), TypeError);
  }
});

test('loadFactsMany: one beat query and one door query for many beats, each beat its own doors; absent or held beats null; same as loadFacts', async () => {
  const store = createDoorStore({ libraryTx: noTx });
  const door = (beat_id, door_id, kind = 'LINK') => ({ beat_id, door_id, kind, mode: 'OPEN', rights: 'LISTEN', state: 'ACTIVE', starts_at: null, expires_at: null, friend_match: false, covers_beat: true, token_match: false, member_match: false });
  const world = () => fakeClient({
    beatRows: { 'b-1': { state: 'ACTIVE', profile_visible: true, downloadable: false }, 'b-2': { state: 'ACTIVE', profile_visible: false, downloadable: true } },
    doorRows: [door('b-1', 'door-p', 'PROFILE'), door('b-2', 'door-l'), door('b-2', 'door-p', 'PROFILE')],
  });
  const c = world();
  const many = await store.loadFactsMany(c, { ownerId: OWNER, beatIds: ['b-2', 'b-1', 'b-x', 'b-2'] });
  assert.deepEqual([...many.keys()], ['b-2', 'b-1', 'b-x'], 'one entry per distinct beat, in the order asked');
  assert.deepEqual(c.queries.filter((q) => !q.sql.startsWith('SELECT kind')).map((q) => q.params[1]), [['b-2', 'b-1', 'b-x'], ['b-2', 'b-1']], 'doors only for the beats that exist');
  assert.deepEqual(many.get('b-1').doors.map((d) => d.doorId), ['door-p']);
  assert.deepEqual(many.get('b-2').doors.map((d) => d.doorId), ['door-l', 'door-p']);
  assert.deepEqual(many.get('b-x'), { beat: null, doors: [], kinds: many.get('b-1').kinds }, 'absent (or held: the SQL leaves it out) → null');
  for (const id of ['b-1', 'b-2', 'b-x']) assert.deepEqual(await store.loadFacts(world(), { ownerId: OWNER, beatId: id }), many.get(id), id);
  assert.deepEqual(decideAccess({ viewerId: null, beat: many.get('b-1').beat, doors: many.get('b-1').doors, kinds: many.get('b-1').kinds, purpose: 'LISTEN', now: 0 }).allowed, true);
  assert.deepEqual(decideAccess({ viewerId: null, beat: many.get('b-2').beat, doors: many.get('b-2').doors.filter((d) => d.kind === 'PROFILE'), kinds: many.get('b-2').kinds, purpose: 'LISTEN', now: 0 }).allowed, false);
  for (const beatIds of [[], Array.from({ length: FACTS_MANY_MAX + 1 }, (_, i) => `b-${i}`), ['b-1', ''], 'b-1']) {
    await assert.rejects(store.loadFactsMany(fakeClient(), { ownerId: OWNER, beatIds }), TypeError);
  }
});

test('createDoor: PACK and LINK belong to share-store; a token kind derives its token, keeps its hash and key version and returns it once', async () => {
  const base = { userId: OWNER, era: 'e', epoch: '1', mode: 'OPEN', rights: 'LISTEN', beatIds: ['b-1'] };
  for (const kind of ['PACK', 'LINK']) {
    await assert.rejects(createDoorStore({ libraryTx: noTx }).createDoor({ ...base, idempotencyKey: 'k-m', kind }),
      (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === 'KIND_MANAGED', kind);
  }
  const GIFT = { kind: 'GIFT', requires_friend: false, priority: 70, download_overrides_beat: false, scope: 'ITEMS', restricted_only: false, needs_token: true };
  const tx = memoryTx([GIFT]);
  const tokens = createDoorTokens({ keyring: testKeyring() });
  const store = createDoorStore({ libraryTx: tx, tokens, now: () => Date.UTC(2026, 11, 16) });
  const gift = await store.createDoor({ ...base, idempotencyKey: 'k-gift', kind: 'GIFT' });
  assert.deepEqual(tx.published, [{ events: [{ kind: 'SHARING_CHANGED', payload: { all: true } }] }], 'a door change publishes SHARING_CHANGED (no counters: the revision stays)');
  assert.equal(gift.doorToken, tokens.tokenFor({ ownerId: OWNER, doorId: gift.door.doorId }).token, 'derived, not random');
  assert.deepEqual(tx.doors[0], { door_id: gift.door.doorId, token_hash: crypto.createHash('sha256').update(gift.doorToken).digest('hex'), token_kek_version: 1 });
  assert.equal(tx.requests.get('k-gift').result_json.includes(gift.doorToken), false, 'the token is not persisted for the replay');
  const again = await store.createDoor({ ...base, idempotencyKey: 'k-gift', kind: 'GIFT' });
  assert.deepEqual([again.replay, 'doorToken' in again, again.door.doorId], [true, false, gift.door.doorId], 'a replay never brings the token back');
  assert.equal(tx.published.length, 1, 'a replay publishes nothing');
  await assert.rejects(createDoorStore({ libraryTx: memoryTx([GIFT]) }).createDoor({ ...base, idempotencyKey: 'k-y', kind: 'GIFT' }), /requires door tokens/);
  // a kind without token stores no hash and returns no token; a client-sent tokenHash is ignored
  const profile = await store.createDoor({ ...base, idempotencyKey: 'k-prof', kind: 'PROFILE', beatIds: [], tokenHash: HASH });
  assert.deepEqual(['doorToken' in profile, tx.doors.at(-1).token_hash, tx.doors.at(-1).token_kek_version], [false, null, null]);
});

test('resolveToken: hash → owner, door and kind in any state; unknown → null; never a raw token', async () => {
  const row = { owner_user_id: OWNER, door_id: 'door-a', kind: 'PACK' };
  const seen = [];
  const q = { query: async (sql, params) => { seen.push(params); return { rows: params[0] === HASH ? [row] : [] }; } };
  assert.deepEqual(await resolveToken(q, HASH), { ownerId: OWNER, doorId: 'door-a', kind: 'PACK' });
  assert.equal(await resolveToken(q, 'd'.repeat(64)), null);
  for (const bad of ['raw-token', HASH.toUpperCase(), null]) await assert.rejects(resolveToken(q, bad), TypeError);
  assert.equal(seen.length, 2);
});

test('door commands validate their input before any transaction', async () => {
  const store = createDoorStore({ libraryTx: noTx, now: () => Date.UTC(2026, 11, 16) });
  const base = { userId: OWNER, era: 'e', epoch: '1', idempotencyKey: 'k-1', kind: 'INBOX', mode: 'RESTRICTED', rights: 'LISTEN', beatIds: ['b-1'] };
  const create = [
    [{ idempotencyKey: '' }, 'IDEMPOTENCY_KEY'], [{ idempotencyKey: 'bad key' }, 'IDEMPOTENCY_KEY'], [{ kind: 'link' }, 'KIND'], [{ kind: undefined }, 'KIND'],
    [{ mode: 'PUBLIC' }, 'MODE'], [{ rights: 'DOWNLOAD' }, 'RIGHTS'], [{ beatIds: 'b-1' }, 'BEAT_IDS'], [{ beatIds: ['b-1', 'b-1'] }, 'BEAT_IDS'],
    [{ beatIds: [''] }, 'BEAT_IDS'], [{ beatIds: Array.from({ length: DOOR_BEATS_MAX + 1 }, (_, i) => `b-${i}`) }, 'BEAT_IDS'],
    [{ startsAt: 'not a date' }, 'STARTS_AT'], [{ expiresAt: {} }, 'EXPIRES_AT'], [{ expiresAt: Date.UTC(2026, 11, 15) }, 'EXPIRES_AT'],
    [{ startsAt: '2027-01-02T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z' }, 'EXPIRES_AT'],
  ];
  for (const [over, reason] of create) {
    await assert.rejects(store.createDoor({ ...base, ...over }), (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === reason, reason);
  }
  const member = { userId: OWNER, era: 'e', epoch: '1', idempotencyKey: 'k-2', doorId: 'door-0b5c6a52-8a43-4f39-9d55-2f0a6f3c1e01', memberUserId: 'u-m', expectedVersion: '1' };
  const memberCases = [
    [{ doorId: 'door-1' }, 'DOOR_ID'], [{ memberUserId: '' }, 'MEMBER_USER_ID'], [{ memberUserId: OWNER }, 'MEMBER_IS_OWNER'],
    [{ expectedVersion: '0' }, 'EXPECTED_VERSION'], [{ expectedVersion: 'W/"1"' }, 'EXPECTED_VERSION'], [{ idempotencyKey: undefined }, 'IDEMPOTENCY_KEY'],
  ];
  for (const [over, reason] of memberCases) {
    await assert.rejects(store.addMember({ ...member, ...over }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === reason, `addMember ${reason}`);
  }
  await assert.rejects(store.revokeMember({ ...member, memberUserId: '' }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'MEMBER_USER_ID');
  await assert.rejects(store.revokeDoor({ ...member, doorId: 'x' }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'DOOR_ID');
  for (const call of [store.addMember, store.revokeMember, store.revokeDoor]) {
    await assert.rejects(call({ ...member, expectedVersion: undefined }), (e) => e.code === 'PRECONDITION_REQUIRED' && e.status === 428);
  }
  assert.throws(() => createDoorStore({}), /requires the library transaction/);
});

test('INBOX: rate before write, sorted state locks before notifications, replay does not deliver twice', async () => {
  const tx = memoryTx();
  const steps = [];
  const send = require('../../catalog/inbox-send').createInboxSend({
    doorStore: createDoorStore({ libraryTx: tx }), recipientsPerSend: 10,
    limits: { consume: async action => steps.push(action) },
    lockUsers: async () => steps.push('graph'), areFriends: async (_client, _uid, id) => id !== 'other',
    inbox: {
      lockInboxes: async (_client, ids) => steps.push(ids),
      notify: async (_client, notice) => {
        steps.push(notice.userId);
        assert.equal(notice.subject.beats[0].name, 'Haze');
        assert.equal(notice.subject.rights, 'LISTEN');
        return { seq: 1 };
      },
    },
  });
  const args = { userId: OWNER, beatIds: ['b'], toUserIds: ['z', 'a'], allowDownload: false, idempotencyKey: 'send-1' };
  await assert.rejects(send({ ...args, toUserIds: Array.from({ length: 11 }, (_, i) => String(i)) }), e => e.status === 400);
  assert.deepEqual(steps, []);
  const result = await send(args);
  assert.equal(result.door.kind, 'INBOX');
  assert.equal(result.door.mode, 'RESTRICTED');
  assert.equal(result.door.rights, 'LISTEN');
  assert.equal((await send(args)).replay, true);
  assert.deepEqual(steps, ['send', 'graph', ['a', 'z'], 'a', 'z', 'send']);
  assert.equal(tx.doors.length, 1);
  await assert.rejects(send({ ...args, idempotencyKey: 'send-2', toUserIds: ['a', 'other'] }), e => e.status === 409 && e.code === 'NOT_FRIENDS');
  assert.deepEqual(steps.slice(-2), ['send', 'graph']);
});

test('Cowork needs both flags, a resolved owner plan and an explicit grant, never generic creation', async () => {
  const { createCowork } = require('../../catalog/cowork');
  const { noticeActions } = require('../../social/notification-kinds');
  assert.deepEqual(noticeActions('COWORK_INVITE', {}), ['ACCEPT', 'DECLINE']);
  const catalogConfig = { historyEnabled: true, coworkEnabled: true };
  const store = createDoorStore({ libraryTx: noTx, catalogConfig });
  await assert.rejects(store.createDoor({ kind: 'COWORK' }), e => e.detail.reason === 'KIND_MANAGED');
  for (const config of [{}, { historyEnabled: true }, { coworkEnabled: true }]) {
    assert.equal(createCowork({ catalogConfig: config }), null);
    const off = createDoorStore({ libraryTx: noTx, catalogConfig: config });
    const client = fakeClient({ doorRows: [{ kind: 'PURCHASE' }] });
    const facts = await off.loadFacts(client, { ownerId: OWNER, beatId: 'beat', viewerId: 'guest', grantId: crypto.randomUUID() });
    assert.deepEqual(facts.doors, []);
  }
  const cw = createCowork({ libraryTx: noTx, catalogConfig, resolveAccess: async () => null });
  const args = { userId: OWNER, friendId: 'guest', beatId: 'beat' };
  await assert.rejects(cw.invite(args), { code: 'PLAN_REQUIRED' });
  await assert.rejects(cw.invite({ ...args, folderId: 'folder' }), { code: 'INPUT_INVALID' });
  await assert.rejects(cw.accept({}), { code: 'PRECONDITION_REQUIRED' });
});

test('Cowork edit is bound to owner plan, grant, generation and version even with a working purchase', async () => {
  const { requireCoworkEditInTx, requirePlan } = require('../../catalog/cowork-access');
  const grantId = crypto.randomUUID();
  const door = { grantId, grantVersion: '2', generationId: 'g', doorId: 'door', ownerId: OWNER,
    kind: 'COWORK', mode: 'RESTRICTED', rights: 'LISTEN_DOWNLOAD', state: 'ACTIVE',
    memberMatch: true, friendMatch: true, coversBeat: true };
  const tx = { uid: OWNER, ctx: { generation_id: 'g' } };
  const beat = { ownerId: OWNER, state: 'ACTIVE', profileVisible: false, downloadable: false };
  const plan = await requirePlan(async () => ({ maxBeats: 20 }), OWNER);
  const check = (change, args = {}) => requireCoworkEditInTx(tx, {
    actorId: 'guest', grantId, grantVersion: '2', beatId: 'beat', plan, lockUsers: async () => {},
    doorStore: { loadFacts: async () => ({ beat, doors: [{ ...door, ...change }] }) }, ...args,
  });
  assert.deepEqual(await check({}), door);
  await assert.rejects(check({}, { plan: null }), { code: 'PLAN_REQUIRED' });
  await assert.rejects(check({}, { grantVersion: '1' }), { code: 'VERSION_CONFLICT' });
  for (const change of [{ kind: 'PURCHASE' }, { grantId: crypto.randomUUID() }, { generationId: 'old' },
    { friendMatch: false }, { memberMatch: false }, { coversBeat: false }, { state: 'REVOKED' }]) {
    await assert.rejects(check(change), { code: 'NOT_FOUND' });
  }
});
