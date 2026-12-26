'use strict';
// Almacén de puertas sin base de datos: forma de los hechos que recibe decideAccess, caché de tipos y validación de las órdenes
// antes de abrir la transacción. La semántica SQL (puertas de otro dueño, token, miembros, idempotencia, versión, BGN04) se prueba contra
// PostgreSQL en catalog-doors.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { plainSql } = require('../helpers/plain-sql.cjs');
const { loadDoorKinds, createDoorStore, resolveToken, DOOR_BEATS_MAX, FACTS_MANY_MAX } = require('../../catalog/door-store.js');
const { createDoorTokens } = require('../../catalog/door-tokens.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');
const { DOOR_KINDS, decideAccess } = require('../../catalog/doors.js');

const OWNER = 'u-owner';
const HASH = 'c'.repeat(64);
const KIND_ROWS = Object.entries(DOOR_KINDS).map(([kind, k]) => ({ kind, priority: k.priority, scope: k.scope, restricted_only: k.restrictedOnly, needs_token: k.needsToken, requires_friend: k.requiresFriend, grants_all_files: k.grantsAllFiles }));

// Cliente de prueba: responde por la primera palabra significativa de la sentencia y apunta cada consulta. Un beat (beatRow) o varios
// (beatRows por id); las puertas sin beat_id son del primer beat pedido.
function fakeClient({ beatRow = { state: 'ACTIVE', profile_visible: false }, beatRows = null, doorRows = [] } = {}) {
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
        const [, door_id, kind, mode, token_hash, token_kek_version] = params;
        doors.push({ door_id, token_hash, token_kek_version });
        return { rows: [{ door_id, kind, mode, state: 'ACTIVE', version: '1', token_kek_version, starts_at: null, expires_at: null, created_at: 0, revoked_at: null }] };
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
    { door_id: 'door-a', kind: 'LINK', mode: 'OPEN', state: 'ACTIVE', starts_at: null, expires_at: at, friend_match: false, covers_beat: true, token_match: true, member_match: false },
    { door_id: 'door-b', kind: 'COWORK', mode: 'RESTRICTED', state: 'ACTIVE', starts_at: null, expires_at: null, friend_match: false, covers_beat: true, token_match: false, member_match: true },
  ];
  const c1 = fakeClient({ doorRows });
  const facts = await store.loadFacts(c1, { ownerId: OWNER, beatId: 'b-1', viewerId: 'u-v', doorTokenHash: HASH });
  assert.deepEqual(facts.beat, { ownerId: OWNER, state: 'ACTIVE', profileVisible: false }, 'no sharing row: PRIVATE');
  assert.deepEqual(facts.doors, [
    { doorId: 'door-a', ownerId: OWNER, kind: 'LINK', mode: 'OPEN', state: 'ACTIVE', startsAt: null, expiresAt: at, friendMatch: false, coversBeat: true, memberMatch: false, tokenMatch: true },
    { doorId: 'door-b', ownerId: OWNER, kind: 'COWORK', mode: 'RESTRICTED', state: 'ACTIVE', startsAt: null, expiresAt: null, friendMatch: false, coversBeat: true, memberMatch: true, tokenMatch: false },
  ]);
  const doorQuery = c1.queries.find((q) => q.sql.startsWith('WITH ids'));
  assert.deepEqual(doorQuery.params, [OWNER, ['b-1'], 'u-v', HASH]);
  assert.equal(decideAccess({ viewerId: 'u-v', beat: facts.beat, doors: [facts.doors[1]], kinds: facts.kinds, now: at.getTime() - 1 }).allowed, false, 'cowork without a friendship');
  facts.doors[1].friendMatch = true;
  const verdict = decideAccess({ viewerId: 'u-v', beat: facts.beat, doors: facts.doors, kinds: facts.kinds, now: at.getTime() - 1 });
  assert.deepEqual([verdict.allowed, verdict.via && verdict.via.kind], [true, 'COWORK']);
  // visible in the profile (public-visibility.publicBeatSql in SQL); the kinds table is read once per store
  const c2 = fakeClient({ beatRow: { state: 'TRASH', profile_visible: true } });
  const f2 = await store.loadFacts(c2, { ownerId: OWNER, beatId: 'b-2' });
  assert.deepEqual(f2.beat, { ownerId: OWNER, state: 'TRASH', profileVisible: true });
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
  const door = (beat_id, door_id, kind = 'LINK') => ({ beat_id, door_id, kind, mode: 'OPEN', state: 'ACTIVE', starts_at: null, expires_at: null, friend_match: false, covers_beat: true, token_match: false, member_match: false });
  const world = () => fakeClient({
    beatRows: { 'b-1': { state: 'ACTIVE', profile_visible: true }, 'b-2': { state: 'ACTIVE', profile_visible: false } },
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
  assert.deepEqual(decideAccess({ viewerId: null, beat: many.get('b-1').beat, doors: many.get('b-1').doors, kinds: many.get('b-1').kinds, now: 0 }).allowed, true);
  assert.deepEqual(decideAccess({ viewerId: null, beat: many.get('b-2').beat, doors: many.get('b-2').doors.filter((d) => d.kind === 'PROFILE'), kinds: many.get('b-2').kinds, now: 0 }).allowed, false);
  for (const beatIds of [[], Array.from({ length: FACTS_MANY_MAX + 1 }, (_, i) => `b-${i}`), ['b-1', ''], 'b-1']) {
    await assert.rejects(store.loadFactsMany(fakeClient(), { ownerId: OWNER, beatIds }), TypeError);
  }
});

test('createDoor: PACK and LINK belong to share-store; a token kind derives its token, keeps its hash and key version and returns it once', async () => {
  const base = { userId: OWNER, era: 'e', epoch: '1', mode: 'OPEN', beatIds: ['b-1'] };
  for (const kind of ['PACK', 'LINK']) {
    await assert.rejects(createDoorStore({ libraryTx: noTx }).createDoor({ ...base, idempotencyKey: 'k-m', kind }),
      (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === 'KIND_MANAGED', kind);
  }
  const GIFT = { kind: 'GIFT', requires_friend: false, priority: 70, scope: 'ITEMS', restricted_only: false, needs_token: true };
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
  const base = { userId: OWNER, era: 'e', epoch: '1', idempotencyKey: 'k-1', kind: 'INBOX', mode: 'RESTRICTED', beatIds: ['b-1'] };
  const create = [
    [{ idempotencyKey: '' }, 'IDEMPOTENCY_KEY'], [{ idempotencyKey: 'bad key' }, 'IDEMPOTENCY_KEY'], [{ kind: 'link' }, 'KIND'], [{ kind: undefined }, 'KIND'],
    [{ mode: 'PUBLIC' }, 'MODE'], [{ beatIds: 'b-1' }, 'BEAT_IDS'], [{ beatIds: ['b-1', 'b-1'] }, 'BEAT_IDS'],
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
        return { seq: 1 };
      },
    },
  });
  const args = { userId: OWNER, beatIds: ['b'], toUserIds: ['z', 'a'], idempotencyKey: 'send-1' };
  await assert.rejects(send({ ...args, toUserIds: Array.from({ length: 11 }, (_, i) => String(i)) }), e => e.status === 400);
  assert.deepEqual(steps, []);
  const result = await send(args);
  assert.equal(result.door.kind, 'INBOX');
  assert.equal(result.door.mode, 'RESTRICTED');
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
  const args = { userId: OWNER, friendId: 'guest', folderId: 'folder' };
  await assert.rejects(cw.invite(args), { code: 'PLAN_REQUIRED' });
  await assert.rejects(cw.invite({ ...args, beatId: 'beat' }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'COWORK_TARGET');
  // Decisión del propietario (2026-12-19): solo carpetas. Un beat suelto se rechaza antes de mirar el plan o abrir una transacción.
  for (const order of [cw.invite({ userId: OWNER, friendId: 'guest', beatId: 'beat' }), cw.inviteLink({ userId: OWNER, beatId: 'beat' })]) {
    await assert.rejects(order, (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === 'SCOPE_FOLDER_ONLY');
  }
  await assert.rejects(cw.accept({}), { code: 'PRECONDITION_REQUIRED' });
});

test('Cowork edit is bound to owner plan, grant, generation and version even with a working purchase', async () => {
  const { requireCoworkEditInTx, requirePlan } = require('../../catalog/cowork-access');
  const grantId = crypto.randomUUID();
  const door = { grantId, grantVersion: '2', generationId: 'g', doorId: 'door', ownerId: OWNER,
    kind: 'COWORK', mode: 'RESTRICTED', state: 'ACTIVE',
    memberMatch: true, friendMatch: true, coversBeat: true };
  const tx = { uid: OWNER, ctx: { generation_id: 'g' } };
  const beat = { ownerId: OWNER, state: 'ACTIVE', profileVisible: false };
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

// The invite link without a database. A scripted client holds one catalog_cowork row; PostgreSQL semantics are covered in
// catalog-doors.integration.cjs.
test('Cowork invite link: derived token, only its hash stored, uniform 404, one guest, friendship and no wasted link', async () => {
  const { createCowork } = require('../../catalog/cowork');
  const { tokenHashOf } = require('../../catalog/door-tokens.js');
  const tokens = createDoorTokens({ keyring: testKeyring() });
  const requests = new Map();
  const steps = [];
  let link = null; // the stored link grant
  let other = null; // another open grant of the guest on the same target
  let friends = false; let blocked = false; let plan = { maxBeats: null };
  const client = { async query(text, params = []) {
    const sql = plainSql(text);
    if (sql.includes('FROM catalog_cowork_requests')) return { rows: requests.has(params.join()) ? [requests.get(params.join())] : [] };
    if (sql.startsWith('INSERT INTO catalog_cowork_requests')) { requests.set(params.slice(0, 3).join(), { request_hash: params[3], result_json: params[4] }); return { rows: [] }; }
    if (sql.startsWith('SELECT f.name')) return { rows: [{ name: 'Haze' }], rowCount: 1 };
    if (sql.startsWith('UPDATE catalog_cowork SET state=\'CLOSED\',reason=\'EXPIRED\'')) return { rows: [] };
    if (sql.startsWith('SELECT grant_id AS "grantId"')) return { rows: link && link.state === 'PENDING' ? [{ grantId: link.grant_id, state: link.state, version: '1', expiresAt: link.expires_at, kekVersion: link.token_kek_version }] : [] };
    if (sql.startsWith('INSERT INTO catalog_cowork(')) {
      const [user_id, generation_id, beat_id, folder_id, grant_id, token_hash, token_kek_version] = params;
      link = { user_id, generation_id, beat_id, folder_id, grant_id, token_hash, token_kek_version, guest_id: null, state: 'PENDING', version: '1', expires_at: new Date(Date.now() + 7 * 86400e3) };
      return { rows: [{ grantId: grant_id, state: 'PENDING', version: '1', expiresAt: link.expires_at, kekVersion: token_kek_version }] };
    }
    if (sql.startsWith('SELECT c.grant_id AS "grantId"')) { // linkOf, by hash and viewer
      const ok = link && params[0] === link.token_hash && params[1] !== OWNER && !blocked && (link.state === 'PENDING' ? !link.guest_id : link.guest_id === params[1]);
      return { rows: ok ? [{ grantId: link.grant_id, state: link.state, ownerId: OWNER, era: '1', epoch: '1', expiresAt: link.expires_at, target: 'FOLDER', name: 'Haze' }] : [] };
    }
    if (sql.includes('grant_id=$3 FOR UPDATE')) return { rows: [{ ...link, expired: false }] };
    if (sql.startsWith('SELECT *,expires_at<=clock_timestamp()')) return { rows: link && params[2] === link.token_hash ? [{ ...link, expired: false }] : [] };
    if (sql.startsWith('SELECT * FROM catalog_cowork')) return { rows: other ? [other] : [] };
    if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: 1 }] };
    if (sql.startsWith('INSERT INTO access_doors(')) return { rows: [{ door_id: params[1], kind: 'COWORK', mode: 'RESTRICTED', state: 'ACTIVE', version: '1' }] };
    if (sql.startsWith('INSERT INTO access_door_beats') || sql.startsWith('INSERT INTO access_door_members')) return { rows: [] };
    if (sql.startsWith("UPDATE catalog_cowork SET state='ACTIVE'")) {
      const row = other?.grant_id === params[2] ? other : link;
      Object.assign(row, { state: 'ACTIVE', guest_id: params[3], version: '2' });
      steps.push(`active:${row === link ? 'link' : 'other'}:${params[3]}`);
      return { rows: [{ grantId: row.grant_id, state: 'ACTIVE', version: '2' }] };
    }
    if (sql.startsWith('SELECT guest_id FROM catalog_cowork')) return { rows: link ? [{ guest_id: link.guest_id }] : [] };
    if (sql.startsWith('SELECT state, version::text AS version')) { // a replayed link request reads the grant as it is now
      return { rows: link && params[1] === link.grant_id ? [{ state: link.state, version: link.version, expiresAt: link.expires_at,
        open: link.state === 'PENDING' && !link.guest_id && link.expires_at > new Date() }] : [] };
    }
    if (sql.startsWith("UPDATE catalog_cowork SET state='CLOSED',closed_at")) { link.state = 'CLOSED'; return { rows: [{ grantId: link.grant_id, state: 'CLOSED', version: '2' }] }; }
    throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
  } };
  const pool = { query: (sql, params) => (plainSql(sql).startsWith('SELECT user_id FROM catalog_cowork') ? { rows: link ? [{ user_id: OWNER }] : [] } : client.query(sql, params)) };
  const libraryTx = { mutate: (owner, _h, fn) => fn({ client, uid: owner, ctx: { generation_id: 'g' }, publish: async () => steps.push('publish') }) };
  const graph = {
    lockUsers: async (_c, ...ids) => steps.push(`lock:${ids.join()}`), areFriends: async () => friends, blockedEitherWay: async () => blocked,
    befriendInTx: async (_c, _inbox, a, b) => { friends = true; steps.push(`befriend:${a},${b}`); },
  };
  const inbox = { retract: async (_c, n) => steps.push(`retract:${n.refId}`) };
  const cw = createCowork({ pool, libraryTx, catalogConfig: { historyEnabled: true, coworkEnabled: true }, resolveAccess: async () => plan, inbox, graph, tokens });
  let n = 0;
  const hdr = (userId) => ({ userId, era: '1', epoch: '1', idempotencyKey: `k${++n}` });

  await assert.rejects(cw.inviteLink({ ...hdr(OWNER), beatId: 'beat', folderId: 'folder' }), { code: 'INPUT_INVALID' });
  await assert.rejects(cw.inviteLink({ ...hdr(OWNER), beatId: 'beat' }), (e) => e.detail.reason === 'SCOPE_FOLDER_ONLY');
  const ask = { ...hdr(OWNER), folderId: 'folder' };
  const made = await cw.inviteLink(ask);
  const token = made.path.slice('/collab#'.length);
  assert.deepEqual([made.state, made.version, made.replay, made.path.startsWith('/collab#'), 'kekVersion' in made], ['PENDING', '1', false, true, false]);
  assert.equal(link.token_hash, tokenHashOf(token));
  assert.equal(token, tokens.tokenFor({ ownerId: OWNER, doorId: made.grantId }).token, 'derived from owner and grant, like LINK and PACK');
  assert.equal(JSON.stringify([...requests.values()]).includes(token), false, 'the token never reaches the stored result');
  assert.deepEqual(await cw.inviteLink(ask), { ...made, replay: true });
  const again = await cw.inviteLink({ ...hdr(OWNER), folderId: 'folder' });
  assert.deepEqual([again.grantId, again.path, again.replay], [made.grantId, made.path, false], 'asking again returns the open link');

  // The same refusal whatever the cause, before any transaction when the cause is already visible.
  const refused = (p) => assert.rejects(p, (e) => e.code === 'NOT_FOUND' && e.status === 404 && e.message.endsWith('cowork is not accessible'));
  for (const bad of [undefined, '', 'short', `${token}x`, tokens.tokenFor({ ownerId: OWNER, doorId: 'another' }).token]) {
    await refused(cw.previewLink({ userId: 'guest', token: bad }));
    await refused(cw.acceptLink({ ...hdr('guest'), token: bad }));
  }
  await refused(cw.previewLink({ userId: OWNER, token }));
  await refused(cw.acceptLink({ ...hdr(OWNER), token }));
  blocked = true;
  await refused(cw.previewLink({ userId: 'guest', token }));
  await refused(cw.acceptLink({ ...hdr('guest'), token }));
  blocked = false; plan = null;
  await refused(cw.previewLink({ userId: 'guest', token }));
  plan = { maxBeats: null };
  assert.equal(steps.length, 0, 'no refusal opened a transaction');

  assert.deepEqual(await cw.previewLink({ userId: 'guest', token }),
    { state: 'PENDING', ownerId: OWNER, era: '1', epoch: '1', target: 'FOLDER', name: 'Haze', expiresAt: link.expires_at.toISOString(), grantId: null, alreadyFriends: false });
  friends = true;
  assert.equal((await cw.previewLink({ userId: 'guest', token })).alreadyFriends, true, 'accepting would not make them friends: they are');
  friends = false;

  // Someone who already collaborates there keeps that grant; an invitation pending for them is the one accepted. The link stays open.
  other = { user_id: OWNER, generation_id: 'g', grant_id: 'other-grant', guest_id: 'guest', folder_id: 'folder', state: 'ACTIVE', version: '2' };
  assert.deepEqual(await cw.acceptLink({ ...hdr('guest'), token }), { grantId: 'other-grant', state: 'ACTIVE', version: '2', replay: false });
  other = { ...other, state: 'PENDING', version: '1' };
  friends = true;
  assert.equal((await cw.acceptLink({ ...hdr('guest'), token })).grantId, 'other-grant');
  assert.deepEqual([link.state, link.guest_id, steps.includes('active:other:guest'), steps.includes('retract:other-grant')], ['PENDING', null, true, true]);

  // First acceptance: friends first, then the grant, under the owner's library and both users' locks.
  other = null; friends = false; steps.length = 0;
  const accept = { ...hdr('guest'), token };
  const accepted = await cw.acceptLink(accept);
  assert.deepEqual(accepted, { grantId: made.grantId, state: 'ACTIVE', version: '2', replay: false });
  assert.deepEqual(steps, [`lock:${OWNER},guest`, `befriend:${OWNER},guest`, 'active:link:guest', 'publish']);
  assert.deepEqual(await cw.acceptLink(accept), { ...accepted, replay: true });
  assert.equal((await cw.acceptLink({ ...hdr('guest'), token })).grantId, made.grantId, 'its guest gets the same grant, nothing is duplicated');
  // Replaying the owner's first request no longer hands out the used link: it reports the grant as it is now.
  assert.deepEqual(await cw.inviteLink(ask), { grantId: made.grantId, state: 'ACTIVE', version: '2', expiresAt: made.expiresAt, path: null, replay: true });
  assert.equal((await cw.previewLink({ userId: 'guest', token })).grantId, made.grantId);
  await refused(cw.previewLink({ userId: 'late', token }));
  await refused(cw.acceptLink({ ...hdr('late'), token }));

  // The owner cancels an open link like any pending invitation: nobody to lock, no notice to retract.
  link = null;
  const open = await cw.inviteLink({ ...hdr(OWNER), folderId: 'folder' });
  steps.length = 0;
  assert.equal((await cw.cancel({ ...hdr(OWNER), grantId: open.grantId, ifMatch: '"1"' })).state, 'CLOSED');
  assert.deepEqual(steps, []);
  await refused(cw.acceptLink({ ...hdr('guest'), token: open.path.slice('/collab#'.length) }));
});
