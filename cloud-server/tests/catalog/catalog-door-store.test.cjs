'use strict';
// Ola 2 · S6b — almacén de puertas sin base de datos: forma de los hechos que recibe decideAccess, caché de tipos y validación de las órdenes
// antes de abrir la transacción. La semántica SQL (puertas de otro dueño, token, miembros, idempotencia, versión, BGN04) se prueba contra
// PostgreSQL en catalog-doors.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadDoorKinds, createDoorStore, resolveToken, DOOR_BEATS_MAX } = require('../../catalog/door-store.js');
const { createDoorTokens } = require('../../catalog/door-tokens.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');
const { DOOR_KINDS, decideAccess } = require('../../catalog/doors.js');

const OWNER = 'u-owner';
const HASH = 'c'.repeat(64);
const KIND_ROWS = Object.entries(DOOR_KINDS).map(([kind, k]) => ({ kind, priority: k.priority, download_overrides_beat: k.downloadOverridesBeat, scope: k.scope, restricted_only: k.restrictedOnly, needs_token: k.needsToken }));

// Cliente de prueba: responde por la primera palabra significativa de la sentencia y apunta cada consulta.
function fakeClient({ beatRow = { state: 'ACTIVE', privacy: null, downloadable: null }, doorRows = [] } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('FROM access_door_kinds')) return { rows: KIND_ROWS };
      if (sql.includes('FROM catalog_libraries')) return { rows: beatRow ? [beatRow] : [] };
      if (sql.includes('WITH reach')) return { rows: doorRows };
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
      if (sql.startsWith('INSERT INTO access_door_beats')) return { rows: [] };
      if (sql.startsWith('INSERT INTO access_door_requests')) { requests.set(params[1], { request_hash: params[2], result_json: params[3] }); return { rows: [] }; }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
  return { requests, doors, mutate: (_userId, _hdr, fn) => fn({ client, uid: OWNER, ctx: { generation_id: 'g-1' } }) };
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
    { door_id: 'door-a', kind: 'LINK', mode: 'OPEN', rights: 'LISTEN', state: 'ACTIVE', starts_at: null, expires_at: at, covers_beat: true, token_match: true, member_match: false },
    { door_id: 'door-b', kind: 'COWORK', mode: 'RESTRICTED', rights: 'LISTEN_DOWNLOAD', state: 'ACTIVE', starts_at: null, expires_at: null, covers_beat: true, token_match: false, member_match: true },
  ];
  const c1 = fakeClient({ doorRows });
  const facts = await store.loadFacts(c1, { ownerId: OWNER, beatId: 'b-1', viewerId: 'u-v', doorTokenHash: HASH });
  assert.deepEqual(facts.beat, { ownerId: OWNER, state: 'ACTIVE', profileVisible: false, downloadable: false }, 'no sharing row: PRIVATE and not downloadable');
  assert.deepEqual(facts.doors, [
    { doorId: 'door-a', ownerId: OWNER, kind: 'LINK', mode: 'OPEN', rights: 'LISTEN', state: 'ACTIVE', startsAt: null, expiresAt: at, coversBeat: true, memberMatch: false, tokenMatch: true },
    { doorId: 'door-b', ownerId: OWNER, kind: 'COWORK', mode: 'RESTRICTED', rights: 'LISTEN_DOWNLOAD', state: 'ACTIVE', startsAt: null, expiresAt: null, coversBeat: true, memberMatch: true, tokenMatch: false },
  ]);
  const doorQuery = c1.queries.find((q) => q.sql.includes('WITH reach'));
  assert.deepEqual(doorQuery.params, [OWNER, 'b-1', 'u-v', HASH]);
  const verdict = decideAccess({ viewerId: 'u-v', beat: facts.beat, doors: facts.doors, kinds: facts.kinds, purpose: 'DOWNLOAD', now: at.getTime() - 1 });
  assert.deepEqual([verdict.allowed, verdict.via && verdict.via.kind], [true, 'COWORK']);
  // public and downloadable come from catalog_beat_sharing; the kinds table is read once per store
  const c2 = fakeClient({ beatRow: { state: 'TRASH', privacy: 'PUBLIC', downloadable: true } });
  const f2 = await store.loadFacts(c2, { ownerId: OWNER, beatId: 'b-2' });
  assert.deepEqual(f2.beat, { ownerId: OWNER, state: 'TRASH', profileVisible: true, downloadable: true });
  assert.equal(c2.queries.some((q) => q.sql.includes('FROM access_door_kinds')), false, 'kinds come from the process cache');
  assert.deepEqual(c2.queries.find((q) => q.sql.includes('WITH reach')).params, [OWNER, 'b-2', null, null]);
  // no beat: no door query at all
  const c3 = fakeClient({ beatRow: null });
  assert.deepEqual((await store.loadFacts(c3, { ownerId: OWNER, beatId: 'b-x', viewerId: 'u-v' })).beat, null);
  assert.equal(c3.queries.some((q) => q.sql.includes('WITH reach')), false);
  // the store never receives a raw token: only a sha256 hex
  for (const bad of [{ doorTokenHash: 'raw-token-value' }, { doorTokenHash: HASH.toUpperCase() }, { viewerId: '' }, { ownerId: '' }, { beatId: undefined }]) {
    await assert.rejects(store.loadFacts(fakeClient(), { ownerId: OWNER, beatId: 'b-1', viewerId: null, doorTokenHash: null, ...bad }), TypeError);
  }
});

test('createDoor: PACK and LINK belong to share-store; a token kind derives its token, keeps its hash and key version and returns it once', async () => {
  const base = { userId: OWNER, era: 'e', epoch: '1', mode: 'OPEN', rights: 'LISTEN', beatIds: ['b-1'] };
  for (const kind of ['PACK', 'LINK']) {
    await assert.rejects(createDoorStore({ libraryTx: noTx }).createDoor({ ...base, idempotencyKey: 'k-m', kind }),
      (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === 'KIND_MANAGED', kind);
  }
  const GIFT = { kind: 'GIFT', priority: 70, download_overrides_beat: false, scope: 'ITEMS', restricted_only: false, needs_token: true };
  const tx = memoryTx([GIFT]);
  const tokens = createDoorTokens({ keyring: testKeyring() });
  const store = createDoorStore({ libraryTx: tx, tokens, now: () => Date.UTC(2026, 11, 16) });
  const gift = await store.createDoor({ ...base, idempotencyKey: 'k-gift', kind: 'GIFT' });
  assert.equal(gift.doorToken, tokens.tokenFor({ ownerId: OWNER, doorId: gift.door.doorId }).token, 'derived, not random');
  assert.deepEqual(tx.doors[0], { door_id: gift.door.doorId, token_hash: crypto.createHash('sha256').update(gift.doorToken).digest('hex'), token_kek_version: 1 });
  assert.equal(tx.requests.get('k-gift').result_json.includes(gift.doorToken), false, 'the token is not persisted for the replay');
  const again = await store.createDoor({ ...base, idempotencyKey: 'k-gift', kind: 'GIFT' });
  assert.deepEqual([again.replay, 'doorToken' in again, again.door.doorId], [true, false, gift.door.doorId], 'a replay never brings the token back');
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
