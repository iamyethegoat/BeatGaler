'use strict';
// Social graph (ADR-0008; owner: friends only, mutual, no followers; the same limits for every plan).
// Each command is one short transaction (sharedTx: deadlines, BGN04 → 409) that first takes the advisory lock of both users in id order,
// so every check (friend cap, pending request, block) and its write happen alone for that pair and for each user's count.
// Writes are idempotent through social_requests where a retry could repeat a visible effect (requests and their answers); unfriend,
// block and unblock are idempotent by nature.
// Rules:
//  - A request to someone who already asked me (or whose request I declined less than 90 days ago) makes us friends at once.
//  - Declining is silent: the sender keeps seeing PENDING, and for 90 days a new request to the same person returns that same request
//    without telling them (shadow cooldown). Unfriending is silent too.
//  - Blocking, in one transaction: removes the friendship, cancels pending requests both ways (and their notices) and clears each
//    user from the other's Inbox. INBOX doors close by themselves (requires_friend); saved copies stay.
//  - An invisible target (missing, provisional or deleted account, or a block either way) is 404 USER_NOT_FOUND, whichever the case.
//  - Sending a request needs a final account and, if it has an e-mail, a verified one (403 ACCOUNT_NOT_VERIFIED).

const crypto = require('crypto');
const { sharedTx } = require('../catalog/library-tx');
const { once, requestHash, requireIdempotencyKey } = require('../catalog/requests');
const { CatalogQueryError, inputInvalid, notFound } = require('../catalog/cursor');
const { statusForUser } = require('../email-verification-authority');
const { SOCIAL_LIMITS } = require('./limits');

const REQUEST_ID_RE = /^fr-[0-9a-f-]{36}$/;
const STATUS_MAX_CHARS = 16;
const Q_MAX = 64;
const isId = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());
const pair = (a, b) => (a < b ? [a, b] : [b, a]);
const userNotFound = () => new CatalogQueryError('USER_NOT_FOUND', 404, 'user is not accessible', {});
const conflict = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);
// A live request, or one declined less than 90 days ago (its sender still sees it as pending).
const SHADOWED = `(state = 'PENDING' OR (state IN ('DECLINED', 'CANCELED') AND declined_at > now() - interval '90 days'))`;

// ---------- SQL for other modules, in the caller's transaction ----------

async function areFriends(queryable, a, b) {
  if (a === b) return false;
  const [x, y] = pair(a, b);
  return (await queryable.query('SELECT 1 FROM social_friendships WHERE user_a = $1 AND user_b = $2', [x, y])).rowCount > 0;
}

async function blockedEitherWay(queryable, a, b) {
  return (
    (
      await queryable.query(
        `SELECT 1 FROM social_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
        [a, b],
      )
    ).rowCount > 0
  );
}

// ---------- helpers ----------

async function lockUsers(client, ...ids) {
  for (const id of [...new Set(ids.sort())])
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('social-user:' || $1, 0))`, [id]);
}
const friendCount = async (client, userId) =>
  (await client.query(`SELECT count(*)::int AS n FROM social_friendships WHERE user_a = $1 OR user_b = $1`, [userId])).rows[0].n;
// A final account that was not deleted.
const LIVE_USER = 'u.provisional_id IS NULL AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)';
// The ids among `ids` that viewerId may see: live accounts with no block either way.
const visibleIds = async (client, viewerId, ids) =>
  (
    await client.query(
      `SELECT u.id FROM users u
        WHERE u.id = ANY($2::text[]) AND ${LIVE_USER}
          AND NOT EXISTS (SELECT 1 FROM social_blocks b
            WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))`,
      [viewerId, ids],
    )
  ).rows.map((r) => r.id);
// Makes two users friends (both already locked) and settles the pending requests between them, plus the answered one (it may be a
// declined request in the shadow). Also used by the Cowork invite link, which has no request. → since
async function befriendInTx(client, inbox, a, b, requestId = null) {
  await inbox.lockInboxes(client, [a, b]); // it writes to both Inboxes: lock them first, in id order
  for (const id of [a, b])
    if ((await friendCount(client, id)) >= SOCIAL_LIMITS.maxFriends)
      throw conflict('FRIEND_LIMIT', 'friend limit reached', { max: SOCIAL_LIMITS.maxFriends });
  const [x, y] = pair(a, b);
  const settled = (
    await client.query(
      `UPDATE social_friend_requests SET state = 'ACCEPTED', resolved_at = coalesce(resolved_at, now())
        WHERE request_id = $3 OR (state = 'PENDING' AND least(from_user_id, to_user_id) = $1 AND greatest(from_user_id, to_user_id) = $2)
        RETURNING request_id`,
      [x, y, requestId],
    )
  ).rows.map((r) => r.request_id);
  await client.query('INSERT INTO social_friendships(user_a, user_b) VALUES ($1, $2) ON CONFLICT DO NOTHING', [x, y]);
  await inbox.retract(client, { kind: 'FRIEND_REQUEST', refId: settled });
  return (await client.query('SELECT created_at FROM social_friendships WHERE user_a = $1 AND user_b = $2', [x, y])).rows[0].created_at;
}
const visible = async (client, viewerId, userId) => (await visibleIds(client, viewerId, [userId])).length > 0;

async function assertCanSend(client, userId) {
  const u = (await client.query('SELECT provisional_id, email FROM users WHERE id = $1', [userId])).rows[0];
  if (!u || u.provisional_id !== null || (u.email && !(await statusForUser(client, userId)).email_verified)) {
    throw new CatalogQueryError('ACCOUNT_NOT_VERIFIED', 403, 'the account must be verified to do this', {});
  }
}

// Keyset cursors: [created_at as PostgreSQL text (keeps microseconds), id].
const encodeCursor = (at, id) => Buffer.from(JSON.stringify([at, id])).toString('base64url');
function decodeCursor(after) {
  if (after === null || after === undefined) return [null, null];
  try {
    const v = JSON.parse(Buffer.from(String(after), 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && isId(v[0], 64) && isId(v[1])) return v;
  } catch {
    /* falls through */
  }
  throw inputInvalid('CURSOR');
}
function limitOf(limit, max) {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw inputInvalid('LIMIT', { max });
  return limit;
}
const likeOf = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
function queryOf(q, min = 1) {
  if (q === null || q === undefined || q === '') return null;
  if (typeof q !== 'string' || [...q.trim()].length < min || q.length > Q_MAX) throw inputInvalid('Q', { min, max: Q_MAX });
  return q.trim();
}

function createSocialGraph({ pool, inbox, limits, profiles = null, randomUUID = () => crypto.randomUUID() } = {}) {
  if (!inbox || typeof inbox.notify !== 'function' || !limits || typeof limits.consume !== 'function')
    throw new Error('createSocialGraph requires inbox and limits');
  const tx = (fn) => sharedTx(pool, 'social-graph', fn);
  const requireUser = (userId) => {
    if (!isId(userId)) throw inputInvalid('USER_ID');
  };
  const requireOther = (userId, otherId) => {
    requireUser(userId);
    if (!isId(otherId) || otherId === userId) throw inputInvalid('OTHER_USER_ID');
  };

  // Public user cards (social-profiles.js); without them, the username without a photo.
  async function cards(client, ids) {
    if (profiles?.loadUserCards) return profiles.loadUserCards(client, ids);
    const rows = (await client.query('SELECT id, username FROM users WHERE id = ANY($1::text[])', [ids])).rows;
    return new Map(rows.map((r) => [r.id, { userId: r.id, handle: r.username, displayName: r.username }]));
  }

  function command(op, { userId, idempotencyKey }, request, apply) {
    requireUser(userId);
    const hash = requestHash(op, idempotencyKey, request);
    const key = { user_id: userId, idempotency_key: idempotencyKey };
    return tx((client) => once(client, { table: 'social_requests', key, hash, keepFirst: true }, () => apply(client)));
  }

  // Turns a request into a friendship (both users already locked). → since (ISO)
  async function befriend(client, requestId, fromId, toId) {
    const since = await befriendInTx(client, inbox, fromId, toId, requestId);
    await inbox.notify(client, { userId: fromId, kind: 'FRIEND_ACCEPTED', actorUserId: toId, refId: requestId });
    return iso(since);
  }

  // A request addressed to `role` = userId that the caller may answer. Locks both users, then the row. Missing or not answerable → 404.
  async function answerable(client, userId, requestId, role, states) {
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) throw inputInvalid('REQUEST_ID');
    const mine = role === 'to' ? 'to_user_id' : 'from_user_id';
    const r0 = (
      await client.query(
        `SELECT from_user_id, to_user_id
          FROM social_friend_requests
          WHERE request_id = $1 AND ${mine} = $2`,
        [requestId, userId],
      )
    ).rows[0];
    if (!r0) throw notFound('request');
    await lockUsers(client, r0.from_user_id, r0.to_user_id);
    if (!(await client.query(`SELECT 1 FROM social_friend_requests WHERE request_id = $1 AND ${states} FOR UPDATE`, [requestId])).rowCount)
      throw notFound('request');
    return r0;
  }

  // ---------- commands ----------

  // → { requestId, state: 'PENDING' } | { state: 'ACCEPTED', since }
  async function requestFriend({ userId, idempotencyKey, toUserId } = {}) {
    requireOther(userId, toUserId);
    requireIdempotencyKey(idempotencyKey);
    await limits.consume('friendRequest', userId);
    return command('requestFriend', { userId, idempotencyKey }, { toUserId }, async (client) => {
      await lockUsers(client, userId, toUserId);
      await assertCanSend(client, userId);
      if (!(await visible(client, userId, toUserId))) throw userNotFound();
      if (await areFriends(client, userId, toUserId)) throw conflict('ALREADY_FRIENDS', 'already friends');
      const theirs = (
        await client.query(
          `SELECT request_id FROM social_friend_requests WHERE from_user_id = $1 AND to_user_id = $2
            AND (state = 'PENDING' OR (state = 'DECLINED' AND declined_at > now() - interval '90 days')) ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [toUserId, userId],
        )
      ).rows[0];
      if (theirs) return { state: 'ACCEPTED', since: await befriend(client, theirs.request_id, toUserId, userId) };
      const mine = (
        await client.query(
          `SELECT request_id, state FROM social_friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND ${SHADOWED}
            ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [userId, toUserId],
        )
      ).rows[0];
      if (mine) {
        // Sending again what was declined (and maybe withdrawn) revives the same shadow: no new request, no notice.
        if (mine.state === 'CANCELED')
          await client.query(`UPDATE social_friend_requests SET state = 'DECLINED' WHERE request_id = $1`, [mine.request_id]);
        return { requestId: mine.request_id, state: 'PENDING' };
      }
      if ((await friendCount(client, userId)) >= SOCIAL_LIMITS.maxFriends)
        throw conflict('FRIEND_LIMIT', 'friend limit reached', { max: SOCIAL_LIMITS.maxFriends });
      const requestId = `fr-${randomUUID()}`;
      await client.query(
        `INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id)
          VALUES ($1, $2, $3)`,
        [requestId, userId, toUserId],
      );
      await inbox.notify(client, {
        userId: toUserId,
        kind: 'FRIEND_REQUEST',
        actorUserId: userId,
        refId: requestId,
        subject: { requestId },
      });
      return { requestId, state: 'PENDING' };
    });
  }

  // → { friend: { user, since } }
  async function acceptRequest({ userId, idempotencyKey, requestId } = {}) {
    return command('acceptRequest', { userId, idempotencyKey }, { requestId }, async (client) => {
      const r = await answerable(client, userId, requestId, 'to', `state = 'PENDING'`);
      const since = await befriend(client, requestId, r.from_user_id, userId);
      return { friend: { user: (await cards(client, [r.from_user_id])).get(r.from_user_id) ?? null, since } };
    });
  }

  // Silent: the sender is not told and keeps seeing PENDING. → { state: 'DECLINED' }
  async function declineRequest({ userId, idempotencyKey, requestId } = {}) {
    return command('declineRequest', { userId, idempotencyKey }, { requestId }, async (client) => {
      await answerable(client, userId, requestId, 'to', `state = 'PENDING'`);
      await client.query(
        `UPDATE social_friend_requests SET state = 'DECLINED', resolved_at = now(), declined_at = now() WHERE request_id = $1`,
        [requestId],
      );
      await inbox.retract(client, { kind: 'FRIEND_REQUEST', refId: requestId });
      return { state: 'DECLINED' };
    });
  }

  // The sender withdraws a request (also one declined in the shadow; its cooldown stays). → { state: 'CANCELED' }
  async function cancelRequest({ userId, idempotencyKey, requestId } = {}) {
    return command('cancelRequest', { userId, idempotencyKey }, { requestId }, async (client) => {
      await answerable(client, userId, requestId, 'from', `state IN ('PENDING', 'DECLINED')`);
      await client.query(
        `UPDATE social_friend_requests SET state = 'CANCELED', resolved_at = coalesce(resolved_at, now()) WHERE request_id = $1`,
        [requestId],
      );
      await inbox.retract(client, { kind: 'FRIEND_REQUEST', refId: requestId });
      return { state: 'CANCELED' };
    });
  }

  // Silent and idempotent. → { changed }
  async function unfriend({ userId, otherId } = {}) {
    requireOther(userId, otherId);
    return tx(async (client) => {
      await lockUsers(client, userId, otherId);
      const [a, b] = pair(userId, otherId);
      return { changed: (await client.query('DELETE FROM social_friendships WHERE user_a = $1 AND user_b = $2', [a, b])).rowCount > 0 };
    });
  }

  // Idempotent. A missing or provisional account → 404. → { changed }
  async function block({ userId, otherId } = {}) {
    requireOther(userId, otherId);
    return tx(async (client) => {
      await lockUsers(client, userId, otherId);
      if (!(await client.query(`SELECT 1 FROM users u WHERE u.id = $1 AND ${LIVE_USER}`, [otherId])).rowCount) throw userNotFound();
      await inbox.lockInboxes(client, [userId, otherId]); // it clears both Inboxes: lock them first, in id order
      const changed =
        (await client.query('INSERT INTO social_blocks(blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, otherId]))
          .rowCount > 0;
      const [a, b] = pair(userId, otherId);
      await client.query('DELETE FROM social_friendships WHERE user_a = $1 AND user_b = $2', [a, b]);
      const canceled = (
        await client.query(
          `UPDATE social_friend_requests SET state = 'CANCELED', resolved_at = now() WHERE state = 'PENDING'
            AND least(from_user_id, to_user_id) = $1 AND greatest(from_user_id, to_user_id) = $2 RETURNING request_id`,
          [a, b],
        )
      ).rows.map((r) => r.request_id);
      await inbox.retract(client, { kind: 'FRIEND_REQUEST', refId: canceled });
      // Both ways: a notice the other one may no longer see would stay unread behind the list for good.
      await inbox.forgetActor(client, { userId, actorUserId: otherId });
      await inbox.forgetActor(client, { userId: otherId, actorUserId: userId });
      return { changed };
    });
  }

  // Idempotent. → { changed }
  async function unblock({ userId, otherId } = {}) {
    requireOther(userId, otherId);
    return tx(async (client) => ({
      changed: (await client.query('DELETE FROM social_blocks WHERE blocker_id = $1 AND blocked_id = $2', [userId, otherId])).rowCount > 0,
    }));
  }

  // Up to 16 characters for 24 hours; null clears it. → { status: { text, expiresAt } | null }
  async function setStatus({ userId, text } = {}) {
    requireUser(userId);
    if (text === null) {
      await tx((client) => client.query('DELETE FROM social_status WHERE user_id = $1', [userId]));
      return { status: null };
    }
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || [...t].length > STATUS_MAX_CHARS) throw inputInvalid('STATUS_TEXT', { max: STATUS_MAX_CHARS });
    const row = await tx(
      async (client) =>
        (
          await client.query(
            `INSERT INTO social_status(user_id, text, expires_at)
              VALUES ($1, $2, now() + interval '24 hours')
              ON CONFLICT (user_id) DO UPDATE SET text = EXCLUDED.text, expires_at = EXCLUDED.expires_at, updated_at = now()
              RETURNING text, expires_at`,
            [userId, t],
          )
        ).rows[0],
    );
    return { status: { text: row.text, expiresAt: iso(row.expires_at) } };
  }

  // ---------- reads ----------

  // My relationship with another user, never anyone else's. 404 if they are invisible to me (missing, provisional or they blocked me).
  // → { relationship: 'SELF'|'NONE'|'FRIEND'|'OUTGOING'|'INCOMING'|'BLOCKED', requestId? }
  async function relationship(userId, otherId) {
    requireUser(userId);
    if (!isId(otherId)) throw inputInvalid('OTHER_USER_ID');
    if (otherId === userId) return { relationship: 'SELF' };
    return tx(async (client) => {
      const r = (await relationsOf(client, userId, [otherId])).get(otherId);
      if (!r) throw userNotFound();
      return r;
    });
  }

  // Relationships of userId with each id that can see them (missing, provisional, deleted and "blocked me" ones are left out).
  // → Map(id → { relationship, requestId? })
  async function relationsOf(client, userId, ids) {
    const rows = (
      await client.query(
        `SELECT t.id,
            EXISTS (SELECT 1 FROM social_blocks WHERE blocker_id = $1 AND blocked_id = t.id) AS i_blocked,
            EXISTS (SELECT 1 FROM social_friendships WHERE user_a = least($1, t.id) AND user_b = greatest($1, t.id)) AS friends,
            (SELECT request_id FROM social_friend_requests WHERE from_user_id = $1 AND to_user_id = t.id AND state IN ('PENDING', 'DECLINED')
              AND (state = 'PENDING' OR declined_at > now() - interval '90 days') ORDER BY created_at DESC LIMIT 1) AS outgoing,
            (SELECT request_id FROM social_friend_requests WHERE from_user_id = t.id AND to_user_id = $1 AND state = 'PENDING' LIMIT 1) AS incoming
          FROM unnest($2::text[]) AS t(id) JOIN users u ON u.id = t.id AND ${LIVE_USER}
          WHERE t.id <> $1 AND NOT EXISTS (SELECT 1 FROM social_blocks WHERE blocker_id = t.id AND blocked_id = $1)`,
        [userId, ids],
      )
    ).rows;
    return new Map(
      rows.map((r) => [
        r.id,
        r.i_blocked
          ? { relationship: 'BLOCKED' }
          : r.friends
            ? { relationship: 'FRIEND' }
            : r.outgoing
              ? { relationship: 'OUTGOING', requestId: r.outgoing }
              : r.incoming
                ? { relationship: 'INCOMING', requestId: r.incoming }
                : { relationship: 'NONE' },
      ]),
    );
  }

  // Newest friendships first; q filters by username. → { items: [{ user, since }], next }
  async function listFriends({ userId, after = null, limit = 50, q = null } = {}) {
    requireUser(userId);
    const [at, id] = decodeCursor(after);
    const n = limitOf(limit, 100);
    const text = queryOf(q);
    return tx(async (client) => {
      const rows = (
        await client.query(
          `SELECT f.other, f.created_at, f.created_at::text AS at FROM (
              SELECT user_b AS other, created_at FROM social_friendships WHERE user_a = $1
              UNION ALL SELECT user_a, created_at FROM social_friendships WHERE user_b = $1) f
            JOIN users u ON u.id = f.other
            WHERE ($2::text IS NULL OR (f.created_at, f.other) < ($2::timestamptz, $3::text)) AND ($4::text IS NULL OR u.username ILIKE $4)
            ORDER BY f.created_at DESC, f.other DESC LIMIT $5`,
          [userId, at, id, text && likeOf(text), n + 1],
        )
      ).rows;
      const page = rows.slice(0, n);
      const byId = await cards(
        client,
        page.map((r) => r.other),
      );
      return {
        items: page.map((r) => ({ user: byId.get(r.other) ?? null, since: iso(r.created_at) })),
        next: rows.length > n ? encodeCursor(page.at(-1).at, page.at(-1).other) : null,
      };
    });
  }

  // in: pending requests to me. out: mine still pending to my eyes (also the ones declined in the shadow). Newest first.
  // → { items: [{ requestId, user, createdAt }], next }
  async function listRequests({ userId, direction, after = null, limit = 50 } = {}) {
    requireUser(userId);
    if (direction !== 'in' && direction !== 'out') throw inputInvalid('DIRECTION');
    const [at, id] = decodeCursor(after);
    const n = limitOf(limit, 50);
    const where =
      direction === 'in'
        ? `to_user_id = $1 AND state = 'PENDING'`
        : `from_user_id = $1 AND (state = 'PENDING' OR (state = 'DECLINED' AND declined_at > now() - interval '90 days'))`;
    const other = direction === 'in' ? 'from_user_id' : 'to_user_id';
    return tx(async (client) => {
      const rows = (
        await client.query(
          `SELECT request_id, ${other} AS other, created_at, created_at::text AS at FROM social_friend_requests
            WHERE ${where} AND ($2::text IS NULL OR (created_at, request_id) < ($2::timestamptz, $3::text))
            ORDER BY created_at DESC, request_id DESC LIMIT $4`,
          [userId, at, id, n + 1],
        )
      ).rows;
      const page = rows.slice(0, n);
      const byId = await cards(
        client,
        page.map((r) => r.other),
      );
      return {
        items: page.map((r) => ({ requestId: r.request_id, user: byId.get(r.other) ?? null, createdAt: iso(r.created_at) })),
        next: rows.length > n ? encodeCursor(page.at(-1).at, page.at(-1).request_id) : null,
      };
    });
  }

  // → { items: [{ user, since }] } (newest first, up to 1000)
  async function listBlocks({ userId } = {}) {
    requireUser(userId);
    return tx(async (client) => {
      const rows = (
        await client.query(
          `SELECT blocked_id, created_at
            FROM social_blocks
            WHERE blocker_id = $1 ORDER BY created_at DESC LIMIT 1000`,
          [userId],
        )
      ).rows;
      const byId = await cards(
        client,
        rows.map((r) => r.blocked_id),
      );
      return { items: rows.map((r) => ({ user: byId.get(r.blocked_id) ?? null, since: iso(r.created_at) })) };
    });
  }

  // The public cards of the users among `ids` that userId may see (the actors of an Inbox page). → Map(id → UserCard)
  async function visibleCards(userId, ids) {
    requireUser(userId);
    const wanted = [...new Set(ids)].filter((id) => isId(id) && id !== userId);
    if (!wanted.length) return new Map();
    return tx(async (client) => cards(client, await visibleIds(client, userId, wanted)));
  }

  // People: my friends, or everyone discoverable (without that directory, Everyone shows nobody). q: at least 2
  // characters. 60 calls a minute. → { items: [{ user, relationship, status, counts: { friends } }], next }
  async function people({ userId, filter = 'everyone', q = null, after = null, limit = 60 } = {}) {
    requireUser(userId);
    if (filter !== 'everyone' && filter !== 'friends') throw inputInvalid('FILTER');
    const text = queryOf(q, 2);
    limitOf(limit, 60);
    await limits.consume('peopleSearch', userId);
    let page;
    if (filter === 'friends') {
      const friends = await listFriends({ userId, after, limit, q: text });
      page = { cards: friends.items.map((i) => i.user).filter(Boolean), next: friends.next };
    } else if (profiles?.searchDiscoverable) {
      page = await tx((client) => profiles.searchDiscoverable(client, { q: text, after, limit, excludeIds: [userId] }));
    } else return { items: [], next: null };
    if (!page.cards.length) return { items: [], next: page.next ?? null };
    return tx(async (client) => {
      const ids = page.cards.map((c) => c.userId);
      const rel = await relationsOf(client, userId, ids);
      const extra = new Map(
        (
          await client.query(
            `SELECT t.id, s.text, s.expires_at,
                (SELECT count(*)::int FROM social_friendships WHERE user_a = t.id OR user_b = t.id) AS friends
              FROM unnest($1::text[]) AS t(id) LEFT JOIN social_status s ON s.user_id = t.id AND s.expires_at > now()`,
            [ids],
          )
        ).rows.map((r) => [r.id, r]),
      );
      const items = page.cards
        .filter((c) => rel.has(c.userId) && rel.get(c.userId).relationship !== 'BLOCKED')
        .map((c) => {
          const e = extra.get(c.userId);
          return {
            user: c,
            relationship: rel.get(c.userId).relationship,
            status: e.text ? { text: e.text, expiresAt: iso(e.expires_at) } : null,
            counts: { friends: e.friends },
          };
        });
      return { items, next: page.next ?? null };
    });
  }

  return Object.freeze({
    requestFriend,
    acceptRequest,
    declineRequest,
    cancelRequest,
    unfriend,
    block,
    unblock,
    setStatus,
    relationship,
    listFriends,
    listRequests,
    listBlocks,
    people,
    visibleCards,
  });
}

module.exports = { lockUsers, createSocialGraph, areFriends, blockedEitherWay, befriendInTx };
