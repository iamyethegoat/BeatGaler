'use strict';
// Ola 2 · S6b — acceso compartido sin base de datos: dobles de la lectura del dueño, del almacén de puertas y de la fila de acceso de S3.
// La regla (doors.decideAccess), el DTO (media.toAccessDto) y las claves (file-keys) son los reales. El SQL de las puertas se prueba contra
// PostgreSQL en catalog-doors.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createSharedMedia, buildDoors } = require('../../catalog/shared-media.js');
const media = require('../../catalog/media.js');
const { DOOR_KINDS, DoorInputError } = require('../../catalog/doors.js');
const { CatalogAuthorityError } = require('../../catalog/authority.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');
const { testFileKeys, testKeyring } = require('../helpers/catalog-file-keys.cjs');

const OWNER = 'u-owner';
const VIEWER = 'u-viewer';
const BEAT = 'b-1';
const KEY_ID = '0b5c6a52-8a43-4f39-9d55-2f0a6f3c1e01';
const RAW = crypto.randomBytes(32);
const RAW_B64 = RAW.toString('base64url');
const fileKeys = testFileKeys();
const WRAPPED = fileKeys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: RAW });
const TOKEN = crypto.randomBytes(32).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const NOW = Date.UTC(2026, 11, 16, 12);
const HOUR = 3_600_000;

// Fila de acceso con la forma de media.loadAccessRow (S3).
function accessRow({ slotKey = 'MASTER', problem = null } = {}) {
  return {
    ownerId: OWNER, generationId: 'native-g', fileId: `f-${slotKey}`, beatId: BEAT, role: slotKey === 'MASTER' ? 'MASTER' : 'WAV', slotKey, revision: '3', filename: 'x.mp3', mime: 'audio/mpeg',
    parts: [{ part_index: 0, size_bytes: '1000', plain_size: '984', sha256: 'a'.repeat(64), object_id: 'o-1', verification_level: 'PROVIDER', object_status: 'PRESENT', chat_id: '-1009000000001', message_id: '77', document_id: '555' }],
    key: { keyId: KEY_ID, scheme: 'BGE1', wrappedKey: WRAPPED.wrappedKey, kekVersion: WRAPPED.kekVersion, plainSha256: 'b'.repeat(64), state: 'ACTIVE' },
    problem,
  };
}
const beat = (over = {}) => ({ ownerId: OWNER, state: 'ACTIVE', profileVisible: false, ...over });
// Puerta de prueba: `tokenHash` y `members` son del doble; loadFacts los convierte en tokenMatch/memberMatch como hace el SQL.
const door = (over = {}) => ({ doorId: 'door-1', ownerId: OWNER, kind: 'LINK', mode: 'OPEN', state: 'ACTIVE', startsAt: null, expiresAt: null,
  coversBeat: true, tokenHash: sha(TOKEN), members: [], ...over });

function world({ facts = { beat: beat(), doors: [] }, rows = { MASTER: accessRow(), 'FILES:0': accessRow({ slotKey: 'FILES:0' }) }, readError = null, keys = fileKeys, tokenDoorLive = true } = {}) {
  const log = [];
  // issueSharedAccessMany pregunta primero, en la misma lectura, si la puerta de ese token está viva (el SQL se prueba en share-public.integration).
  const client = { tag: 'owner-snapshot', async query(sql, params) {
    assert.match(sql, /d\.token_hash = \$2/);
    log.push({ tokenDoor: params.slice(0, 2) });
    return { rows: tokenDoorLive ? [{ door_id: 'door-1' }] : [] };
  } };
  const libraryTx = {
    async read(ownerId, fn) {
      log.push(`BEGIN ${ownerId}`);
      if (readError) throw readError;
      const out = await fn({ client, uid: ownerId });
      log.push('COMMIT');
      return out;
    },
  };
  const doorStore = {
    // loadFactsMany: el mismo doble beat a beat (door-store garantiza la igualdad; se prueba allí y contra PostgreSQL).
    async loadFactsMany(client, { beatIds, ...args }) {
      const out = new Map();
      for (const beatId of beatIds) if (!out.has(beatId)) out.set(beatId, await this.loadFacts(client, { ...args, beatId }));
      return out;
    },
    async loadFacts(client, args) {
      assert.equal(client.tag, 'owner-snapshot', 'los hechos salen de la lectura del dueño');
      log.push({ facts: args });
      const doors = facts.doors.map(({ tokenHash, members, ...d }) => ({ ...d,
        friendMatch: true, tokenMatch: args.doorTokenHash !== null && args.doorTokenHash === tokenHash, memberMatch: args.viewerId !== null && members.includes(args.viewerId) }));
      return { beat: facts.beat, doors, kinds: new Map(Object.entries(DOOR_KINDS)) };
    },
  };
  const loader = {
    async loadAccessRow(client, { ownerId, beatId, slotKey }) {
      assert.equal(client.tag, 'owner-snapshot', 'la fila del archivo sale de la misma lectura');
      log.push(`ROW ${ownerId}/${beatId}/${slotKey}`);
      return rows[slotKey] || null;
    },
    toAccessDto: media.toAccessDto,
  };
  const spyKeys = { unwrapFileKey(a) { log.push('UNWRAP'); return keys.unwrapFileKey(a); } };
  const shared = createSharedMedia({ libraryTx, doorStore, fileKeys: spyKeys, media: loader, now: () => NOW });
  const ask = (over = {}) => shared.issueSharedAccess({ viewerId: VIEWER, ownerId: OWNER, beatId: BEAT, slotKey: 'MASTER', ...over });
  return { log, shared, ask };
}

let hiddenMessage = null;
// Toda denegación es el mismo 404 sin detalle y no desenvuelve ninguna clave.
async function hidden(w, over, label) {
  await assert.rejects(w.ask(over), (e) => {
    assert.ok(e instanceof CatalogQueryError, label);
    assert.deepEqual([e.code, e.status, e.detail], ['NOT_FOUND', 404, {}], label);
    hiddenMessage ??= e.message;
    assert.equal(e.message, hiddenMessage, `${label}: same message for every deny`);
    return true;
  }, label);
  assert.equal(w.log.includes('UNWRAP'), false, `${label}: no key unwrapped`);
}

test('grant through a LINK token: one owner read, key unwrapped after COMMIT, the owner DTO without epoch or revisionLibrary', async () => {
  const w = world({ facts: { beat: beat(), doors: [door()] } });
  const dto = await w.ask({ doorToken: TOKEN });
  assert.deepEqual(w.log.map((l) => (typeof l === 'string' ? l : 'FACTS')), [`BEGIN ${OWNER}`, 'FACTS', `ROW ${OWNER}/${BEAT}/MASTER`, 'COMMIT', 'UNWRAP']);
  assert.deepEqual(w.log[1].facts, { ownerId: OWNER, beatId: BEAT, viewerId: VIEWER, doorTokenHash: sha(TOKEN) });
  assert.equal(JSON.stringify(w.log).includes(TOKEN), false, 'only the hash of the token reaches the store');
  const cacheKey = `${OWNER}:${KEY_ID}:3`;
  assert.deepEqual(dto, media.toAccessDto(accessRow(), { rawKey: RAW, cacheKey }));
  assert.equal(dto.encryption.key, RAW_B64);
  assert.equal(dto.cacheKey, cacheKey);
  assert.ok(!('epoch' in dto) && !('revisionLibrary' in dto));
  assert.equal(w.shared.metrics.accesses, 1);
});

test('every deny or absence is the same 404, never unwraps, and the owner never comes through here (D4)', async () => {
  const past = NOW - HOUR; const future = NOW + HOUR;
  const cases = [
    ['private beat without doors', {}, {}],
    ['no beat', { facts: { beat: null, doors: [] } }, {}],
    ['link without its token', { facts: { beat: beat(), doors: [door()] } }, {}],
    ['link with a wrong token', { facts: { beat: beat(), doors: [door()] } }, { doorToken: 'w'.repeat(43) }],
    ['link that does not cover the beat', { facts: { beat: beat(), doors: [door({ coversBeat: false })] } }, { doorToken: TOKEN }],
    ['revoked link', { facts: { beat: beat(), doors: [door({ state: 'REVOKED' })] } }, { doorToken: TOKEN }],
    ['expired link', { facts: { beat: beat(), doors: [door({ expiresAt: new Date(past) })] } }, { doorToken: TOKEN }],
    ['link not open yet', { facts: { beat: beat(), doors: [door({ startsAt: new Date(future) })] } }, { doorToken: TOKEN }],
    ['restricted cowork, viewer not a member', { facts: { beat: beat(), doors: [door({ kind: 'COWORK', mode: 'RESTRICTED', members: ['u-else'] })] } }, {}],
    ['trashed beat with an open door', { facts: { beat: beat({ state: 'TRASH' }), doors: [door()] } }, { doorToken: TOKEN }],
    ['no file in the slot', { facts: { beat: beat(), doors: [door()] }, rows: {} }, { doorToken: TOKEN }],
    ['file not servable (S3 says ACCESS_DENIED)', { facts: { beat: beat(), doors: [door()] }, rows: { MASTER: accessRow({ problem: { code: 'ACCESS_DENIED', reason: 'PURGE_PENDING', detail: {} } }) } }, { doorToken: TOKEN }],
    ['owner library not provisioned', { readError: new CatalogAuthorityError('LIBRARY_NOT_PROVISIONED', 404, 'x') }, {}],
    ['owner library needs a reset', { readError: new CatalogAuthorityError('LIBRARY_RESET_REQUIRED', 409, 'x') }, {}],
    ['owner quarantined', { readError: new CatalogAuthorityError('VAULT_QUARANTINED', 409, 'x') }, {}],
  ];
  for (const [label, setup, over] of cases) await hidden(world(setup), over, label);
  const own = world({ facts: { beat: beat(), doors: [door()] } });
  await hidden(own, { viewerId: OWNER, doorToken: TOKEN }, 'the owner as viewer');
  assert.deepEqual(own.log, [], 'the owner is turned away before any read');
});

test('every usable door opens the MP3 and its cover; stems and project (PROJECT, FILES:n) only a purchase or a collaboration, else the same 404', async () => {
  const rows = { MASTER: accessRow(), ARTWORK: accessRow({ slotKey: 'ARTWORK' }), PROJECT: accessRow({ slotKey: 'PROJECT' }), 'FILES:0': accessRow({ slotKey: 'FILES:0' }) };
  for (const kind of ['LINK', 'PACK', 'PROFILE', 'INBOX']) {
    const token = kind === 'LINK' || kind === 'PACK';
    const grant = door({ kind, mode: kind === 'INBOX' ? 'RESTRICTED' : 'OPEN', members: [VIEWER] });
    const facts = { beat: beat({ profileVisible: true }), doors: [grant] };
    const via = token ? { doorToken: TOKEN } : {};
    for (const slotKey of ['MASTER', 'ARTWORK']) assert.equal((await world({ facts, rows }).ask({ slotKey, ...via })).slotKey, slotKey, `${kind} ${slotKey}`);
    for (const slotKey of ['PROJECT', 'FILES:0']) await hidden(world({ facts, rows }), { slotKey, ...via }, `${kind} ${slotKey}`);
  }
  for (const kind of ['PURCHASE', 'COWORK']) {
    const facts = { beat: beat(), doors: [door({ kind, mode: 'RESTRICTED', members: [VIEWER] })] };
    for (const slotKey of Object.keys(rows)) assert.equal((await world({ facts, rows }).ask({ slotKey })).slotKey, slotKey, `${kind} member ${slotKey}`);
    await hidden(world({ facts, rows }), { slotKey: 'FILES:0', viewerId: 'u-else' }, `${kind}, not a member`);
  }
  // A link next to a purchase for this viewer: the purchase opens everything; a revoked purchase opens nothing more than the link.
  const both = (state) => ({ beat: beat(), doors: [door(), door({ doorId: 'door-2', kind: 'PURCHASE', mode: 'RESTRICTED', members: [VIEWER], state })] });
  assert.equal((await world({ facts: both('ACTIVE'), rows }).ask({ slotKey: 'PROJECT', doorToken: TOKEN })).slotKey, 'PROJECT');
  await hidden(world({ facts: both('REVOKED'), rows }), { slotKey: 'PROJECT', doorToken: TOKEN }, 'link and a revoked purchase');
  const refused = world({ facts: { beat: beat(), doors: [door()] }, rows });
  await hidden(refused, { slotKey: 'FILES:0', doorToken: TOKEN }, 'link, stems');
  assert.deepEqual(refused.shared.metrics.deniedBy, { SLOT_NOT_GRANTED: 1 });
});

test('PROFILE: a public beat opens to anyone, a private one to nobody; PACK needs its token; anonymous never passes a RESTRICTED door', async () => {
  const profile = door({ doorId: 'door-p', kind: 'PROFILE', coversBeat: undefined, tokenHash: null });
  assert.equal((await world({ facts: { beat: beat({ profileVisible: true }), doors: [profile] } }).ask({ viewerId: null })).beatId, BEAT);
  assert.equal((await world({ facts: { beat: beat({ profileVisible: true }), doors: [profile] } }).ask()).beatId, BEAT);
  await hidden(world({ facts: { beat: beat({ profileVisible: false }), doors: [profile] } }), { viewerId: null }, 'profile door, private beat');
  const pack = door({ doorId: 'door-k', kind: 'PACK' });
  assert.equal((await world({ facts: { beat: beat(), doors: [pack] } }).ask({ doorToken: TOKEN })).beatId, BEAT, 'a PRIVATE beat inside an open pack');
  await hidden(world({ facts: { beat: beat(), doors: [pack] } }), {}, 'pack without its token');
  await hidden(world({ facts: { beat: beat(), doors: [door({ kind: 'INBOX', mode: 'RESTRICTED', members: [VIEWER] })] } }), { viewerId: null }, 'anonymous on an inbox');
});

test('input is checked before any read (400); the token length is bounded', async () => {
  const w = world();
  const bad = [
    [{ viewerId: '' }, 'VIEWER_ID'], [{ viewerId: 7 }, 'VIEWER_ID'], [{ ownerId: '' }, 'OWNER_ID'], [{ ownerId: 'x'.repeat(257) }, 'OWNER_ID'],
    [{ beatId: '' }, 'BEAT_ID'], [{ slotKey: 'WAV' }, 'SLOT_KEY'], [{ slotKey: 'FILES:x' }, 'SLOT_KEY'], [{ slotKey: undefined }, 'SLOT_KEY'],
    [{ doorToken: 'short' }, 'DOOR_TOKEN'], [{ doorToken: 'x'.repeat(513) }, 'DOOR_TOKEN'], [{ doorToken: 42 }, 'DOOR_TOKEN'],
  ];
  for (const [over, reason] of bad) {
    await assert.rejects(w.ask(over), (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === reason, reason);
  }
  assert.deepEqual(w.log, []);
});

test('failures that are not about access pass through; the key is in no error and no log', async () => {
  const logged = [];
  const saved = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  for (const k of Object.keys(saved)) console[k] = (...a) => logged.push(a.map((x) => (x instanceof Error ? `${x.message} ${JSON.stringify(x)}` : JSON.stringify(x))).join(' '));
  const errors = [];
  const keep = (e) => { errors.push(e); return true; };
  try {
    const open = { facts: { beat: beat(), doors: [door()] } };
    await assert.rejects(world({ ...open, readError: new CatalogQueryError('CATALOG_UNAVAILABLE', 503, 'x', { reason: 'SQL_ERROR' }) }).ask({ doorToken: TOKEN }),
      (e) => keep(e) && e.code === 'CATALOG_UNAVAILABLE' && e.status === 503, 'unavailable is not hidden as 404');
    // the visitor already has access: a broken key is an integrity failure, not a 404
    await assert.rejects(world({ ...open, rows: { MASTER: accessRow({ problem: { code: 'FILE_KEY_MISSING', reason: 'NO_PLAIN_SIZE' } }) } }).ask({ doorToken: TOKEN }),
      (e) => keep(e) && e.code === 'FILE_KEY_MISSING' && e.status === 500 && e.detail.reason === 'NO_PLAIN_SIZE');
    // ...but only after the door said yes
    await hidden(world({ facts: { beat: beat(), doors: [] }, rows: { MASTER: accessRow({ problem: { code: 'FILE_KEY_MISSING', reason: 'NO_KEY' } }) } }), {}, 'missing key behind a closed door');
    // a server with another keyring cannot unwrap: no key material in the error
    const elsewhere = world({ ...open, keys: testFileKeys(testKeyring({ 2: crypto.randomBytes(32) }, 2)) });
    await assert.rejects(elsewhere.ask({ doorToken: TOKEN }), (e) => keep(e) && e.code === 'FILE_KEY_UNAVAILABLE' && e.status === 500);
    // no keyring at all
    const noKeys = createSharedMedia({ libraryTx: { read: assert.fail }, doorStore: { loadFacts: assert.fail, loadFactsMany: assert.fail }, fileKeys: null });
    await assert.rejects(noKeys.issueSharedAccess({ viewerId: VIEWER, ownerId: OWNER, beatId: BEAT, slotKey: 'MASTER' }), (e) => keep(e) && e.code === 'FILE_KEY_UNAVAILABLE' && e.status === 503);
    // malformed facts are a server bug: they surface (500 in the router), never as a quiet 404
    await assert.rejects(world({ facts: { beat: beat(), doors: [door({ ownerId: 'u-someone-else' })] } }).ask({ doorToken: TOKEN }), (e) => keep(e) && e instanceof DoorInputError);
    // a grant, so the key has existed in this process while logging was spied
    const dto = await world(open).ask({ doorToken: TOKEN });
    assert.equal(dto.encryption.key, RAW_B64);
  } finally { Object.assign(console, saved); }
  const text = [...logged, ...errors.map((e) => `${e.message} ${JSON.stringify(e)} ${e.stack}`)].join('\n');
  for (const secret of [RAW_B64, RAW.toString('hex'), WRAPPED.wrappedKey, TOKEN]) assert.equal(text.includes(secret), false, 'no key, wrapped key or token in errors or logs');
});

test('buildDoors: off unless the flag is exactly true; off builds nothing and touches no pool; on, one set of door services', () => {
  const pool = { connect: () => assert.fail('no connection with the flag off'), query: () => assert.fail('no query with the flag off') };
  const authority = { availability: () => assert.fail('no authority call with the flag off'), requireLibraryForMutation: () => assert.fail() };
  const keyring = testKeyring();
  const resolveAccess = async () => ({ maxPacks: 3, maxPackBeats: 20 });
  for (const enabled of [undefined, false, 'true', 1, 'on', null]) assert.equal(buildDoors({ enabled, pool, authority, fileKeys, keyring, resolveAccess }), null, String(enabled));
  assert.equal(buildDoors(), null);
  const on = buildDoors({ enabled: true, pool, authority, fileKeys, keyring, resolveAccess });
  assert.ok(Object.isFrozen(on));
  assert.deepEqual(Object.keys(on.doorStore).sort(), ['addMember', 'createDoor', 'insertDoorInTx', 'loadFacts', 'loadFactsMany', 'revokeDoor', 'revokeMember']);
  assert.equal(typeof on.sharedMedia.issueSharedAccess, 'function');
  assert.deepEqual(Object.keys(on.shares).sort(), ['addPackBeats', 'createPack', 'deletePack', 'getPack', 'linkForBeat', 'removePackBeats', 'summary', 'updateLink', 'updatePack']);
  assert.equal(on.sharePublic, null, 'without the visitor Direct B there is no public share API');
  const visitorDirect = { reserve() {}, session() {}, stop() {}, reportFlood() {} };
  const withVisitors = buildDoors({ enabled: true, pool, authority, fileKeys, keyring, resolveAccess, visitorDirect });
  assert.deepEqual(Object.keys(withVisitors.sharePublic).sort(), ['access', 'downloaded', 'open', 'played', 'report', 'session', 'sessionsFor', 'stop']);
  assert.throws(() => buildDoors({ enabled: true }), /requires pool and authority/);
  assert.throws(() => buildDoors({ enabled: true, pool, authority, fileKeys, resolveAccess }), /requires the server keyring/);
  assert.throws(() => buildDoors({ enabled: true, pool, authority, fileKeys, keyring }), /resolveAccess/);
});

test('media.loadAccessRow: una parte cifrada sin el documento que fijó la verificación no se sirve (PART_DOCUMENT_UNKNOWN)', async () => {
  const part = (over) => ({ part_index: 0, size_bytes: '10', plain_size: '4', sha256: 'a'.repeat(64), object_id: 'o-1', verification_level: 'PROVIDER',
    object_status: 'PRESENT', chat_id: '-100', message_id: '7', document_id: '555', ...over });
  const client = (parts) => ({
    async query(sql) {
      if (sql.includes('FROM catalog_libraries')) return { rows: [{ active_generation_id: 'g-1' }] };
      if (sql.includes('FROM catalog_file_versions')) return { rows: [{ file_id: 'f-1', beat_id: 'b-1', role: 'MASTER', revision: '1', filename: 'a.mp3', mime: 'audio/mpeg', status: 'VERIFIED', beat_state: 'ACTIVE', slot_key: 'MASTER', tombstone: false }] };
      if (sql.includes('FROM catalog_file_parts')) return { rows: parts };
      if (sql.includes('FROM catalog_file_keys')) return { rows: [{ key_id: '1', scheme: 'BGE1', wrapped_key: 'w', kek_version: 1, plain_sha256: 'b'.repeat(64), state: 'ACTIVE' }] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  });
  const ok = await media.loadAccessRow(client([part()]), { ownerId: 'u-o', fileId: 'f-1' });
  assert.equal(ok.problem, null);
  const row = await media.loadAccessRow(client([part(), part({ part_index: 1, document_id: null })]), { ownerId: 'u-o', fileId: 'f-1' });
  assert.deepEqual(row.problem, { code: 'ACCESS_DENIED', reason: 'PART_DOCUMENT_UNKNOWN', detail: { part_index: 1 } });
});

test('issueSharedAccessMany (Ola 3): one owner read, the token door alive or a whole 404; per item a grant or null; public cacheKey without the owner', async () => {
  const rows = { MASTER: accessRow(), ARTWORK: accessRow({ slotKey: 'ARTWORK' }), 'FILES:0': accessRow({ slotKey: 'FILES:0' }) };
  const pack = door({ kind: 'PACK' });
  const w = world({ facts: { beat: beat(), doors: [pack] }, rows });
  const items = [{ beatId: BEAT, slotKey: 'MASTER' }, { beatId: BEAT, slotKey: 'FILES:0' }, { beatId: BEAT, slotKey: 'ARTWORK' }, { beatId: BEAT, slotKey: 'PROJECT' }];
  const out = await w.shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items });
  assert.deepEqual(out.map((i) => [i.beatId, i.slotKey, Boolean(i.access)]), [[BEAT, 'MASTER', true], [BEAT, 'FILES:0', false], [BEAT, 'ARTWORK', true], [BEAT, 'PROJECT', false]],
    'a pack opens the MP3 and its cover, never the stems');
  assert.deepEqual(out[0].access, media.toAccessDto(accessRow(), { rawKey: RAW, cacheKey: `${KEY_ID}:3` }), 'the owner DTO, cacheKey keyId:revision');
  assert.equal(JSON.stringify(out).includes(OWNER), false, 'no owner id in the public answer');
  const steps = w.log.map((l) => (typeof l === 'string' ? l : l.tokenDoor ? 'TOKEN_DOOR' : 'FACTS'));
  assert.deepEqual(steps, [`BEGIN ${OWNER}`, 'TOKEN_DOOR', 'FACTS', ...items.map((i) => `ROW ${OWNER}/${BEAT}/${i.slotKey}`), 'COMMIT', 'UNWRAP', 'UNWRAP'], 'facts once per beat; keys after COMMIT');
  assert.deepEqual(w.log[1].tokenDoor, [OWNER, sha(TOKEN)]);
  assert.equal(JSON.stringify(w.log).includes(TOKEN), false);

  // the token door is not alive (paused, expired, revoked, unknown): a whole 404 and nothing else is read
  const dead = world({ facts: { beat: beat(), doors: [pack] }, rows, tokenDoorLive: false });
  await assert.rejects(dead.shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items }), (e) => e.code === 'NOT_FOUND' && e.status === 404);
  assert.equal(dead.log.some((l) => l.facts || l === 'UNWRAP'), false);
  // no items: only the door check
  assert.deepEqual(await world({ facts: { beat: beat(), doors: [pack] } }).shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items: [] }), []);
  // a beat outside the door, a missing beat, a broken key: null, the rest still served
  const outside = await world({ facts: { beat: beat(), doors: [door({ kind: 'PACK', coversBeat: false })] }, rows }).shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items: items.slice(0, 1) });
  assert.equal(outside[0].access, null);
  const missing = await world({ facts: { beat: null, doors: [] }, rows }).shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items: items.slice(0, 1) });
  assert.equal(missing[0].access, null);
  const broken = world({ facts: { beat: beat(), doors: [pack] }, rows: { ...rows, MASTER: accessRow({ problem: { code: 'FILE_KEY_MISSING', reason: 'NO_KEY' } }) } });
  const b = await broken.shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items: [items[0], items[2]] });
  assert.deepEqual(b.map((i) => Boolean(i.access)), [false, true]);
  assert.equal(broken.shared.metrics.deniedBy.FILE_KEY_MISSING, 1);
  // the owner's library unavailable or quarantined: 404 as for everything else
  await assert.rejects(world({ readError: new CatalogAuthorityError('VAULT_QUARANTINED', 409, 'x') }).shared.issueSharedAccessMany({ ownerId: OWNER, doorToken: TOKEN, items }),
    (e) => e.code === 'NOT_FOUND' && e.status === 404);
});

test('issueSharedAccessMany without a token (Ola 4, public profile): no token door to check; each item through the PROFILE door', async () => {
  const rows = { MASTER: accessRow(), ARTWORK: accessRow({ slotKey: 'ARTWORK' }) };
  const profile = door({ doorId: 'door-p', kind: 'PROFILE', coversBeat: undefined, tokenHash: null });
  const items = [{ beatId: BEAT, slotKey: 'MASTER' }, { beatId: BEAT, slotKey: 'ARTWORK' }];
  const pub = world({ facts: { beat: beat({ profileVisible: true }), doors: [profile] }, rows });
  const out = await pub.shared.issueSharedAccessMany({ viewerId: null, ownerId: OWNER, items, doorToken: null });
  assert.deepEqual(out.map((i) => [i.beatId, i.slotKey, Boolean(i.access)]), [[BEAT, 'MASTER', true], [BEAT, 'ARTWORK', true]]);
  assert.equal(out[0].access.cacheKey, `${KEY_ID}:3`, 'public cacheKey without the owner');
  assert.equal(pub.log.some((l) => l.tokenDoor), false, 'no token: no token door query');
  assert.deepEqual(pub.log.find((l) => l.facts).facts.doorTokenHash, null);
  // not public (private, held beat, held folder or profile: profileVisible false from SQL) or a link that needs its token: null each
  const priv = await world({ facts: { beat: beat({ profileVisible: false }), doors: [profile] }, rows }).shared.issueSharedAccessMany({ ownerId: OWNER, items });
  assert.deepEqual(priv.map((i) => i.access), [null, null]);
  const linkOnly = await world({ facts: { beat: beat({ profileVisible: true }), doors: [door()] }, rows }).shared.issueSharedAccessMany({ ownerId: OWNER, items });
  assert.deepEqual(linkOnly.map((i) => i.access), [null, null]);
  const gone = await world({ facts: { beat: null, doors: [] }, rows }).shared.issueSharedAccessMany({ ownerId: OWNER, items });
  assert.deepEqual(gone.map((i) => i.access), [null, null]);
  // the owner never comes through here (D4)
  await assert.rejects(pub.shared.issueSharedAccessMany({ viewerId: OWNER, ownerId: OWNER, items }), (e) => e.code === 'NOT_FOUND');
});

test('issueSharedAccessMany: input checked before any read (400)', async () => {
  const w = world();
  const ok = { ownerId: OWNER, doorToken: TOKEN, items: [{ beatId: BEAT, slotKey: 'MASTER' }] };
  const bad = [
    [{ doorToken: 42 }, 'DOOR_TOKEN'], [{ doorToken: 'short' }, 'DOOR_TOKEN'], [{ ownerId: '' }, 'OWNER_ID'], [{ viewerId: '' }, 'VIEWER_ID'],
    [{ items: null }, 'ITEMS'], [{ items: Array.from({ length: 49 }, () => ok.items[0]) }, 'ITEMS'], [{ items: [{ beatId: BEAT, slotKey: 'WAV' }] }, 'ITEMS'], [{ items: [{ beatId: '', slotKey: 'MASTER' }] }, 'ITEMS'],
  ];
  for (const [over, reason] of bad) {
    await assert.rejects(w.shared.issueSharedAccessMany({ ...ok, ...over }), (e) => e.code === 'INPUT_INVALID' && e.status === 400 && e.detail.reason === reason, reason);
  }
  assert.deepEqual(w.log, []);
});
