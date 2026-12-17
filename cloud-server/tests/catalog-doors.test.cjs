'use strict';
// Ola 2 · doors base: table-driven check of the single access rule (catalog/doors.js, DISENO-OLA2 §5). Pure: no DB, no network.
// Expected values come from the owner's rule written out here, not from the module's table.
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideAccess, DOOR_KINDS, REASONS, DoorInputError } = require('../catalog/doors');

const KINDS = ['PROFILE', 'LINK', 'PACK', 'INBOX', 'COWORK', 'PURCHASE'];
const SKIPS_BEAT_FLAG = new Set(['COWORK', 'PURCHASE', 'PACK']); // the doors whose download does not need the beat's flag
const RESTRICTED_ONLY = new Set(['PURCHASE', 'COWORK', 'INBOX']); // given to listed people only
const NEEDS_TOKEN = new Set(['PACK', 'LINK']); // shared by link: closed unless the viewer came with the link's token
const PROFILE_SCOPED = new Set(['PROFILE']); // covers the owner's profile-visible beats; every other kind covers its own items
const OWNER = 'u-owner';
const NOW = Date.UTC(2026, 11, 15, 12);
const VIEWERS = {
  owner: { viewerId: OWNER, memberMatch: false },
  anonymous: { viewerId: null, memberMatch: false },
  member: { viewerId: 'u-member', memberMatch: true },
  nonMember: { viewerId: 'u-other', memberMatch: false },
};
const PURPOSES = ['LISTEN', 'DOWNLOAD'];

const beat = (over = {}) => ({ ownerId: OWNER, beatId: 'b-1', state: 'ACTIVE', profileVisible: false, downloadable: false, ...over });
const door = (over = {}) => ({ doorId: 'door-a', ownerId: OWNER, kind: 'PACK', mode: 'OPEN', rights: 'LISTEN', state: 'ACTIVE',
  startsAt: null, expiresAt: null, memberMatch: false, coversBeat: true, tokenMatch: true, friendMatch: true, ...over });
const member = (over = {}) => door({ mode: 'RESTRICTED', memberMatch: true, ...over });
const decide = (over = {}) => decideAccess({ viewerId: null, beat: beat(), doors: [], purpose: 'LISTEN', now: NOW, ...over });
const plain = (r) => ({ ...r, via: r.via && typeof r.via === 'object' ? { ...r.via } : r.via });
const isDoorError = (field) => (e) => e instanceof DoorInputError && e.code === 'DOOR_INPUT_INVALID' && e.detail.field === field;

test('kinds table: six kinds, their scope, restriction, token and beat-flag rows, via order PURCHASE > COWORK > INBOX > PACK > LINK > PROFILE', () => {
  const pick = (field) => KINDS.filter((k) => DOOR_KINDS[k][field] === true).sort();
  assert.deepEqual(Object.keys(DOOR_KINDS).sort(), [...KINDS].sort());
  assert.deepEqual(pick('downloadOverridesBeat'), [...SKIPS_BEAT_FLAG].sort());
  assert.deepEqual(pick('restrictedOnly'), [...RESTRICTED_ONLY].sort());
  assert.deepEqual(pick('needsToken'), [...NEEDS_TOKEN].sort());
  for (const k of KINDS) assert.equal(DOOR_KINDS[k].scope, PROFILE_SCOPED.has(k) ? 'PROFILE_PUBLIC' : 'ITEMS', k);
  assert.deepEqual([...KINDS].sort((a, b) => DOOR_KINDS[a].priority - DOOR_KINDS[b].priority), ['PURCHASE', 'COWORK', 'INBOX', 'PACK', 'LINK', 'PROFILE']);
  assert.ok(Object.isFrozen(DOOR_KINDS) && KINDS.every((k) => Object.isFrozen(DOOR_KINDS[k])));
});

test('matrix: kind × mode × rights × coverage × token × privacy × downloadable × viewer, for both purposes', () => {
  let checked = 0;
  let expectedCount = 0;
  for (const kind of KINDS) {
    const modes = RESTRICTED_ONLY.has(kind) ? ['RESTRICTED'] : ['OPEN', 'RESTRICTED'];
    const coverages = PROFILE_SCOPED.has(kind) ? [undefined] : [true, false];
    const tokens = NEEDS_TOKEN.has(kind) ? [true, false] : [undefined];
    expectedCount += modes.length * 2 * coverages.length * tokens.length * 2 * 2 * 4 * 2;
    for (const mode of modes) for (const rights of ['LISTEN', 'LISTEN_DOWNLOAD']) for (const coversBeat of coverages) for (const tokenMatch of tokens)
      for (const privacy of ['PUBLIC', 'PRIVATE']) for (const downloadable of [false, true]) for (const [who, viewer] of Object.entries(VIEWERS)) {
        const d = door({ doorId: `door-${kind}`, kind, mode, rights, coversBeat, tokenMatch, memberMatch: viewer.memberMatch });
        const b = beat({ profileVisible: privacy === 'PUBLIC', downloadable });
        const isOwner = who === 'owner';
        const covers = PROFILE_SCOPED.has(kind) ? privacy === 'PUBLIC' : coversBeat;
        const reached = !NEEDS_TOKEN.has(kind) || tokenMatch;
        const passes = mode === 'OPEN' || who === 'member';
        const listen = isOwner || (covers && reached && passes);
        const download = isOwner || (listen && rights === 'LISTEN_DOWNLOAD' && (downloadable || SKIPS_BEAT_FLAG.has(kind)));
        for (const purpose of PURPOSES) {
          const allowed = purpose === 'LISTEN' ? listen : download;
          const label = JSON.stringify({ kind, mode, rights, coversBeat, tokenMatch, privacy, downloadable, who, purpose });
          assert.deepEqual(plain(decideAccess({ viewerId: viewer.viewerId, beat: b, doors: [d], purpose, now: NOW })), {
            allowed, listen, download,
            via: !allowed ? null : isOwner ? 'OWNER' : { doorId: d.doorId, kind },
            reason: isOwner ? REASONS.OWNER : allowed ? REASONS.DOOR : listen ? REASONS.DOWNLOAD_NOT_ALLOWED : REASONS.NO_DOOR,
          }, label);
          checked++;
        }
      }
  }
  assert.equal(checked, expectedCount);
});

test('an open link or pack is closed to anyone who did not come with its token, members included', () => {
  for (const kind of NEEDS_TOKEN) for (const [who, viewer] of Object.entries(VIEWERS)) {
    if (who === 'owner') continue;
    for (const mode of ['OPEN', 'RESTRICTED']) {
      const d = door({ kind, mode, tokenMatch: false, memberMatch: viewer.memberMatch, rights: 'LISTEN_DOWNLOAD' });
      const r = decide({ viewerId: viewer.viewerId, beat: beat({ downloadable: true, profileVisible: true }), doors: [d] });
      assert.equal(r.listen, false, `${kind} ${mode} ${who}`);
    }
  }
});

test('a trashed, purging or purged beat is never reachable, not through any door and not by its owner', () => {
  const wide = [
    member({ doorId: 'door-p', kind: 'PURCHASE', rights: 'LISTEN_DOWNLOAD' }),
    member({ doorId: 'door-c', kind: 'COWORK', rights: 'LISTEN_DOWNLOAD' }),
    door({ doorId: 'door-l', kind: 'LINK', rights: 'LISTEN_DOWNLOAD' }),
    door({ doorId: 'door-pr', kind: 'PROFILE', rights: 'LISTEN_DOWNLOAD' }),
  ];
  for (const state of ['TRASH', 'PURGING', 'PURGED']) for (const viewer of Object.values(VIEWERS)) for (const purpose of PURPOSES) {
    const r = decideAccess({ viewerId: viewer.viewerId, beat: beat({ state, profileVisible: true, downloadable: true }), doors: wide, purpose, now: NOW });
    assert.deepEqual(plain(r), { allowed: false, listen: false, download: false, via: null, reason: REASONS.BEAT_NOT_ACTIVE }, `${state} ${viewer.viewerId} ${purpose}`);
  }
});

test('Cowork, purchase and pack download without the beat flag; link, inbox and profile need it; none downloads without door rights', () => {
  const ROWS = [ // kind, door rights, beat downloadable → download
    ['COWORK', 'LISTEN_DOWNLOAD', false, true], ['PURCHASE', 'LISTEN_DOWNLOAD', false, true],
    ['INBOX', 'LISTEN_DOWNLOAD', false, false], ['PACK', 'LISTEN_DOWNLOAD', false, true],
    ['LINK', 'LISTEN_DOWNLOAD', false, false], ['LINK', 'LISTEN_DOWNLOAD', true, true], ['PROFILE', 'LISTEN_DOWNLOAD', false, false],
    ['INBOX', 'LISTEN_DOWNLOAD', true, true], ['COWORK', 'LISTEN', true, false], ['PURCHASE', 'LISTEN', false, false],
    ['PACK', 'LISTEN', true, false], ['LINK', 'LISTEN', true, false],
  ];
  for (const [kind, rights, downloadable, expected] of ROWS) {
    const r = decide({ viewerId: 'u-member', beat: beat({ downloadable, profileVisible: true }), purpose: 'DOWNLOAD',
      doors: [member({ doorId: 'door-x', kind, rights })] });
    assert.equal(r.listen, true, kind);
    assert.equal(r.download, expected, `${kind} ${rights} downloadable=${downloadable}`);
    assert.equal(r.reason, expected ? REASONS.DOOR : REASONS.DOWNLOAD_NOT_ALLOWED);
  }
});

test('a private beat inside an open Quick Pack plays for anyone with the link, while the public profile does not reach it', () => {
  const b = beat({ profileVisible: false, downloadable: true });
  const pack = door({ doorId: 'door-pack', kind: 'PACK', rights: 'LISTEN_DOWNLOAD' });
  const profile = door({ doorId: 'door-profile', kind: 'PROFILE', rights: 'LISTEN_DOWNLOAD' });
  for (const purpose of PURPOSES) {
    assert.deepEqual(plain(decide({ beat: b, doors: [profile, pack], purpose })),
      { allowed: true, listen: true, download: true, via: { doorId: 'door-pack', kind: 'PACK' }, reason: REASONS.DOOR });
    assert.deepEqual(plain(decide({ beat: b, doors: [profile], purpose })),
      { allowed: false, listen: false, download: false, via: null, reason: REASONS.NO_DOOR });
  }
});

test('no doors: only the owner gets in', () => {
  for (const [who, viewer] of Object.entries(VIEWERS)) for (const purpose of PURPOSES) {
    const r = plain(decide({ viewerId: viewer.viewerId, beat: beat({ profileVisible: true, downloadable: true }), purpose }));
    assert.deepEqual(r, who === 'owner'
      ? { allowed: true, listen: true, download: true, via: 'OWNER', reason: REASONS.OWNER }
      : { allowed: false, listen: false, download: false, via: null, reason: REASONS.NO_DOOR }, `${who} ${purpose}`);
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
    assert.equal(decide({ viewerId, doors: [door(over)] }).listen, listen, JSON.stringify({ over, viewerId }));
  }
});

test('a PAUSED pack or link never serves, to anyone who came with its token, for any purpose; turned on again it serves as before; the owner is not affected', () => {
  for (const kind of NEEDS_TOKEN) for (const rights of ['LISTEN', 'LISTEN_DOWNLOAD']) for (const purpose of PURPOSES) for (const [who, viewer] of Object.entries(VIEWERS)) {
    const b = beat({ downloadable: true, profileVisible: true });
    const paused = plain(decide({ viewerId: viewer.viewerId, beat: b, doors: [door({ kind, rights, state: 'PAUSED', memberMatch: viewer.memberMatch })], purpose }));
    const label = JSON.stringify({ kind, rights, purpose, who });
    if (who === 'owner') { assert.equal(paused.allowed, true, label); continue; }
    assert.deepEqual(paused, { allowed: false, listen: false, download: false, via: null, reason: REASONS.NO_DOOR }, label);
    const on = decide({ viewerId: viewer.viewerId, beat: b, doors: [door({ kind, rights, memberMatch: viewer.memberMatch })], purpose });
    assert.equal(on.allowed, purpose === 'LISTEN' || rights === 'LISTEN_DOWNLOAD', label);
  }
  // a paused door next to a usable one does not block it
  const both = [door({ doorId: 'door-a', kind: 'PACK', state: 'PAUSED', rights: 'LISTEN_DOWNLOAD' }), door({ doorId: 'door-b', kind: 'LINK' })];
  assert.deepEqual(plain(decide({ doors: both })).via, { doorId: 'door-b', kind: 'LINK' });
  assert.equal(decide({ doors: both, purpose: 'DOWNLOAD' }).allowed, false);
});

test('several doors: fixed priority by kind, then lowest doorId; listen and download may name different doors; order-free', () => {
  const b = beat({ downloadable: true });
  const doorsFor = (memberMatch) => [ // memberMatch is a per-viewer fact
    door({ doorId: 'door-pack', kind: 'PACK', rights: 'LISTEN_DOWNLOAD' }),
    member({ doorId: 'door-purchase', kind: 'PURCHASE', rights: 'LISTEN', memberMatch }),
    member({ doorId: 'door-cowork', kind: 'COWORK', rights: 'LISTEN_DOWNLOAD', state: 'REVOKED' }),
  ];
  for (const order of [(l) => l, (l) => [...l].reverse()]) {
    const members = order(doorsFor(true));
    assert.deepEqual(decide({ viewerId: 'u-member', beat: b, doors: members, purpose: 'LISTEN' }).via, { doorId: 'door-purchase', kind: 'PURCHASE' });
    assert.deepEqual(decide({ viewerId: 'u-member', beat: b, doors: members, purpose: 'DOWNLOAD' }).via, { doorId: 'door-pack', kind: 'PACK' });
    assert.deepEqual(decide({ viewerId: 'u-other', beat: b, doors: order(doorsFor(false)), purpose: 'LISTEN' }).via, { doorId: 'door-pack', kind: 'PACK' });
  }
  const twins = [door({ doorId: 'door-b', kind: 'LINK' }), door({ doorId: 'door-a', kind: 'LINK' })];
  assert.equal(decide({ doors: twins }).via.doorId, 'door-a');
  assert.equal(decide({ doors: [...twins].reverse() }).via.doorId, 'door-a');
});

test('a new kind is a table row, not code', () => {
  const gift = { requiresFriend: false, priority: 5, downloadOverridesBeat: true, scope: 'ITEMS', restrictedOnly: true, needsToken: false };
  const kinds = new Map([...Object.entries(DOOR_KINDS), ['GIFT', gift]]);
  const doors = [member({ doorId: 'door-gift', kind: 'GIFT', rights: 'LISTEN_DOWNLOAD' }),
    member({ doorId: 'door-purchase', kind: 'PURCHASE', rights: 'LISTEN_DOWNLOAD' })];
  assert.deepEqual(plain(decide({ viewerId: 'u-member', doors, kinds, purpose: 'DOWNLOAD' })),
    { allowed: true, listen: true, download: true, via: { doorId: 'door-gift', kind: 'GIFT' }, reason: REASONS.DOOR });
  assert.throws(() => decide({ viewerId: 'u-member', doors }), isDoorError('doors[0].kind'));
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
    ['unknown rights', { doors: [door({ rights: 'DOWNLOAD' })] }, 'doors[0].rights'],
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
    ['same doorId twice', { doors: [door(), door({ rights: 'LISTEN_DOWNLOAD' })] }, 'doors[1].doorId'],
    ['null door', { doors: [door(), null] }, 'doors[1]'],
    ['hole in a sparse array', { doors: [, door()] }, 'doors[0]'], // eslint-disable-line no-sparse-arrays
    ['doors not an array', { doors: {} }, 'doors'],
    ['unknown beat state', { beat: beat({ state: 'DELETED' }) }, 'beat.state'],
    ['beat missing', { beat: undefined }, 'beat'],
    ['empty ownerId', { beat: beat({ ownerId: '' }) }, 'beat.ownerId'],
    ['profileVisible as "false"', { beat: beat({ profileVisible: 'false' }) }, 'beat.profileVisible'],
    ['downloadable as 0', { beat: beat({ downloadable: 0 }) }, 'beat.downloadable'],
    ['viewerId undefined', { viewerId: undefined }, 'viewerId'],
    ['viewerId empty', { viewerId: '' }, 'viewerId'],
    ['viewerId a number', { viewerId: 7 }, 'viewerId'],
    ['purpose missing', { purpose: undefined }, 'purpose'],
    ['unknown purpose', { purpose: 'PREVIEW' }, 'purpose'],
    ['now missing', { now: undefined }, 'now'],
    ['now NaN', { now: Number.NaN }, 'now'],
    ['kinds row malformed', { kinds: { PACK: { ...DOOR_KINDS.PACK, downloadOverridesBeat: 'yes' } }, doors: [door()] }, 'kinds.PACK'],
    ['kinds row without scope', { kinds: { PACK: { ...DOOR_KINDS.PACK, scope: undefined } }, doors: [door()] }, 'kinds.PACK'],
    ['kinds an array', { kinds: [], doors: [door()] }, 'kinds'],
  ];
  for (const [label, over, field] of INVALID) assert.throws(() => decide(over), isDoorError(field), label);
  assert.throws(() => decideAccess(), isDoorError('viewerId'));
  // Validation runs before any shortcut: a trashed beat or the owner as viewer does not hide a malformed door.
  assert.throws(() => decide({ beat: beat({ state: 'TRASH' }), doors: [door({ kind: 'VIP' })] }), isDoorError('doors[0].kind'));
  assert.throws(() => decide({ viewerId: OWNER, doors: [door({ rights: 'ALL' })] }), isDoorError('doors[0].rights'));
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
  }
  assert.deepEqual(seeded, DOOR_KINDS);
});

test('INBOX requires live friendship for listening and downloading, even for a member', () => {
  const inbox = member({ kind: 'INBOX', rights: 'LISTEN_DOWNLOAD' });
  for (const viewerId of [null, 'friend', OWNER]) for (const downloadable of [false, true]) {
    for (const friendMatch of [true, false, true]) for (const purpose of ['LISTEN', 'DOWNLOAD']) {
      const result = decide({ viewerId, beat: beat({ downloadable }), doors: [{ ...inbox, friendMatch }], purpose });
      const listen = viewerId === OWNER || (viewerId === 'friend' && friendMatch);
      const download = viewerId === OWNER || (listen && downloadable);
      assert.equal(result.listen, listen);
      assert.equal(result.download, download);
      assert.equal(result.allowed, purpose === 'LISTEN' ? listen : download);
    }
  }
  assert.throws(() => decide({ doors: [{ ...inbox, friendMatch: undefined }] }), isDoorError('doors[0].friendMatch'));
});

test('PROFILE follows public visibility and the beat download switch', () => {
  assert.equal(DOOR_KINDS.PROFILE.downloadOverridesBeat, false);
  const profile = door({ kind: 'PROFILE', rights: 'LISTEN_DOWNLOAD' });
  for (const [profileVisible, downloadable, listen, download] of [
    [true, true, true, true], [true, false, true, false], [false, true, false, false], [false, false, false, false],
  ]) {
    const target = { viewerId: 'guest', beat: beat({ profileVisible, downloadable }), doors: [profile] };
    assert.equal(decide(target).allowed, listen);
    assert.equal(decide({ ...target, purpose: 'DOWNLOAD' }).allowed, download);
  }
  for (const patch of [{ state: 'PAUSED' }, { rights: 'LISTEN' }]) {
    assert.equal(decide({ purpose: 'DOWNLOAD', beat: beat({ profileVisible: true, downloadable: true }),
      doors: [{ ...profile, ...patch }] }).allowed, false);
  }
});
