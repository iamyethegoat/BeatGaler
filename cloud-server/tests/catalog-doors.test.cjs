'use strict';
// Ola 2 · doors base: table-driven check of the single access rule (catalog/doors.js, DISENO-OLA2 §5). Pure: no DB, no network.
// Expected values come from the owner's rule written out here, not from the module's table.
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideAccess, slotGranted, DOOR_KINDS, LISTEN_SLOTS, REASONS, DoorInputError } = require('../catalog/doors');

const KINDS = ['PROFILE', 'LINK', 'PACK', 'INBOX', 'COWORK', 'PURCHASE'];
const RESTRICTED_ONLY = new Set(['PURCHASE', 'COWORK', 'INBOX']); // given to listed people only
const NEEDS_TOKEN = new Set(['PACK', 'LINK']); // shared by link: closed unless the viewer came with the link's token
const PROFILE_SCOPED = new Set(['PROFILE']); // covers the owner's profile-visible beats; every other kind covers its own items
// Owner, 2026-12-18: anyone who can listen downloads the MP3 with its tags and cover; stems and project only with a purchase (and a
// collaborator, who edits the original).
const ALL_FILES = new Set(['PURCHASE', 'COWORK']);
const SLOTS = ['MASTER', 'ARTWORK', 'PROJECT', 'FILES:0', 'FILES:12'];
const OWNER = 'u-owner';
const NOW = Date.UTC(2026, 11, 15, 12);
const VIEWERS = {
  owner: { viewerId: OWNER, memberMatch: false },
  anonymous: { viewerId: null, memberMatch: false },
  member: { viewerId: 'u-member', memberMatch: true },
  nonMember: { viewerId: 'u-other', memberMatch: false },
};

const beat = (over = {}) => ({ ownerId: OWNER, beatId: 'b-1', state: 'ACTIVE', profileVisible: false, ...over });
const door = (over = {}) => ({ doorId: 'door-a', ownerId: OWNER, kind: 'PACK', mode: 'OPEN', state: 'ACTIVE',
  startsAt: null, expiresAt: null, memberMatch: false, coversBeat: true, tokenMatch: true, friendMatch: true, ...over });
const member = (over = {}) => door({ mode: 'RESTRICTED', memberMatch: true, ...over });
const decide = (over = {}) => decideAccess({ viewerId: null, beat: beat(), doors: [], now: NOW, ...over });
const plain = (r) => ({ ...r, via: r.via && typeof r.via === 'object' ? { ...r.via } : r.via });
const isDoorError = (field) => (e) => e instanceof DoorInputError && e.code === 'DOOR_INPUT_INVALID' && e.detail.field === field;

test('kinds table: six kinds, their scope, restriction, token rows, via order PURCHASE > COWORK > INBOX > PACK > LINK > PROFILE', () => {
  const pick = (field) => KINDS.filter((k) => DOOR_KINDS[k][field] === true).sort();
  assert.deepEqual(Object.keys(DOOR_KINDS).sort(), [...KINDS].sort());
  assert.deepEqual(pick('restrictedOnly'), [...RESTRICTED_ONLY].sort());
  assert.deepEqual(pick('needsToken'), [...NEEDS_TOKEN].sort());
  assert.deepEqual(pick('grantsAllFiles'), [...ALL_FILES].sort());
  assert.deepEqual([...LISTEN_SLOTS].sort(), ['ARTWORK', 'MASTER']);
  assert.ok(Object.isFrozen(LISTEN_SLOTS));
  for (const k of KINDS) assert.equal(DOOR_KINDS[k].scope, PROFILE_SCOPED.has(k) ? 'PROFILE_PUBLIC' : 'ITEMS', k);
  assert.deepEqual([...KINDS].sort((a, b) => DOOR_KINDS[a].priority - DOOR_KINDS[b].priority), ['PURCHASE', 'COWORK', 'INBOX', 'PACK', 'LINK', 'PROFILE']);
  assert.ok(Object.isFrozen(DOOR_KINDS) && KINDS.every((k) => Object.isFrozen(DOOR_KINDS[k])));
});

test('matrix: kind × mode × coverage × token × privacy × viewer', () => {
  let checked = 0;
  let expectedCount = 0;
  for (const kind of KINDS) {
    const modes = RESTRICTED_ONLY.has(kind) ? ['RESTRICTED'] : ['OPEN', 'RESTRICTED'];
    const coverages = PROFILE_SCOPED.has(kind) ? [undefined] : [true, false];
    const tokens = NEEDS_TOKEN.has(kind) ? [true, false] : [undefined];
    expectedCount += modes.length * coverages.length * tokens.length * 2 * Object.keys(VIEWERS).length;
    for (const mode of modes) for (const coversBeat of coverages) for (const tokenMatch of tokens)
      for (const privacy of ['PUBLIC', 'PRIVATE']) for (const [who, viewer] of Object.entries(VIEWERS)) {
        const d = door({ doorId: `door-${kind}`, kind, mode, coversBeat, tokenMatch, memberMatch: viewer.memberMatch });
        const b = beat({ profileVisible: privacy === 'PUBLIC' });
        const isOwner = who === 'owner';
        const covers = PROFILE_SCOPED.has(kind) ? privacy === 'PUBLIC' : coversBeat;
        const reached = !NEEDS_TOKEN.has(kind) || tokenMatch;
        const passes = mode === 'OPEN' || who === 'member';
        const allowed = isOwner || (covers && reached && passes);
        const label = JSON.stringify({ kind, mode, coversBeat, tokenMatch, privacy, who });
        assert.deepEqual(plain(decideAccess({ viewerId: viewer.viewerId, beat: b, doors: [d], now: NOW })), {
          allowed,
          via: !allowed ? null : isOwner ? 'OWNER' : { doorId: d.doorId, kind },
          reason: isOwner ? REASONS.OWNER : allowed ? REASONS.DOOR : REASONS.NO_DOOR,
          allFiles: isOwner || (allowed && ALL_FILES.has(kind)),
        }, label);
        checked++;
      }
  }
  assert.equal(checked, expectedCount);
});

test('an open link or pack is closed to anyone who did not come with its token, members included', () => {
  for (const kind of NEEDS_TOKEN) for (const [who, viewer] of Object.entries(VIEWERS)) {
    if (who === 'owner') continue;
    for (const mode of ['OPEN', 'RESTRICTED']) {
      const d = door({ kind, mode, tokenMatch: false, memberMatch: viewer.memberMatch });
      const r = decide({ viewerId: viewer.viewerId, beat: beat({ profileVisible: true }), doors: [d] });
      assert.equal(r.allowed, false, `${kind} ${mode} ${who}`);
    }
  }
});

test('a trashed, purging or purged beat is never reachable, not through any door and not by its owner', () => {
  const wide = [
    member({ doorId: 'door-p', kind: 'PURCHASE' }),
    member({ doorId: 'door-c', kind: 'COWORK' }),
    door({ doorId: 'door-l', kind: 'LINK' }),
    door({ doorId: 'door-pr', kind: 'PROFILE' }),
  ];
  for (const state of ['TRASH', 'PURGING', 'PURGED']) for (const viewer of Object.values(VIEWERS)) {
    const r = decideAccess({ viewerId: viewer.viewerId, beat: beat({ state, profileVisible: true }), doors: wide, now: NOW });
    assert.deepEqual(plain(r), { allowed: false, via: null, reason: REASONS.BEAT_NOT_ACTIVE, allFiles: false }, `${state} ${viewer.viewerId}`);
    for (const slot of SLOTS) assert.equal(slotGranted(r, slot), false, `${state} ${slot}`);
  }
});

test('a private beat inside an open Quick Pack plays for anyone with the link, while the public profile does not reach it', () => {
  const b = beat({ profileVisible: false });
  const pack = door({ doorId: 'door-pack', kind: 'PACK' });
  const profile = door({ doorId: 'door-profile', kind: 'PROFILE' });
  assert.deepEqual(plain(decide({ beat: b, doors: [profile, pack] })),
    { allowed: true, via: { doorId: 'door-pack', kind: 'PACK' }, reason: REASONS.DOOR, allFiles: false });
  assert.deepEqual(plain(decide({ beat: b, doors: [profile] })),
    { allowed: false, via: null, reason: REASONS.NO_DOOR, allFiles: false });
});

test('no doors: only the owner gets in', () => {
  for (const [who, viewer] of Object.entries(VIEWERS)) {
    const r = plain(decide({ viewerId: viewer.viewerId, beat: beat({ profileVisible: true }) }));
    assert.deepEqual(r, who === 'owner'
      ? { allowed: true, via: 'OWNER', reason: REASONS.OWNER, allFiles: true }
      : { allowed: false, via: null, reason: REASONS.NO_DOOR, allFiles: false }, `${who}`);
  }
});

test('door life: paused (Ola 3), revoked, time window [startsAt, expiresAt), not covering, no token, anonymous never a member', () => {
  const ROWS = [
    [{}, null, true], [{ state: 'REVOKED' }, null, false], [{ state: 'PAUSED' }, null, false], [{ coversBeat: false }, null, false], [{ tokenMatch: false }, null, false],
    [{ startsAt: NOW + 1 }, null, false], [{ startsAt: NOW }, null, true], [{ startsAt: new Date(NOW - 1) }, null, true],
    [{ expiresAt: NOW }, null, false], [{ expiresAt: NOW + 1 }, null, true], [{ expiresAt: new Date(NOW - 60_000) }, null, false],
    [{ startsAt: NOW - 10, expiresAt: NOW + 10 }, null, true],
    [{ mode: 'RESTRICTED', memberMatch: true }, 'u-member', true], [{ mode: 'RESTRICTED', memberMatch: false }, 'u-member', false],
    [{ mode: 'RESTRICTED', memberMatch: true }, null, false], // inconsistent fact for an anonymous viewer: still closed
  ];
  for (const [over, viewerId, listen] of ROWS) {
    assert.equal(decide({ viewerId, doors: [door(over)] }).allowed, listen, JSON.stringify({ over, viewerId }));
  }
});

test('a PAUSED pack or link never serves, to anyone who came with its token; turned on again it serves as before; the owner is not affected', () => {
  for (const kind of NEEDS_TOKEN) for (const [who, viewer] of Object.entries(VIEWERS)) {
    const b = beat({ profileVisible: true });
    const paused = plain(decide({ viewerId: viewer.viewerId, beat: b, doors: [door({ kind, state: 'PAUSED', memberMatch: viewer.memberMatch })] }));
    const label = JSON.stringify({ kind, who });
    if (who === 'owner') { assert.equal(paused.allowed, true, label); continue; }
    assert.deepEqual(paused, { allowed: false, via: null, reason: REASONS.NO_DOOR, allFiles: false }, label);
    const on = decide({ viewerId: viewer.viewerId, beat: b, doors: [door({ kind, memberMatch: viewer.memberMatch })] });
    assert.equal(on.allowed, true, label);
  }
  // a paused door next to a usable one does not block it
  const both = [door({ doorId: 'door-a', kind: 'PACK', state: 'PAUSED' }), door({ doorId: 'door-b', kind: 'LINK' })];
  assert.deepEqual(plain(decide({ doors: both })).via, { doorId: 'door-b', kind: 'LINK' });
});

test('several doors: fixed priority by kind, then lowest doorId; order-free', () => {
  const b = beat();
  const doorsFor = (memberMatch) => [ // memberMatch is a per-viewer fact
    door({ doorId: 'door-pack', kind: 'PACK' }),
    member({ doorId: 'door-purchase', kind: 'PURCHASE', memberMatch }),
    member({ doorId: 'door-cowork', kind: 'COWORK', state: 'REVOKED' }),
  ];
  for (const order of [(l) => l, (l) => [...l].reverse()]) {
    const members = order(doorsFor(true));
    assert.deepEqual(decide({ viewerId: 'u-member', beat: b, doors: members }).via, { doorId: 'door-purchase', kind: 'PURCHASE' });
    assert.deepEqual(decide({ viewerId: 'u-other', beat: b, doors: order(doorsFor(false)) }).via, { doorId: 'door-pack', kind: 'PACK' });
  }
  const twins = [door({ doorId: 'door-b', kind: 'LINK' }), door({ doorId: 'door-a', kind: 'LINK' })];
  assert.equal(decide({ doors: twins }).via.doorId, 'door-a');
  assert.equal(decide({ doors: [...twins].reverse() }).via.doorId, 'door-a');
});

test('a new kind is a table row, not code', () => {
  const gift = { requiresFriend: false, priority: 5, scope: 'ITEMS', restrictedOnly: true, needsToken: false, grantsAllFiles: false };
  const kinds = new Map([...Object.entries(DOOR_KINDS), ['GIFT', gift]]);
  const doors = [member({ doorId: 'door-gift', kind: 'GIFT' }),
    member({ doorId: 'door-purchase', kind: 'PURCHASE' })];
  assert.deepEqual(plain(decide({ viewerId: 'u-member', doors, kinds })),
    { allowed: true, via: { doorId: 'door-gift', kind: 'GIFT' }, reason: REASONS.DOOR, allFiles: true }, 'the purchase still opens every file');
  assert.equal(decide({ viewerId: 'u-member', doors: doors.slice(0, 1), kinds }).allFiles, false);
  const stems = new Map([...kinds, ['GIFT', { ...gift, grantsAllFiles: true }]]);
  assert.equal(decide({ viewerId: 'u-member', doors: doors.slice(0, 1), kinds: stems }).allFiles, true, 'what a kind opens is its row');
  assert.throws(() => decide({ viewerId: 'u-member', doors }), isDoorError('doors[0].kind'));
});

test('what a door opens: every usable door the MP3 and its cover; stems and project only a purchase or a collaboration; the owner all', () => {
  const b = beat({ profileVisible: true });
  const cases = [ // label, viewer, doors, slots opened
    ['owner, no door', OWNER, [], SLOTS],
    ['profile', null, [door({ doorId: 'door-pr', kind: 'PROFILE' })], ['MASTER', 'ARTWORK']],
    ['link', null, [door({ doorId: 'door-l', kind: 'LINK' })], ['MASTER', 'ARTWORK']],
    ['pack', 'u-member', [door({ doorId: 'door-pk', kind: 'PACK' })], ['MASTER', 'ARTWORK']],
    ['inbox', 'u-member', [member({ doorId: 'door-i', kind: 'INBOX' })], ['MASTER', 'ARTWORK']],
    ['purchase', 'u-member', [member({ doorId: 'door-p', kind: 'PURCHASE' })], SLOTS],
    ['cowork', 'u-member', [member({ doorId: 'door-c', kind: 'COWORK' })], SLOTS],
    ['inbox and a purchase', 'u-member', [member({ doorId: 'door-i', kind: 'INBOX' }), member({ doorId: 'door-p', kind: 'PURCHASE' })], SLOTS],
    ['link and a revoked purchase', 'u-member', [door({ doorId: 'door-l', kind: 'LINK' }), member({ doorId: 'door-p', kind: 'PURCHASE', state: 'REVOKED' })], ['MASTER', 'ARTWORK']],
    ['link and an expired cowork', 'u-member', [door({ doorId: 'door-l', kind: 'LINK' }), member({ doorId: 'door-c', kind: 'COWORK', expiresAt: NOW })], ['MASTER', 'ARTWORK']],
    ['profile and a purchase for someone else', 'u-other', [door({ doorId: 'door-pr', kind: 'PROFILE' }), member({ doorId: 'door-p', kind: 'PURCHASE', memberMatch: false })], ['MASTER', 'ARTWORK']],
    ['a purchase for someone else only', 'u-other', [member({ doorId: 'door-p', kind: 'PURCHASE', memberMatch: false })], []],
  ];
  for (const [label, viewerId, doors, opened] of cases) {
    const v = decide({ viewerId, beat: b, doors });
    assert.deepEqual(SLOTS.filter((slot) => slotGranted(v, slot)), opened, label);
  }
  assert.throws(() => slotGranted({ allowed: true }, 'MASTER'), isDoorError('verdict'));
  assert.throws(() => slotGranted(decide({ viewerId: OWNER }), ''), isDoorError('slotKey'));
});

test('the verdict is frozen', () => {
  const r = decide({ doors: [door()] });
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.via));
});

test('invalid facts throw DoorInputError (never a verdict), even when the beat is trashed or the viewer is the owner', () => {
  const INVALID = [ // label, overrides for decide(), field named by the error
    ['unknown kind', { doors: [door({ kind: 'VIP' })] }, 'doors[0].kind'],
    ['kind in lower case', { doors: [door({ kind: 'pack' })] }, 'doors[0].kind'],
    ['prototype key as kind', { doors: [door({ kind: '__proto__' })] }, 'doors[0].kind'],
    ['inherited key as kind', { doors: [door({ kind: 'constructor' })] }, 'doors[0].kind'],
    ['kind missing', { doors: [door({ kind: undefined })] }, 'doors[0].kind'],
    ['door of another owner', { doors: [door({ ownerId: 'u-other' })] }, 'doors[0].ownerId'],
    ['door without owner', { doors: [door({ ownerId: undefined })] }, 'doors[0].ownerId'],
    ['unknown mode', { doors: [door({ mode: 'PUBLIC' })] }, 'doors[0].mode'],
    ['open purchase door', { doors: [door({ kind: 'PURCHASE' })] }, 'doors[0].mode'],
    ['open cowork door', { doors: [door({ kind: 'COWORK' })] }, 'doors[0].mode'],
    ['open inbox door', { doors: [door({ kind: 'INBOX' })] }, 'doors[0].mode'],
    ['unknown door state', { doors: [door({ state: 'OFF' })] }, 'doors[0].state'],
    ['restricted door without memberMatch', { doors: [door({ mode: 'RESTRICTED', memberMatch: undefined })] }, 'doors[0].memberMatch'],
    ['memberMatch as a string', { doors: [door({ mode: 'RESTRICTED', memberMatch: 'true' })] }, 'doors[0].memberMatch'],
    ['items door without coversBeat', { doors: [door({ coversBeat: undefined })] }, 'doors[0].coversBeat'],
    ['coversBeat as a number on a profile door', { doors: [door({ kind: 'PROFILE', coversBeat: 1 })] }, 'doors[0].coversBeat'],
    ['link door without tokenMatch', { doors: [door({ kind: 'LINK', tokenMatch: undefined })] }, 'doors[0].tokenMatch'],
    ['tokenMatch as a string', { doors: [door({ tokenMatch: 'yes' })] }, 'doors[0].tokenMatch'],
    ['startsAt as text', { doors: [door({ startsAt: '2026-01-01' })] }, 'doors[0].startsAt'],
    ['expiresAt invalid Date', { doors: [door({ expiresAt: new Date('x') })] }, 'doors[0].expiresAt'],
    ['empty doorId', { doors: [door({ doorId: '' })] }, 'doors[0].doorId'],
    ['same doorId twice', { doors: [door(), door()] }, 'doors[1].doorId'],
    ['null door', { doors: [door(), null] }, 'doors[1]'],
    ['hole in a sparse array', { doors: [, door()] }, 'doors[0]'], // eslint-disable-line no-sparse-arrays
    ['doors not an array', { doors: {} }, 'doors'],
    ['unknown beat state', { beat: beat({ state: 'DELETED' }) }, 'beat.state'],
    ['beat missing', { beat: undefined }, 'beat'],
    ['empty ownerId', { beat: beat({ ownerId: '' }) }, 'beat.ownerId'],
    ['profileVisible as "false"', { beat: beat({ profileVisible: 'false' }) }, 'beat.profileVisible'],
    ['viewerId undefined', { viewerId: undefined }, 'viewerId'],
    ['viewerId empty', { viewerId: '' }, 'viewerId'],
    ['viewerId a number', { viewerId: 7 }, 'viewerId'],
    ['now missing', { now: undefined }, 'now'],
    ['now NaN', { now: Number.NaN }, 'now'],
    ['kinds row malformed', { kinds: { PACK: { ...DOOR_KINDS.PACK, requiresFriend: 'yes' } }, doors: [door()] }, 'kinds.PACK'],
    ['kinds row without scope', { kinds: { PACK: { ...DOOR_KINDS.PACK, scope: undefined } }, doors: [door()] }, 'kinds.PACK'],
    ['kinds row without grantsAllFiles', { kinds: { PACK: { ...DOOR_KINDS.PACK, grantsAllFiles: undefined } }, doors: [door()] }, 'kinds.PACK'],
    ['kinds an array', { kinds: [], doors: [door()] }, 'kinds'],
  ];
  for (const [label, over, field] of INVALID) assert.throws(() => decide(over), isDoorError(field), label);
  assert.throws(() => decideAccess(), isDoorError('viewerId'));
  // Validation runs before any shortcut: a trashed beat or the owner as viewer does not hide a malformed door.
  assert.throws(() => decide({ beat: beat({ state: 'TRASH' }), doors: [door({ kind: 'VIP' })] }), isDoorError('doors[0].kind'));
  assert.throws(() => decide({ viewerId: OWNER, doors: [door({ mode: 'ALL' })] }), isDoorError('doors[0].mode'));
});

test('the migrations seed (and later update) access_door_kinds with exactly the rows of DOOR_KINDS', () => {
  const { listMigrations } = require('../postgres-migrations');
  const literal = (v) => (v === 'true' ? true : v === 'false' ? false : /^'.*'$/.test(v) ? v.slice(1, -1) : Number(v));
  const camel = (column) => column.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const seeded = {};
  for (const { sql } of listMigrations()) {
    for (const [, column, value] of sql.matchAll(/ALTER TABLE access_door_kinds ADD COLUMN (\w+) \w+ NOT NULL DEFAULT ([^ ;]+)/g)) {
      for (const row of Object.values(seeded)) row[camel(column)] = literal(value);
    }
    for (const [, column, value, kind] of sql.matchAll(/UPDATE access_door_kinds SET (\w+) = ([^ ]+) WHERE kind = '([^']+)';/g)) seeded[kind][camel(column)] = literal(value);
    for (const [, columnList, values] of sql.matchAll(/INSERT INTO access_door_kinds\s*\(([^)]*)\)\s*VALUES([^;]*);/g)) {
      const columns = columnList.split(',').map((c) => c.trim());
      for (const [, tuple] of values.matchAll(/\(([^)]*)\)/g)) {
        const { kind, introduced_in: _introducedIn, ...row } = Object.fromEntries(tuple.split(',').map((v, i) => [columns[i], literal(v.trim())]));
        assert.ok(!Object.hasOwn(seeded, kind), `kind ${kind} is seeded once`);
        seeded[kind] = Object.fromEntries(Object.entries(row).map(([column, v]) => [camel(column), v]));
      }
    }
    for (const [, column, value, kinds] of sql.matchAll(/UPDATE access_door_kinds SET (\w+) = ([^ ]+) WHERE kind IN \(([^)]*)\);/g)) {
      for (const kind of kinds.split(',').map((k) => literal(k.trim()))) {
        assert.ok(Object.hasOwn(seeded, kind), `kind ${kind} is seeded before it is updated`);
        seeded[kind][camel(column)] = literal(value);
      }
    }
    for (const [, column] of sql.matchAll(/ALTER TABLE access_door_kinds DROP COLUMN (\w+)/g)) {
      for (const row of Object.values(seeded)) delete row[camel(column)];
    }
  }
  assert.deepEqual(seeded, DOOR_KINDS);
});

test('INBOX requires live friendship for listening and downloading, even for a member', () => {
  const inbox = member({ kind: 'INBOX' });
  for (const viewerId of [null, 'friend', OWNER]) {
    for (const friendMatch of [true, false, true]) {
      const result = decide({ viewerId, beat: beat(), doors: [{ ...inbox, friendMatch }] });
      const listen = viewerId === OWNER || (viewerId === 'friend' && friendMatch);
      assert.equal(result.allowed, listen);
    }
  }
  assert.throws(() => decide({ doors: [{ ...inbox, friendMatch: undefined }] }), isDoorError('doors[0].friendMatch'));
});


test('PROFILE needs public visibility and an active door', () => {
  const profile = door({ kind: 'PROFILE' });
  for (const profileVisible of [true, false]) {
    const target = { viewerId: 'guest', beat: beat({ profileVisible }) };
    assert.equal(decide({ ...target, doors: [profile] }).allowed, profileVisible);
    assert.equal(decide({ ...target, doors: [{ ...profile, state: 'PAUSED' }] }).allowed, false);
  }
});
