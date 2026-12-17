'use strict';
// Ola 5 · S3 (social/inbox.js) against the throwaway PostgreSQL that `node scripts/run-cloud-tests.mjs --integration` creates for this
// file (DATABASE_URL). No network, no provider.
// Covers: notify bumps the summary version (the ETag; unchanged when nothing changes); a grouped notice adds up and goes back to the top;
// markRead; dismiss (the X); no notice to oneself or across a block; retract; the 500 cap (oldest read first); the hourly sweep (expired
// notices, PENDING requests after 90 days, resolved requests after 90 days, idempotency rows after 7 days); unknown kinds.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sharedTx } = require('../catalog/library-tx');
const { createInbox, MAX_PER_USER } = require('../social/inbox');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
const inbox = createInbox({ pool });
const inTx = (fn) => sharedTx(pool, 'test', fn);
const notify = (args) => inTx((client) => inbox.notify(client, args));
let n = 0;
async function user() {
  const id = `i${++n}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO users(id, username) VALUES ($1, $2)', [id, `name-${id}`]);
  return id;
}

test.before(async () => { await applyMigrations(pool); });
test.after(async () => { await pool.end(); });

test('notify bumps the version and the unread count; a summary without changes keeps its version (304)', async () => {
  const me = await user(); const a = await user();
  assert.deepEqual(await inbox.summary(me), { unread: 0, pendingRequests: 0, version: '0' });
  const first = await notify({ userId: me, kind: 'FRIEND_ACCEPTED', actorUserId: a });
  assert.equal(first.created, true);
  const s1 = await inbox.summary(me);
  assert.equal(s1.unread, 1);
  assert.deepEqual(await inbox.summary(me), s1, 'same version while nothing changes');
  await notify({ userId: me, kind: 'BEAT_RECEIVED', actorUserId: a, refId: 'door-1', subject: { beatCount: 2 } });
  const s2 = await inbox.summary(me);
  assert.equal(s2.unread, 2); assert.ok(BigInt(s2.version) > BigInt(s1.version));
  const { items } = await inbox.list(me);
  assert.deepEqual(items.map((i) => [i.kind, i.actorUserId, i.unread]), [['BEAT_RECEIVED', a, true], ['FRIEND_ACCEPTED', a, true]]);
  assert.deepEqual(items[0].subject, { beatCount: 2 });
});

test('a grouped notice adds up, moves back to the top and becomes unread again', async () => {
  const me = await user(); const a = await user(); const b = await user();
  const g1 = await notify({ userId: me, kind: 'PACK_ACTIVITY', actorUserId: a, groupKey: 'door-p:2026-12-16', subject: { packName: 'Night', opens: 1 } });
  await notify({ userId: me, kind: 'FRIEND_ACCEPTED', actorUserId: b });
  await inbox.markRead(me, { throughSeq: 99 });
  const g2 = await notify({ userId: me, kind: 'PACK_ACTIVITY', actorUserId: b, groupKey: 'door-p:2026-12-16', subject: { packName: 'Night', opens: 1, downloads: 1 } });
  assert.equal(g2.created, false); assert.ok(g2.seq > g1.seq);
  const { items } = await inbox.list(me);
  assert.equal(items.length, 2);
  assert.deepEqual([items[0].kind, items[0].count, items[0].unread, items[0].actorUserId], ['PACK_ACTIVITY', 2, true, null]);
  assert.deepEqual(items[0].subject, { packName: 'Night', opens: 2, downloads: 1, actorIds: [b, a] });
  assert.equal((await inbox.summary(me)).unread, 1);
  // Another day is another notice.
  assert.equal((await notify({ userId: me, kind: 'PACK_ACTIVITY', groupKey: 'door-p:2026-12-17', subject: { opens: 1 } })).created, true);
});

test('markRead reads up to a seq and shortens the life of what it reads; dismiss removes one, idempotently', async () => {
  const me = await user(); const a = await user();
  const s1 = (await notify({ userId: me, kind: 'BEAT_RECEIVED', actorUserId: a, refId: 'door-a' })).seq;
  const s2 = (await notify({ userId: me, kind: 'BEAT_RECEIVED', actorUserId: a, refId: 'door-b' })).seq;
  const before = await inbox.summary(me);
  const read = await inbox.markRead(me, { throughSeq: s1 });
  assert.equal(read.unread, 1); assert.notEqual(read.version, before.version);
  assert.deepEqual(await inbox.markRead(me, { throughSeq: s1 }), read, 'nothing new to read: same version');
  const life = (await pool.query(`SELECT seq, expires_at <= now() + interval '30 days 1 minute' AS short FROM social_notifications WHERE user_id = $1 ORDER BY seq`, [me])).rows;
  assert.deepEqual(life.map((r) => r.short), [true, false], 'read: 30 days; unread: 90 days (BEAT_RECEIVED)');

  assert.deepEqual(await inbox.dismiss(me, s2), { removed: true });
  const after = await inbox.summary(me);
  assert.equal(after.unread, 0);
  assert.deepEqual(await inbox.dismiss(me, s2), { removed: false });
  assert.equal((await inbox.summary(me)).version, after.version);
  await assert.rejects(inbox.dismiss(me, 'x'), (e) => e.code === 'INPUT_INVALID');
});

test('no notice to oneself or across a block in either direction', async () => {
  const me = await user(); const a = await user();
  assert.deepEqual(await notify({ userId: me, kind: 'FRIEND_ACCEPTED', actorUserId: me }), { seq: null, created: false });
  await pool.query('INSERT INTO social_blocks(blocker_id, blocked_id) VALUES ($1, $2)', [a, me]);
  assert.deepEqual(await notify({ userId: me, kind: 'FRIEND_ACCEPTED', actorUserId: a }), { seq: null, created: false });
  assert.deepEqual(await notify({ userId: a, kind: 'FRIEND_ACCEPTED', actorUserId: me }), { seq: null, created: false });
  assert.deepEqual(await inbox.summary(me), { unread: 0, pendingRequests: 0, version: '0' });
});

test('retract removes the notices about an object and bumps each recipient once', async () => {
  const a = await user(); const b = await user(); const sender = await user();
  await notify({ userId: a, kind: 'BEAT_RECEIVED', actorUserId: sender, refId: 'door-x' });
  await notify({ userId: b, kind: 'BEAT_RECEIVED', actorUserId: sender, refId: 'door-x' });
  await notify({ userId: b, kind: 'BEAT_RECEIVED', actorUserId: sender, refId: 'door-y' });
  const vb = (await inbox.summary(b)).version;
  assert.equal(await inTx((c) => inbox.retract(c, { kind: 'BEAT_RECEIVED', refId: 'door-x', userId: a })), 1);
  assert.equal((await inbox.summary(b)).version, vb, 'only the named recipient');
  assert.equal(await inTx((c) => inbox.retract(c, { kind: 'BEAT_RECEIVED', refId: 'door-x' })), 1);
  assert.equal(BigInt((await inbox.summary(b)).version), BigInt(vb) + 1n);
  assert.deepEqual((await inbox.list(b)).items.length, 1);
});

// Lock order (Inbox state row before its notices): forgetActor used to lock the notices first and the state row last, while notify takes
// the state row first; on the same grouped notice the two crossed and PostgreSQL killed one with a deadlock (40P01).
test('forgetActor and a grouped notify on the same notice wait for each other instead of deadlocking', async () => {
  const me = await user(); const a = await user(); const b = await user();
  const groupKey = 'door-q:2026-12-16';
  await notify({ userId: me, kind: 'PACK_ACTIVITY', actorUserId: a, groupKey, subject: { opens: 1 } });
  let resume; const gate = new Promise((r) => { resume = r; });
  let paused; const reached = new Promise((r) => { paused = r; });
  // T1: forgetActor stops right after its first statement, holding whatever that statement locked.
  const t1 = inTx(async (client) => {
    let first = true;
    const held = { query: async (...args) => { const res = await client.query(...args); if (first) { first = false; paused(); await gate; } return res; } };
    return inbox.forgetActor(held, { userId: me, actorUserId: a });
  });
  await reached;
  // T2: a grouped notify on the same notice; it must queue behind T1 (one lock wait), not take half of what T1 needs.
  const t2 = notify({ userId: me, kind: 'PACK_ACTIVITY', actorUserId: b, groupKey, subject: { opens: 1 } });
  for (let i = 0; i < 200; i++) {
    const waiting = (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n;
    if (waiting === 1) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  resume();
  const [forgot, grouped] = await Promise.all([t1, t2]);
  assert.equal(forgot, 1);
  assert.equal(grouped.created, false);
  const { items } = await inbox.list(me);
  assert.deepEqual([items.length, items[0].subject.actorIds, items[0].count], [1, [b], 2]);
});

test('a notice rolls back with the transaction that caused it', async () => {
  const me = await user(); const a = await user();
  await assert.rejects(inTx(async (c) => { await inbox.notify(c, { userId: me, kind: 'FRIEND_ACCEPTED', actorUserId: a }); throw new Error('cause failed'); }));
  assert.deepEqual(await inbox.summary(me), { unread: 0, pendingRequests: 0, version: '0' });
});

test('the list pages newest first', async () => {
  const me = await user(); const a = await user();
  for (let i = 0; i < 5; i += 1) await notify({ userId: me, kind: 'BEAT_RECEIVED', actorUserId: a, refId: `door-${i}` });
  const p1 = await inbox.list(me, { limit: 3 });
  const p2 = await inbox.list(me, { before: p1.next, limit: 3 });
  assert.deepEqual([...p1.items, ...p2.items].map((i) => i.seq), [5, 4, 3, 2, 1]);
  assert.equal(p2.next, null);
  await assert.rejects(inbox.list(me, { limit: 51 }), (e) => e.code === 'INPUT_INVALID');
});

test('sweep: expired notices go, each Inbox keeps 500 (oldest read first), old requests expire and old rows are deleted', async () => {
  const me = await user(); const other = await user(); const a = await user(); const b = await user();
  // 510 notices: seq 1..300 read, 301..510 unread.
  await pool.query('INSERT INTO social_inbox_state(user_id, next_seq) VALUES ($1, 511)', [me]);
  await pool.query(`INSERT INTO social_notifications(user_id, seq, kind, actor_user_id, read_at, expires_at)
    SELECT $1, g, 'FRIEND_ACCEPTED', $2, CASE WHEN g <= 300 THEN now() END, now() + interval '30 days' FROM generate_series(1, 510) g`, [me, a]);
  const expired = (await notify({ userId: other, kind: 'FRIEND_ACCEPTED', actorUserId: a })).seq;
  const kept = (await notify({ userId: other, kind: 'FRIEND_ACCEPTED', actorUserId: b })).seq;
  await pool.query(`UPDATE social_notifications SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND seq = $2`, [other, expired]);
  // A request pending for 91 days (with its notice), one resolved 91 days ago and an idempotency row 8 days old.
  const old = `fr-${crypto.randomUUID()}`; const done = `fr-${crypto.randomUUID()}`;
  await pool.query(`INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id, created_at) VALUES ($1, $2, $3, now() - interval '91 days')`, [old, a, b]);
  await notify({ userId: b, kind: 'FRIEND_REQUEST', actorUserId: a, refId: old, subject: { requestId: old } });
  await pool.query(`INSERT INTO social_friend_requests(request_id, from_user_id, to_user_id, state, created_at, resolved_at, declined_at)
    VALUES ($1, $2, $3, 'DECLINED', now() - interval '100 days', now() - interval '91 days', now() - interval '91 days')`, [done, b, a]);
  await pool.query(`INSERT INTO social_requests(user_id, idempotency_key, request_hash, result_json, created_at) VALUES ($1, 'k-old', $2, '{}', now() - interval '8 days'), ($1, 'k-new', $2, '{}', now())`,
    [a, 'a'.repeat(64)]);
  const vb = (await inbox.summary(b)).version;

  const out = await inbox.sweep();
  assert.deepEqual(out, { expired: 1, trimmed: 10, requestsExpired: 1, requestsDeleted: 1, idempotencyDeleted: 1 });
  const seqs = (await pool.query('SELECT seq::int AS seq FROM social_notifications WHERE user_id = $1 ORDER BY seq', [me])).rows.map((r) => r.seq);
  assert.equal(seqs.length, MAX_PER_USER); assert.equal(seqs[0], 11, 'the 10 oldest read ones went');
  assert.deepEqual((await inbox.list(other)).items.map((i) => i.seq), [kept]);
  assert.equal((await pool.query('SELECT state FROM social_friend_requests WHERE request_id = $1', [old])).rows[0].state, 'EXPIRED');
  assert.deepEqual((await inbox.list(b)).items, [], 'the expired request leaves the Inbox');
  assert.notEqual((await inbox.summary(b)).version, vb);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM social_friend_requests WHERE request_id = $1', [done])).rows[0].n, 0);
  assert.deepEqual((await pool.query('SELECT idempotency_key FROM social_requests WHERE user_id = $1', [a])).rows.map((r) => r.idempotency_key), ['k-new']);
  assert.deepEqual(await inbox.sweep(), { expired: 0, trimmed: 0, requestsExpired: 0, requestsDeleted: 0, idempotencyDeleted: 0 }, 'nothing left to do');
});

test('an unknown kind, a wrong group key or an oversized subject is a caller bug, refused before any SQL', async () => {
  const client = { query: async () => { throw new Error('no SQL expected'); } };
  const bad = (args) => assert.rejects(inbox.notify(client, { userId: 'me', ...args }), TypeError);
  await bad({ kind: 'FOLLOWED' });
  await bad({ kind: 'COPY_SAVED', subject: {} });
  await bad({ kind: 'FRIEND_ACCEPTED', groupKey: 'g' });
  await bad({ kind: 'BEAT_RECEIVED', subject: { big: 'x'.repeat(5000) } });
});
