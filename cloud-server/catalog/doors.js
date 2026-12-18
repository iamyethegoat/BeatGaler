'use strict';
// Ola 2 · Doors base (DISENO-OLA2 §5): the single rule that decides whether a viewer may listen to or download a beat.
// Pure: no SQL, no I/O, no implicit clock. The caller (door-store / shared-media) loads the facts inside the owner's snapshot and answers
// 404 NOT_FOUND for any deny, so a denied beat and a missing beat look the same. Malformed facts throw DoorInputError: never fail open.
//
// The rule (owner decision):
//  - The beat must be ACTIVE; otherwise nobody gets it, owner included (as media.issueAccess does today).
//  - The owner always listens and downloads.
//  - A door is usable when it is ACTIVE (never PAUSED or REVOKED), inside its window [startsAt, expiresAt), covers the beat (kind scope PROFILE_PUBLIC:
//    beat.profileVisible; scope ITEMS: coversBeat), was reached with its token when its kind needs one (tokenMatch), and the viewer
//    passes it (OPEN, or RESTRICTED with a member match; an anonymous viewer is never a member).
//  - What a door opens (owner, 2026-12-18): any usable door opens MASTER and ARTWORK (listen and download the MP3 with its tags and cover).
//    PROJECT and FILES:n (stems, project) only through a door whose kind grants all files (grantsAllFiles: PURCHASE and COWORK). The verdict
//    says it in `allFiles` (any usable door of such a kind; the owner always); slotGranted(verdict, slotKey) applies it to one file.

const kindRow = (priority, scope, restrictedOnly, needsToken, requiresFriend, grantsAllFiles) =>
  Object.freeze({ priority, scope, restrictedOnly, needsToken, requiresFriend, grantsAllFiles });

// One row per door kind; mirrors access_door_kinds (migrations through 0084, checked by a test).
//   priority: the door `via` names when several qualify (lower first).
//   scope: what the door covers. restrictedOnly: the door can only be RESTRICTED. needsToken: usable only when reached by its token.
//   requiresFriend: membership also requires a current friendship between owner and viewer.
//   grantsAllFiles: the door also opens PROJECT and FILES:n; every other door opens only LISTEN_SLOTS.
const DOOR_KINDS = Object.freeze({
  PURCHASE: kindRow(10, 'ITEMS', true, false, false, true),
  COWORK: kindRow(20, 'ITEMS', true, false, false, true),
  INBOX: kindRow(30, 'ITEMS', true, false, true, false),
  PACK: kindRow(40, 'ITEMS', false, true, false, false),
  LINK: kindRow(50, 'ITEMS', false, true, false, false),
  PROFILE: kindRow(60, 'PROFILE_PUBLIC', false, false, false, false),
});
// The files any usable door opens: the MP3 and its cover.
const LISTEN_SLOTS = Object.freeze(['MASTER', 'ARTWORK']);

const BEAT_STATES = new Set(['ACTIVE', 'TRASH', 'PURGING', 'PURGED']);
const DOOR_MODES = new Set(['OPEN', 'RESTRICTED']);
const DOOR_SCOPES = new Set(['ITEMS', 'PROFILE_PUBLIC']);
const DOOR_STATES = new Set(['ACTIVE', 'PAUSED', 'REVOKED']); // PAUSED (Ola 3): a pack or link turned off; like REVOKED, it never serves

// Why the verdict came out as it did. For logs and metrics only: the client sees 404 for every deny.
const REASONS = Object.freeze({
  OWNER: 'OWNER', DOOR: 'DOOR', BEAT_NOT_ACTIVE: 'BEAT_NOT_ACTIVE', NO_DOOR: 'NO_DOOR',
});

// A caller bug (facts built wrong), not a client error: the catalog router answers 500 for it without detail.
class DoorInputError extends Error {
  constructor(field, reason) {
    super(`door decision input is invalid (${field}: ${reason})`);
    this.name = 'DoorInputError';
    this.code = 'DOOR_INPUT_INVALID';
    this.detail = Object.freeze({ field, reason });
  }
}

const fail = (field, reason) => { throw new DoorInputError(field, reason); };
const describe = (v) => (typeof v === 'string' ? JSON.stringify(v.slice(0, 64)) : v === null ? 'null' : typeof v);
const isId = (v) => typeof v === 'string' && v.length > 0;

function oneOf(set, value, field) {
  if (typeof value !== 'string' || !set.has(value)) fail(field, `unknown value ${describe(value)}`);
  return value;
}
function bool(value, field) {
  if (typeof value !== 'boolean') fail(field, `must be a boolean, got ${describe(value)}`);
  return value;
}
// A fact that decides this door must be a boolean; elsewhere it may be absent, but never of another type.
function boolIf(required, value, field) {
  if (required || value !== undefined) bool(value, field);
}
function instant(value, field, optional) {
  if (value === null || value === undefined) return optional ? null : fail(field, 'is required');
  const ms = value instanceof Date ? value.getTime() : value;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) fail(field, 'must be a valid Date or epoch milliseconds');
  return ms;
}

// `kinds` defaults to DOOR_KINDS; a Map or plain object with the same rows may be injected (e.g. read from access_door_kinds).
function kindLookup(kinds) {
  if (kinds === undefined) kinds = DOOR_KINDS;
  if (kinds instanceof Map) return (kind) => kinds.get(kind);
  if (kinds && typeof kinds === 'object' && !Array.isArray(kinds)) return (kind) => (Object.hasOwn(kinds, kind) ? kinds[kind] : undefined);
  return fail('kinds', 'must be a Map or an object keyed by kind');
}
function kindOf(lookup, kind, field) {
  const row = typeof kind === 'string' ? lookup(kind) : undefined;
  if (row === undefined) fail(field, `unknown kind ${describe(kind)}`);
  if (!row || !Number.isSafeInteger(row.priority) || !DOOR_SCOPES.has(row.scope)
    || ![row.restrictedOnly, row.needsToken, row.requiresFriend, row.grantsAllFiles].every((v) => typeof v === 'boolean')) {
    fail(`kinds.${kind}`, 'needs priority (integer), scope (ITEMS | PROFILE_PUBLIC) and boolean restrictedOnly, needsToken, requiresFriend, grantsAllFiles');
  }
  return row;
}

function readDoor(door, at, lookup, ownerId) {
  if (!door || typeof door !== 'object') fail(at, 'must be an object');
  if (!isId(door.doorId)) fail(`${at}.doorId`, 'must be a non-empty string');
  // A door only ever opens its owner's beats: a door of another owner here is a caller bug, not a closed door.
  if (door.ownerId !== ownerId) fail(`${at}.ownerId`, 'must be the beat owner');
  const kind = kindOf(lookup, door.kind, `${at}.kind`);
  const mode = oneOf(DOOR_MODES, door.mode, `${at}.mode`);
  if (kind.restrictedOnly && mode !== 'RESTRICTED') fail(`${at}.mode`, `${door.kind} doors are always RESTRICTED`);
  oneOf(DOOR_STATES, door.state, `${at}.state`);
  boolIf(mode === 'RESTRICTED', door.memberMatch, `${at}.memberMatch`);
  boolIf(kind.scope === 'ITEMS', door.coversBeat, `${at}.coversBeat`);
  boolIf(kind.requiresFriend, door.friendMatch, `${at}.friendMatch`);
  boolIf(kind.needsToken, door.tokenMatch, `${at}.tokenMatch`);
  return { door, kind, startsAt: instant(door.startsAt, `${at}.startsAt`, true), expiresAt: instant(door.expiresAt, `${at}.expiresAt`, true) };
}

function usable({ door, kind, startsAt, expiresAt }, viewerId, beat, now) {
  if (door.state !== 'ACTIVE') return false;
  if ((startsAt !== null && now < startsAt) || (expiresAt !== null && now >= expiresAt)) return false;
  if (kind.requiresFriend && (viewerId === null || !door.friendMatch)) return false;
  if (kind.needsToken && door.tokenMatch !== true) return false;
  const covers = kind.scope === 'PROFILE_PUBLIC' ? beat.profileVisible : door.coversBeat;
  const passes = door.mode === 'OPEN' || (viewerId !== null && door.memberMatch === true);
  return covers && passes;
}

// Fixed priority by kind, then the lowest doorId: the same facts always name the same door, whatever their order.
function preferred(current, candidate) {
  if (!current) return candidate;
  const d = candidate.kind.priority - current.kind.priority;
  return d < 0 || (d === 0 && candidate.door.doorId < current.door.doorId) ? candidate : current;
}

function verdict(allowed, via, reason, allFiles) {
  return Object.freeze({ allowed, via, reason, allFiles });
}

// One usable door grants playback and download of LISTEN_SLOTS; all files only the owner or a usable door whose kind grants them.
// Privacy only controls profile visibility.
function decideAccess({ viewerId, beat, doors, kinds, now } = {}) {
  // Every fact is checked before deciding, so a malformed row throws whatever the outcome would have been.
  if (viewerId !== null && !isId(viewerId)) fail('viewerId', 'must be null (anonymous) or a non-empty string');
  if (!beat || typeof beat !== 'object') fail('beat', 'must be an object');
  if (!isId(beat.ownerId)) fail('beat.ownerId', 'must be a non-empty string');
  oneOf(BEAT_STATES, beat.state, 'beat.state');
  bool(beat.profileVisible, 'beat.profileVisible');
  const at = instant(now, 'now', false);
  if (!Array.isArray(doors)) fail('doors', 'must be an array');
  const lookup = kindLookup(kinds);
  const facts = [];
  const seen = new Set();
  for (let i = 0; i < doors.length; i++) { // indexed, so a hole in a sparse array is a missing door, not a skipped one
    const fact = readDoor(doors[i], `doors[${i}]`, lookup, beat.ownerId);
    if (seen.has(fact.door.doorId)) fail(`doors[${i}].doorId`, 'appears twice');
    seen.add(fact.door.doorId);
    facts.push(fact);
  }

  if (beat.state !== 'ACTIVE') return verdict(false, null, REASONS.BEAT_NOT_ACTIVE, false);
  if (viewerId === beat.ownerId) return verdict(true, 'OWNER', REASONS.OWNER, true);

  let chosen = null;
  let allFiles = false;
  for (const fact of facts) {
    if (!usable(fact, viewerId, beat, at)) continue;
    chosen = preferred(chosen, fact);
    allFiles ||= fact.kind.grantsAllFiles;
  }
  if (!chosen) return verdict(false, null, REASONS.NO_DOOR, false);
  return verdict(true, Object.freeze({ doorId: chosen.door.doorId, kind: chosen.door.kind }), REASONS.DOOR, allFiles);
}

// Whether a verdict of decideAccess opens the file in `slotKey`: LISTEN_SLOTS with any grant, every other slot only with allFiles.
function slotGranted(v, slotKey) {
  if (!v || typeof v.allowed !== 'boolean' || typeof v.allFiles !== 'boolean') fail('verdict', 'must come from decideAccess');
  if (typeof slotKey !== 'string' || slotKey.length === 0) fail('slotKey', `must be a non-empty string, got ${describe(slotKey)}`);
  return v.allowed && (v.allFiles || LISTEN_SLOTS.includes(slotKey));
}

module.exports = { DOOR_KINDS, LISTEN_SLOTS, REASONS, DoorInputError, decideAccess, slotGranted };
