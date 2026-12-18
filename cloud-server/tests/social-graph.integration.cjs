'use strict';
// Ola 5 · S1 (SQL 0080–0082) and S2 (social/graph.js, social/limits.js) against the throwaway PostgreSQL that
// `node scripts/run-cloud-tests.mjs --integration` creates for this file (DATABASE_URL). No network, no provider.
// Covers: ordered pair and one PENDING request per pair; the block trigger; grouped ⇔ group_key and the kind foreign key;
// requires_friend only on INBOX; request → accept; a crossed request accepts itself; silent decline with its 90-day shadow; block
// (friendship, pending requests and the blocker's notices go) and 404 while it stands; silent unfriend; friend cap; 20 requests a day
// with Retry-After; idempotent replay and IDEMPOTENCY_MISMATCH; account checks; People and status.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sharedTx } = require('../catalog/library-tx');
const { emailHash } = require('../email-verification-authority');
const { createSocialGraph, areFriends, blockedEitherWay } = require('../social/graph');
const { createInbox } = require('../social/inbox');
const { createSocialLimits, SOCIAL_LIMITS } = require('../social/limits');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 6 });
const inbox = createInbox({ pool });
const limits = createSocialLimits({ pool });
const graph = createSocialGraph({ pool, inbox, limits });
const key = () => crypto.randomUUID();
let n = 0;

async function user({ email = null, verified = false, provisional = false } = {}) {
  const id = `u${++n}-${crypto.randomBytes(3).toString('hex')}`;
  if (provisional) await pool.query('INSERT INTO users(id, provisional_id) VALUES ($1, $2)', [id, `signup:${id}`]);
  else await pool.query('INSERT INTO users(id, email, username) VALUES ($1, $2, $3)', [id, email, `name-${id}`]);
  if (verified) await pool.query('INSERT INTO user_email_verifications(user_id, email_hash, verified_at) VALUES ($1, $2, now())', [id, emailHash(email)]);
  return id;
}
const rejectsWith = (promise, code, status) => assert.rejects(promise, (e) => { assert.equal(e.code, code); if (status) assert.equal(e.status, status); return true; });
const sqlRejects = (promise, sqlstate) => assert.rejects(promise, (e) => { assert.equal(e.code, sqlstate); return true; });
const kinds = async (userId) => (await inbox.list(userId)).items.map((i) => i.kind);
const friendsOf = async (userId) => (await graph.listFriends({ userId })).items.map((i) => i.user.userId);
async function befriend(a, b) {
  const { requestId } = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  await graph.acceptRequest({ userId: b, idempotencyKey: key(), requestId });
}

test.before(async () => { await applyMigrations(pool); });
test.after(async () => { await pool.end(); });

test('S1: an ordered pair, one PENDING request per pair, the block trigger and requires_friend on INBOX and COWORK only', async () => {
  const [a, b] = [await user(), await user()].sort();
  await sqlRejects(pool.query('INSERT INTO social_friendships(user_a, user_b) VALUES ($1, $2)', [b, a]), '23514');
  await pool.query(`INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id) VALUES ($1, $2, $3)`, [`fr-${crypto.randomUUID()}`, a, b]);
  await sqlRejects(pool.query(`INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id) VALUES ($1, $2, $3)`, [`fr-${crypto.randomUUID()}`, b, a]), '23505');
  await sqlRejects(pool.query(`INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id, state, resolved_at) VALUES ($1, $2, $3, 'DECLINED', now())`,
    [`fr-${crypto.randomUUID()}`, b, a]), '23514');
  await pool.query('INSERT INTO social_blocks(blocker_id, blocked_id) VALUES ($1, $2)', [b, a]);
  await sqlRejects(pool.query('INSERT INTO social_friendships(user_a, user_b) VALUES ($1, $2)', [a, b]), 'BGN04');
  await pool.query(`DELETE FROM social_friend_requests WHERE from_user_id = $1`, [a]);
  await sqlRejects(pool.query(`INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id) VALUES ($1, $2, $3)`, [`fr-${crypto.randomUUID()}`, a, b]), 'BGN04');
  assert.deepEqual((await pool.query('SELECT kind FROM access_door_kinds WHERE requires_friend ORDER BY kind')).rows.map((r) => r.kind), ['COWORK', 'INBOX'], 'Ola 6: collaborating also needs a friendship');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'social_follows'`)).rows[0].n, 0, 'no followers');
});

test('S1: a grouped kind needs a group key, a single one has none, and an unknown kind is refused by the foreign key', async () => {
  const u = await user();
  await pool.query('INSERT INTO social_inbox_state(user_id) VALUES ($1)', [u]);
  const insert = (seq, kind, groupKey) => pool.query(`INSERT INTO social_notifications(user_id, seq, kind, group_key, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')`, [u, seq, kind, groupKey]);
  await sqlRejects(insert(1, 'COPY_SAVED', null), 'BGN04');
  await sqlRejects(insert(2, 'FRIEND_ACCEPTED', 'g'), 'BGN04');
  await sqlRejects(insert(3, 'FOLLOWED', null), '23503');
  await insert(4, 'COPY_SAVED', 'beat-1:2026-12-16');
  await insert(5, 'FRIEND_ACCEPTED', null);
});

test('request → accept: the request reaches the Inbox, accepting makes friends, tells the sender and retracts the request', async () => {
  const a = await user({ email: `${crypto.randomUUID()}@fake.invalid`, verified: true });
  const b = await user();
  const sent = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  assert.equal(sent.state, 'PENDING');
  assert.deepEqual(await graph.relationship(a, b), { relationship: 'OUTGOING', requestId: sent.requestId });
  assert.deepEqual(await graph.relationship(b, a), { relationship: 'INCOMING', requestId: sent.requestId });
  const notice = (await inbox.list(b)).items[0];
  assert.equal(notice.kind, 'FRIEND_REQUEST'); assert.equal(notice.actorUserId, a); assert.deepEqual(notice.subject, { requestId: sent.requestId });
  assert.equal((await inbox.summary(b)).pendingRequests, 1);
  assert.deepEqual((await graph.listRequests({ userId: b, direction: 'in' })).items.map((i) => [i.requestId, i.user.userId]), [[sent.requestId, a]]);

  const accepted = await graph.acceptRequest({ userId: b, idempotencyKey: key(), requestId: sent.requestId });
  assert.equal(accepted.friend.user.userId, a); assert.ok(accepted.friend.since);
  assert.equal(await areFriends(pool, a, b), true);
  assert.deepEqual(await graph.relationship(a, b), { relationship: 'FRIEND' });
  assert.deepEqual(await friendsOf(a), [b]); assert.deepEqual(await friendsOf(b), [a]);
  assert.deepEqual(await kinds(b), [], 'the request notice is retracted');
  assert.deepEqual(await kinds(a), ['FRIEND_ACCEPTED']);
  assert.equal((await inbox.summary(b)).pendingRequests, 0);
  await rejectsWith(graph.acceptRequest({ userId: b, idempotencyKey: key(), requestId: sent.requestId }), 'NOT_FOUND', 404);
  await rejectsWith(graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b }), 'ALREADY_FRIENDS', 409);
  await rejectsWith(graph.acceptRequest({ userId: a, idempotencyKey: key(), requestId: `fr-${crypto.randomUUID()}` }), 'NOT_FOUND', 404);
});

test('a crossed request (the other already asked me) accepts itself', async () => {
  const a = await user(); const b = await user();
  const first = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  const crossed = await graph.requestFriend({ userId: b, idempotencyKey: key(), toUserId: a });
  assert.equal(crossed.state, 'ACCEPTED'); assert.ok(crossed.since);
  assert.equal(await areFriends(pool, a, b), true);
  assert.deepEqual(await kinds(b), []); assert.deepEqual(await kinds(a), ['FRIEND_ACCEPTED']);
  assert.equal((await pool.query('SELECT state FROM social_friend_requests WHERE request_id = $1', [first.requestId])).rows[0].state, 'ACCEPTED');
});

test('declining is silent: the sender still sees PENDING and asking again within 90 days creates nothing and tells nobody', async () => {
  const a = await user(); const b = await user();
  const sent = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  assert.deepEqual(await graph.declineRequest({ userId: b, idempotencyKey: key(), requestId: sent.requestId }), { state: 'DECLINED', replay: false });
  assert.deepEqual(await kinds(b), []); assert.deepEqual(await kinds(a), [], 'no notice to the sender');
  assert.deepEqual(await graph.relationship(a, b), { relationship: 'OUTGOING', requestId: sent.requestId });
  assert.deepEqual(await graph.relationship(b, a), { relationship: 'NONE' });
  assert.deepEqual((await graph.listRequests({ userId: a, direction: 'out' })).items.map((i) => i.requestId), [sent.requestId]);
  const version = (await inbox.summary(b)).version;

  const again = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  assert.deepEqual(again, { requestId: sent.requestId, state: 'PENDING', replay: false });
  assert.equal((await inbox.summary(b)).version, version, 'the recipient sees nothing');
  // Withdrawn and sent again: the same shadow, still silent.
  assert.equal((await graph.cancelRequest({ userId: a, idempotencyKey: key(), requestId: sent.requestId })).state, 'CANCELED');
  assert.deepEqual(await graph.relationship(a, b), { relationship: 'NONE' });
  assert.equal((await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b })).requestId, sent.requestId);
  assert.equal((await inbox.summary(b)).version, version);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM social_friend_requests WHERE from_user_id = $1', [a])).rows[0].n, 1);

  // After 90 days the cooldown is over: a real request again.
  await pool.query(`UPDATE social_friend_requests SET declined_at = now() - interval '91 days', resolved_at = now() - interval '91 days' WHERE request_id = $1`, [sent.requestId]);
  const fresh = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  assert.notEqual(fresh.requestId, sent.requestId);
  assert.deepEqual(await kinds(b), ['FRIEND_REQUEST']);
});

test('whoever declined can still ask: that makes them friends with the original sender at once', async () => {
  const a = await user(); const b = await user();
  const sent = await graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b });
  await graph.declineRequest({ userId: b, idempotencyKey: key(), requestId: sent.requestId });
  assert.equal((await graph.requestFriend({ userId: b, idempotencyKey: key(), toUserId: a })).state, 'ACCEPTED');
  assert.equal(await areFriends(pool, a, b), true);
  assert.deepEqual(await kinds(a), ['FRIEND_ACCEPTED']);
});

test('blocking removes the friendship, cancels pending requests and clears each user from the other\'s Inbox; 404 while it stands', async () => {
  const a = await user(); const b = await user(); const c = await user(); const d = await user();
  await befriend(a, b);
  const fromC = await graph.requestFriend({ userId: c, idempotencyKey: key(), toUserId: a });
  await sharedTx(pool, 'test', async (client) => {
    await inbox.notify(client, { userId: a, kind: 'BEAT_RECEIVED', actorUserId: b, refId: `door-${crypto.randomUUID()}`, subject: { beatCount: 1 } });
    await inbox.notify(client, { userId: a, kind: 'COPY_SAVED', actorUserId: d, groupKey: 'beat-1:day', subject: { beatId: 'beat-1' } });
    await inbox.notify(client, { userId: a, kind: 'COPY_SAVED', actorUserId: b, groupKey: 'beat-1:day', subject: { beatId: 'beat-1' } });
    await inbox.notify(client, { userId: b, kind: 'BEAT_RECEIVED', actorUserId: a, refId: `door-${crypto.randomUUID()}`, subject: { beatCount: 1 } });
  });
  const before = await inbox.summary(a);

  assert.deepEqual(await graph.block({ userId: a, otherId: b }), { changed: true });
  assert.deepEqual(await graph.block({ userId: a, otherId: b }), { changed: false }, 'idempotent');
  assert.equal(await areFriends(pool, a, b), false);
  assert.equal(await blockedEitherWay(pool, b, a), true);
  const left = (await inbox.list(a)).items;
  assert.deepEqual(left.map((i) => i.kind).sort(), ['COPY_SAVED', 'FRIEND_REQUEST']);
  assert.deepEqual(left.find((i) => i.kind === 'COPY_SAVED').subject.actorIds, [d]);
  assert.notEqual((await inbox.summary(a)).version, before.version);
  assert.deepEqual(await kinds(b), [], 'the blocked user loses the blocker\'s notices too: none stays unread behind the list');
  assert.deepEqual(await graph.relationship(a, b), { relationship: 'BLOCKED' });
  await rejectsWith(graph.relationship(b, a), 'USER_NOT_FOUND', 404);
  await rejectsWith(graph.requestFriend({ userId: b, idempotencyKey: key(), toUserId: a }), 'USER_NOT_FOUND', 404);
  await rejectsWith(graph.requestFriend({ userId: a, idempotencyKey: key(), toUserId: b }), 'USER_NOT_FOUND', 404);
  assert.deepEqual(await friendsOf(a), []);

  await graph.block({ userId: a, otherId: c });
  assert.equal((await pool.query('SELECT state FROM social_friend_requests WHERE request_id = $1', [fromC.requestId])).rows[0].state, 'CANCELED');
  assert.deepEqual(await kinds(a), ['COPY_SAVED'], 'the pending request and its notice are gone');
  assert.equal((await inbox.summary(a)).pendingRequests, 0);

  assert.deepEqual(await graph.unblock({ userId: a, otherId: b }), { changed: true });
  assert.deepEqual(await graph.relationship(b, a), { relationship: 'NONE' });
  assert.equal((await graph.requestFriend({ userId: b, idempotencyKey: key(), toUserId: a })).state, 'PENDING');
  await rejectsWith(graph.block({ userId: a, otherId: 'nobody' }), 'USER_NOT_FOUND', 404);
});

test('unfriending is silent and idempotent', async () => {
  const a = await user(); const b = await user();
  await befriend(a, b);
  const version = (await inbox.summary(b)).version;
  assert.deepEqual(await graph.unfriend({ userId: a, otherId: b }), { changed: true });
  assert.deepEqual(await graph.unfriend({ userId: a, otherId: b }), { changed: false });
  assert.equal(await areFriends(pool, a, b), false);
  assert.equal((await inbox.summary(b)).version, version, 'the other is not told');
  assert.deepEqual(await graph.relationship(b, a), { relationship: 'NONE' });
});

test('a replay returns the same result once; the same key with another request is IDEMPOTENCY_MISMATCH', async () => {
  const a = await user(); const b = await user(); const c = await user();
  const k = key();
  const first = await graph.requestFriend({ userId: a, idempotencyKey: k, toUserId: b });
  const replay = await graph.requestFriend({ userId: a, idempotencyKey: k, toUserId: b });
  assert.equal(replay.replay, true); assert.equal(replay.requestId, first.requestId);
  assert.equal((await inbox.list(b)).items.length, 1, 'one notice');
  await rejectsWith(graph.requestFriend({ userId: a, idempotencyKey: k, toUserId: c }), 'IDEMPOTENCY_MISMATCH', 409);
  const ka = key();
  const ok = await graph.acceptRequest({ userId: b, idempotencyKey: ka, requestId: first.requestId });
  assert.deepEqual(await graph.acceptRequest({ userId: b, idempotencyKey: ka, requestId: first.requestId }), { ...ok, replay: true });
  await rejectsWith(graph.requestFriend({ userId: a, idempotencyKey: 'bad key!', toUserId: c }), 'INPUT_INVALID', 400);
});

test('only a final, verified account sends requests; an invisible target is 404 whatever the reason', async () => {
  const unverified = await user({ email: `${crypto.randomUUID()}@fake.invalid` });
  const xOnly = await user();
  const provisional = await user({ provisional: true });
  const target = await user();
  await rejectsWith(graph.requestFriend({ userId: unverified, idempotencyKey: key(), toUserId: target }), 'ACCOUNT_NOT_VERIFIED', 403);
  await rejectsWith(graph.requestFriend({ userId: provisional, idempotencyKey: key(), toUserId: target }), 'ACCOUNT_NOT_VERIFIED', 403);
  assert.equal((await graph.requestFriend({ userId: xOnly, idempotencyKey: key(), toUserId: target })).state, 'PENDING', 'no e-mail: nothing to verify');
  await rejectsWith(graph.requestFriend({ userId: xOnly, idempotencyKey: key(), toUserId: provisional }), 'USER_NOT_FOUND', 404);
  await rejectsWith(graph.requestFriend({ userId: xOnly, idempotencyKey: key(), toUserId: 'no-such-user' }), 'USER_NOT_FOUND', 404);
  await rejectsWith(graph.requestFriend({ userId: xOnly, idempotencyKey: key(), toUserId: xOnly }), 'INPUT_INVALID', 400);
});

test('the friend cap (1000) stops new requests and accepts', async () => {
  const full = await user(); const asker = await user(); const other = await user();
  const max = SOCIAL_LIMITS.maxFriends;
  await pool.query(`INSERT INTO users(id) SELECT $1 || '-f' || g FROM generate_series(1, $2) g`, [full, max]);
  await pool.query(`INSERT INTO social_friendships(user_a, user_b) SELECT least($1, id), greatest($1, id) FROM users WHERE id LIKE $1 || '-f%'`, [full]);
  await rejectsWith(graph.requestFriend({ userId: full, idempotencyKey: key(), toUserId: other }), 'FRIEND_LIMIT', 409);
  const sent = await graph.requestFriend({ userId: asker, idempotencyKey: key(), toUserId: full });
  await rejectsWith(graph.acceptRequest({ userId: full, idempotencyKey: key(), requestId: sent.requestId }), 'FRIEND_LIMIT', 409);
  assert.equal(await areFriends(pool, full, asker), false);
});

test('20 friend requests a day per user, then 429 RATE_LIMITED with the wait', async () => {
  const spammer = await user(); const calm = await user();
  for (let i = 0; i < SOCIAL_LIMITS.friendRequest.max; i += 1) await graph.requestFriend({ userId: spammer, idempotencyKey: key(), toUserId: await user() });
  await assert.rejects(graph.requestFriend({ userId: spammer, idempotencyKey: key(), toUserId: await user() }),
    (e) => e.code === 'RATE_LIMITED' && e.status === 429 && e.detail.retryAfterMs > 23 * 3600_000);
  assert.equal((await graph.requestFriend({ userId: calm, idempotencyKey: key(), toUserId: spammer })).state, 'PENDING', 'others are not affected');
});

test('People: friends with their status and count; Everyone only through the directory, without blocked users', async () => {
  const me = await user(); const f1 = await user(); const f2 = await user(); const stranger = await user(); const blocked = await user();
  await befriend(me, f1); await befriend(me, f2); await befriend(f1, f2);
  const set = await graph.setStatus({ userId: f1, text: '  in the studio ' });
  assert.equal(set.status.text, 'in the studio'); assert.ok(Date.parse(set.status.expiresAt) > Date.now() + 23 * 3600_000, 'lasts 24 hours');
  await rejectsWith(graph.setStatus({ userId: f1, text: 'x'.repeat(17) }), 'INPUT_INVALID', 400);
  const friends = await graph.people({ userId: me, filter: 'friends' });
  const byId = new Map(friends.items.map((i) => [i.user.userId, i]));
  assert.equal(byId.get(f1).status.text, 'in the studio'); assert.equal(byId.get(f2).status, null);
  assert.equal(byId.get(f1).relationship, 'FRIEND'); assert.equal(byId.get(f1).counts.friends, 2);
  await pool.query(`UPDATE social_status SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [f1]);
  assert.equal((await graph.people({ userId: me, filter: 'friends' })).items.find((i) => i.user.userId === f1).status, null, 'a status expires');
  assert.deepEqual(await graph.setStatus({ userId: f1, text: null }), { status: null });

  assert.deepEqual(await graph.people({ userId: me, filter: 'everyone', q: 'na' }), { items: [], next: null }, 'no directory yet: nobody');
  await graph.block({ userId: blocked, otherId: me });
  const directory = { async searchDiscoverable(_client, { excludeIds }) {
    return { cards: [f1, stranger, blocked].filter((id) => !excludeIds.includes(id)).map((id) => ({ userId: id, handle: id, displayName: id, avatar: null })), next: null };
  } };
  const withDirectory = createSocialGraph({ pool, inbox, limits, profiles: directory });
  const everyone = await withDirectory.people({ userId: me, filter: 'everyone', q: 'na' });
  assert.deepEqual(everyone.items.map((i) => [i.user.userId, i.relationship]), [[f1, 'FRIEND'], [stranger, 'NONE']]);
  await rejectsWith(graph.people({ userId: me, filter: 'everyone', q: 'n' }), 'INPUT_INVALID', 400);
});

test('friends and requests page newest first with an opaque cursor', async () => {
  const me = await user();
  const others = [];
  for (let i = 0; i < 5; i += 1) { const o = await user(); others.push(o); await befriend(o, me); }
  const page1 = await graph.listFriends({ userId: me, limit: 2 });
  const page2 = await graph.listFriends({ userId: me, limit: 2, after: page1.next });
  const page3 = await graph.listFriends({ userId: me, limit: 2, after: page2.next });
  assert.deepEqual([...page1.items, ...page2.items, ...page3.items].map((i) => i.user.userId), [...others].reverse());
  assert.equal(page3.next, null);
  assert.deepEqual((await graph.listFriends({ userId: me, q: others[0].slice(0, 12) })).items.map((i) => i.user.userId), [others[0]]);
  await rejectsWith(graph.listFriends({ userId: me, after: 'not-a-cursor' }), 'INPUT_INVALID', 400);
  assert.deepEqual((await graph.listBlocks({ userId: me })).items, []);
});
