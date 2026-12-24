'use strict';
// Ola 5 · Inbox notice kinds (ADR-0008, §2.4). Mirrors social_notification_kinds (migration 0081, checked by a test): a new kind
// is an INSERT there and a row here.
//   retentionDays: how long an unread notice lives (a read one, at most 30 days more). grouped: one notice per (kind, group key) that
//   counts each event and goes back to the top; its actors live in subject.actorIds.

const kindRow = (retentionDays, grouped) => Object.freeze({ retentionDays, grouped });

const NOTIFICATION_KINDS = Object.freeze({
  COWORK_INVITE: kindRow(7, false),
  FRIEND_REQUEST: kindRow(90, false),
  FRIEND_ACCEPTED: kindRow(30, false),
  BEAT_RECEIVED: kindRow(90, false),
  COPY_SAVED: kindRow(30, true),
  PACK_ACTIVITY: kindRow(30, true),
  LOOK_GIFT: kindRow(90, false), // Ola 8 (0110): una pieza para la foto, regalada por el dueño de BeatGaler
  LOOK_UNLOCK: kindRow(90, false), // Ola 8 (0113): una pieza desbloqueada (una meta cumplida o la pieza del mes)
  SALE: kindRow(90, false), // Ola 7 (0120): vendiste una licencia
  PURCHASE_READY: kindRow(90, false), // Ola 7 (0120): tu compra está lista
});

const MAX_ACTORS = 3;

function notificationKind(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(NOTIFICATION_KINDS, kind)) throw new TypeError(`unknown notification kind: ${String(kind).slice(0, 40)}`);
  return NOTIFICATION_KINDS[kind];
}

// The one merge rule of grouped notices: numbers add up, actorIds keep the newest first (up to 3, without repeats), anything else takes
// the new value. A new actor comes as `actorUserId`, never inside `next`.
function mergeSubject(prev, next, actorUserId) {
  const out = { ...prev };
  for (const [key, value] of Object.entries(next)) {
    if (key === 'actorIds') continue;
    out[key] = typeof value === 'number' && typeof prev[key] === 'number' ? prev[key] + value : value;
  }
  const actors = Array.isArray(prev.actorIds) ? prev.actorIds : [];
  if (actorUserId) out.actorIds = [actorUserId, ...actors.filter((id) => id !== actorUserId)].slice(0, MAX_ACTORS);
  else if (actors.length) out.actorIds = actors;
  return out;
}

// What the Web may offer on a notice (§2.5).
function noticeActions(kind) {
  if (kind === 'FRIEND_REQUEST' || kind === 'COWORK_INVITE') return ['ACCEPT', 'DECLINE'];
  if (kind === 'BEAT_RECEIVED') return ['PLAY', 'SAVE'];
  return [];
}

module.exports = { NOTIFICATION_KINDS, notificationKind, mergeSubject, noticeActions };
