'use strict';
// Ola 5 · Inbox (ADR-0008, §2.4, §2.9). Typed notices per user in social_notifications; the summary version is the ETag the Web
// polls (§2.8). Every write that changes what a user sees bumps their version.
//  - notify / retract / forgetActor run in the CALLER's transaction (graph, catalog): the notice commits or rolls back with its cause.
//  - Lock order, the same for every write: an Inbox's social_inbox_state row before any of its notices, and several Inboxes in id order
//    (lockInboxes, or notify's own upsert for one recipient). No write holds a notice and then waits for a state row, so two writers of
//    one Inbox cannot deadlock. A caller that writes to several Inboxes in one transaction locks them all first (lockInboxes).
//  - summary / list / markRead / dismiss / sweep open their own short transaction (sharedTx).
// Actor user cards and blocked-actor filtering are the HTTP layer's job (S4): here notices carry ids only.

const { sharedTx } = require('../catalog/library-tx');
const { canonicalJson } = require('../catalog/authority');
const { inputInvalid } = require('../catalog/cursor');
const { notificationKind, mergeSubject } = require('./notification-kinds');
const { blockedEitherWay } = require('./graph');

const LIST_DEFAULT = 30;
const LIST_MAX = 50;
const UNREAD_CAP = 99;
const MAX_PER_USER = 500;
const SUBJECT_MAX_BYTES = 4096;
const SEQ_RE = /^[1-9][0-9]{0,15}$/;
const isId = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());

// The next position in the recipient's list: creates the state row on the first notice. Locks the row until the caller commits.
const TAKE_SEQ_SQL = `INSERT INTO social_inbox_state(user_id, next_seq, version) VALUES ($1, 2, 2)
  ON CONFLICT (user_id) DO UPDATE SET next_seq = social_inbox_state.next_seq + 1, version = social_inbox_state.version + 1, updated_at = now()
  RETURNING (next_seq - 1)::text AS seq`;
// Creates the missing state rows and locks all of them, in id order (the INSERT walks the sorted ids).
const LOCK_SQL = `INSERT INTO social_inbox_state(user_id) SELECT id FROM unnest($1::text[]) AS id ORDER BY id
  ON CONFLICT (user_id) DO UPDATE SET next_seq = social_inbox_state.next_seq`;
const LOCK_EXISTING_SQL = 'SELECT 1 FROM social_inbox_state WHERE user_id = ANY($1::text[]) ORDER BY user_id FOR UPDATE';
const BUMP_SQL = 'UPDATE social_inbox_state SET version = version + 1, updated_at = now() WHERE user_id = ANY($1::text[])';
const SUMMARY_SQL = `SELECT coalesce((SELECT version::text FROM social_inbox_state WHERE user_id = $1), '0') AS version,
  (SELECT count(*)::int FROM (SELECT 1 FROM social_notifications WHERE user_id = $1 AND read_at IS NULL AND expires_at > now() LIMIT ${UNREAD_CAP}) u) AS unread,
  (SELECT count(*)::int FROM (SELECT 1 FROM social_friend_requests WHERE to_user_id = $1 AND state = 'PENDING' LIMIT ${UNREAD_CAP}) p) AS pending`;

function subjectJson(subject) {
  const json = canonicalJson(subject);
  if (Buffer.byteLength(json) > SUBJECT_MAX_BYTES) throw new TypeError('notification subject is too large');
  return json;
}
const bump = (client, userIds) => (userIds.length ? client.query(BUMP_SQL, [[...new Set(userIds)]]) : null);
// Locks the Inboxes of userIds (state rows, created when missing) before the caller touches their notices. For a caller that writes to
// several Inboxes in one transaction: a row created later, out of order, could still deadlock. Idempotent within a transaction.
async function lockInboxes(client, userIds) {
  const ids = [...new Set(userIds)];
  if (!ids.every((id) => isId(id))) throw new TypeError('lockInboxes requires user ids');
  if (ids.length) await client.query(LOCK_SQL, [ids]);
}
// The same for Inboxes that already have notices to change (their state row exists): nothing is created, so a summary stays at '0'.
const lockExisting = (client, userIds) => client.query(LOCK_EXISTING_SQL, [[...new Set(userIds)]]);

// ---------- writes in the caller's transaction ----------

// → { seq, created }. Nothing is written (seq null) when the actor is the recipient or a block stands between them.
// A grouped kind merges into the notice with the same group key, which takes a new seq (goes back to the top) and becomes unread.
async function notify(client, { userId, kind, actorUserId = null, groupKey = null, refId = null, subject = {} } = {}) {
  const k = notificationKind(kind);
  if (!isId(userId) || (actorUserId !== null && !isId(actorUserId)) || (refId !== null && !isId(refId, 128))) throw new TypeError('notify requires userId and valid actorUserId/refId');
  if (k.grouped !== (groupKey !== null) || (groupKey !== null && !isId(groupKey, 200))) throw new TypeError(`${kind} ${k.grouped ? 'needs' : 'cannot have'} a group key`);
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) throw new TypeError('notification subject must be an object');
  const single = subjectJson(subject);
  if (actorUserId === userId) return { seq: null, created: false };
  if (actorUserId !== null && await blockedEitherWay(client, userId, actorUserId)) return { seq: null, created: false };
  const seq = (await client.query(TAKE_SEQ_SQL, [userId])).rows[0].seq;
  if (k.grouped) {
    const prev = (await client.query('SELECT subject_json FROM social_notifications WHERE user_id = $1 AND kind = $2 AND group_key = $3 FOR UPDATE',
      [userId, kind, groupKey])).rows[0];
    if (prev) {
      await client.query(`UPDATE social_notifications SET seq = $4::bigint, count = count + 1, subject_json = $5, ref_id = coalesce($6, ref_id),
        read_at = NULL, updated_at = now(), expires_at = now() + make_interval(days => $7) WHERE user_id = $1 AND kind = $2 AND group_key = $3`,
      [userId, kind, groupKey, seq, subjectJson(mergeSubject(JSON.parse(prev.subject_json), subject, actorUserId)), refId, k.retentionDays]);
      return { seq: Number(seq), created: false };
    }
  }
  await client.query(`INSERT INTO social_notifications(user_id, seq, kind, actor_user_id, group_key, ref_id, subject_json, expires_at)
    VALUES ($1, $2::bigint, $3, $4, $5, $6, $7, now() + make_interval(days => $8))`,
  [userId, seq, kind, k.grouped ? null : actorUserId, groupKey, refId, k.grouped ? subjectJson(mergeSubject({}, subject, actorUserId)) : single, k.retentionDays]);
  return { seq: Number(seq), created: true };
}

// Removes the notices about one object or several (a resolved or canceled request, a withdrawn send). → number removed.
async function retract(client, { kind, refId, userId = null } = {}) {
  notificationKind(kind);
  const refIds = Array.isArray(refId) ? refId : [refId];
  if (!refIds.every((r) => isId(r, 128)) || (userId !== null && !isId(userId))) throw new TypeError('retract requires refId and a valid userId');
  if (!refIds.length) return 0;
  const where = 'kind = $1 AND ref_id = ANY($2::text[]) AND ($3::text IS NULL OR user_id = $3)';
  const owners = (await client.query(`SELECT DISTINCT user_id FROM social_notifications WHERE ${where}`, [kind, refIds, userId])).rows.map((r) => r.user_id);
  if (!owners.length) return 0;
  await lockExisting(client, owners);
  const gone = (await client.query(`DELETE FROM social_notifications WHERE ${where} AND user_id = ANY($4::text[]) RETURNING user_id`, [kind, refIds, userId, owners])).rows;
  await bump(client, gone.map((r) => r.user_id));
  return gone.length;
}

// After userId blocks actorUserId: their single notices leave userId's Inbox and their id leaves the grouped ones. → notices touched.
async function forgetActor(client, { userId, actorUserId } = {}) {
  if (!isId(userId) || !isId(actorUserId)) throw new TypeError('forgetActor requires userId and actorUserId');
  await lockExisting(client, [userId]);
  const rows = (await client.query(`SELECT seq::text AS seq, group_key, subject_json FROM social_notifications
    WHERE user_id = $1 AND (actor_user_id = $2 OR (group_key IS NOT NULL AND strpos(subject_json, $3) > 0)) FOR UPDATE`,
  [userId, actorUserId, JSON.stringify(actorUserId)])).rows;
  let touched = 0;
  for (const r of rows) {
    if (r.group_key === null) {
      await client.query('DELETE FROM social_notifications WHERE user_id = $1 AND seq = $2::bigint', [userId, r.seq]);
      touched += 1;
      continue;
    }
    const subject = JSON.parse(r.subject_json);
    if (!Array.isArray(subject.actorIds) || !subject.actorIds.includes(actorUserId)) continue;
    subject.actorIds = subject.actorIds.filter((id) => id !== actorUserId);
    await client.query('UPDATE social_notifications SET subject_json = $3 WHERE user_id = $1 AND seq = $2::bigint', [userId, r.seq, subjectJson(subject)]);
    touched += 1;
  }
  if (touched) await bump(client, [userId]);
  return touched;
}

// ---------- the recipient's own calls ----------

function createInbox({ pool } = {}) {
  const tx = (fn) => sharedTx(pool, 'social-inbox', fn);
  const readSummary = async (client, userId) => {
    const r = (await client.query(SUMMARY_SQL, [userId])).rows[0];
    return { unread: r.unread, pendingRequests: r.pending, version: r.version };
  };
  const requireUser = (userId) => { if (!isId(userId)) throw inputInvalid('USER_ID'); };
  const seqOf = (value, reason) => {
    const s = String(value);
    if (!SEQ_RE.test(s)) throw inputInvalid(reason);
    return s;
  };

  // → { unread (up to 99), pendingRequests (up to 99), version }. version '0' until the first notice.
  async function summary(userId) {
    requireUser(userId);
    return tx((client) => readSummary(client, userId));
  }

  // Newest first. before: the seq the previous page ended at. → { items, next }
  async function list(userId, { before = null, limit = LIST_DEFAULT } = {}) {
    requireUser(userId);
    const cursor = before === null ? null : seqOf(before, 'BEFORE');
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) throw inputInvalid('LIMIT', { max: LIST_MAX });
    const rows = await tx(async (client) => (await client.query(`SELECT seq::text AS seq, kind, actor_user_id, subject_json, count, created_at, updated_at, read_at,
      CASE WHEN kind = 'BEAT_RECEIVED' THEN EXISTS (
        SELECT 1 FROM catalog_beat_copies c
        WHERE c.user_id = n.user_id AND c.source_owner_id = n.actor_user_id
          AND c.source_beat_id = (n.subject_json::jsonb #>> '{beats,0,beatId}') AND c.state = 'ACTIVE'
      ) END AS saved
      FROM social_notifications n WHERE user_id = $1 AND ($2::bigint IS NULL OR seq < $2::bigint) AND expires_at > now()
      ORDER BY seq DESC LIMIT $3`, [userId, cursor, limit + 1])).rows);
    const items = rows.slice(0, limit).map((r) => ({
      seq: Number(r.seq), kind: r.kind, actorUserId: r.actor_user_id, count: r.count, unread: r.read_at === null,
      createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), subject: JSON.parse(r.subject_json),
      ...(r.kind === 'BEAT_RECEIVED' && { saved: r.saved }),
    }));
    return { items, next: rows.length > limit ? String(items.at(-1).seq) : null };
  }

  // Marks everything up to throughSeq as read; a read notice lives at most 30 more days. → { unread, version }
  async function markRead(userId, { throughSeq } = {}) {
    requireUser(userId);
    const through = seqOf(throughSeq, 'THROUGH_SEQ');
    return tx(async (client) => {
      await lockExisting(client, [userId]);
      const n = (await client.query(`UPDATE social_notifications SET read_at = now(), expires_at = least(expires_at, now() + interval '30 days')
        WHERE user_id = $1 AND seq <= $2::bigint AND read_at IS NULL`, [userId, through])).rowCount;
      if (n) await bump(client, [userId]);
      const { unread, version } = await readSummary(client, userId);
      return { unread, version };
    });
  }

  // The X: removes one notice. Idempotent. → { removed }
  async function dismiss(userId, seq) {
    requireUser(userId);
    const s = seqOf(seq, 'SEQ');
    return tx(async (client) => {
      await lockExisting(client, [userId]);
      const removed = (await client.query('DELETE FROM social_notifications WHERE user_id = $1 AND seq = $2::bigint', [userId, s])).rowCount > 0;
      if (removed) await bump(client, [userId]);
      return { removed };
    });
  }

  // Hourly upkeep (one Cloud instance runs it): expired notices, the 500 cap per user (oldest read first), PENDING requests older than
  // 90 days (EXPIRED, notice retracted), resolved requests older than 90 days (ends the shadow of a decline) and idempotency rows older
  // than 7 days. Each step is its own short transaction of at most `batch` rows.
  async function sweep({ batch = 5000 } = {}) {
    if (!Number.isInteger(batch) || batch < 1) throw new TypeError('sweep batch must be a positive integer');
    const expired = await tx(async (client) => {
      const due = (await client.query('SELECT user_id, seq FROM social_notifications WHERE expires_at <= now() LIMIT $1', [batch])).rows;
      if (!due.length) return 0;
      await lockExisting(client, due.map((r) => r.user_id));
      const gone = (await client.query(`DELETE FROM social_notifications n USING unnest($1::text[], $2::bigint[]) AS d(user_id, seq)
        WHERE n.user_id = d.user_id AND n.seq = d.seq AND n.expires_at <= now() RETURNING n.user_id`, [due.map((r) => r.user_id), due.map((r) => r.seq)])).rows;
      await bump(client, gone.map((r) => r.user_id));
      return gone.length;
    });
    const trimmed = await tx(async (client) => {
      const over = (await client.query(`SELECT user_id FROM social_notifications GROUP BY user_id HAVING count(*) > ${MAX_PER_USER} LIMIT $1`, [batch])).rows.map((r) => r.user_id);
      if (!over.length) return 0;
      await lockExisting(client, over);
      const gone = (await client.query(`DELETE FROM social_notifications n USING (
          SELECT user_id, seq, row_number() OVER (PARTITION BY user_id ORDER BY (read_at IS NULL) DESC, seq DESC) AS rn
          FROM social_notifications WHERE user_id = ANY($1::text[])) r
        WHERE r.rn > ${MAX_PER_USER} AND n.user_id = r.user_id AND n.seq = r.seq RETURNING n.user_id`, [over])).rows;
      await bump(client, gone.map((r) => r.user_id));
      return gone.length;
    });
    const requestsExpired = await tx(async (client) => {
      const ids = (await client.query(`UPDATE social_friend_requests SET state = 'EXPIRED', resolved_at = now() WHERE request_id IN
        (SELECT request_id FROM social_friend_requests WHERE state = 'PENDING' AND created_at < now() - interval '90 days' LIMIT $1)
        RETURNING request_id`, [batch])).rows.map((r) => r.request_id);
      await retract(client, { kind: 'FRIEND_REQUEST', refId: ids });
      return ids.length;
    });
    const requestsDeleted = await tx(async (client) => (await client.query(`DELETE FROM social_friend_requests WHERE request_id IN
      (SELECT request_id FROM social_friend_requests WHERE resolved_at < now() - interval '90 days' LIMIT $1)`, [batch])).rowCount);
    const idempotencyDeleted = await tx(async (client) => (await client.query(`DELETE FROM social_requests WHERE (user_id, idempotency_key) IN
      (SELECT user_id, idempotency_key FROM social_requests WHERE created_at < now() - interval '7 days' LIMIT $1)`, [batch])).rowCount);
    return { expired, trimmed, requestsExpired, requestsDeleted, idempotencyDeleted };
  }

  return Object.freeze({ notify, retract, forgetActor, lockInboxes, summary, list, markRead, dismiss, sweep });
}

module.exports = { createInbox, MAX_PER_USER };
