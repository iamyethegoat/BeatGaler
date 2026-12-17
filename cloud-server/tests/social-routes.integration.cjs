'use strict';
// Ola 5 · S4: /social/v1 over real HTTP in loopback on the real graph and Inbox, against the throwaway PostgreSQL that
// `node scripts/run-cloud-tests.mjs --integration` creates for this file (DATABASE_URL). The session is a Bearer naming the user (the
// session resolver and CSRF are covered with the real Cloud boot in social-routes.test.cjs). Covers: request → the Inbox poll changes its
// ETag (304 while equal) → the notice with the sender's card and its actions → accept → friends on both sides; silent decline (the sender
// keeps PENDING); replay and IDEMPOTENCY_MISMATCH; a notice whose actor the viewer may no longer see is not served; block → 404 for the
// other one; read and dismiss; People 60 a minute with Retry-After; status.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const express = require('express');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { buildSocial, createSocialRouter } = require('../social/routes');
const { SOCIAL_LIMITS } = require('../social/limits');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 6 });
let base;
let server;
let n = 0;

async function user() {
  const id = `u${++n}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO users(id, username) VALUES ($1, $2)', [id, `name-${id}`]);
  return id;
}
async function call(userId, method, path, { body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${userId}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}
const key = () => ({ 'idempotency-key': crypto.randomUUID() });
const cardOf = (id) => ({ userId: id, handle: `name-${id}`, displayName: `name-${id}`, avatar: null });

test.before(async () => {
  await applyMigrations(pool);
  const app = express();
  app.use(express.json());
  const authenticate = (req) => ({ id: /^Bearer (\S+)$/.exec(req.get('authorization'))[1] });
  app.use(createSocialRouter({ social: buildSocial({ pool }), authenticate, getActor: (_req, u) => ({ userId: u.id, sessionHash: 'b'.repeat(64) }) }));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/social/v1`;
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

test('request → the poll changes → card and actions in the Inbox → accept → friends on both sides', async () => {
  const a = await user(); const b = await user();
  const idle = await call(b, 'GET', '/inbox/summary');
  assert.deepEqual(idle.body, { unread: 0, pendingRequests: 0, version: '0' });
  const etag = idle.headers.get('etag');
  assert.equal((await call(b, 'GET', '/inbox/summary', { headers: { 'if-none-match': etag } })).status, 304);

  const sent = await call(a, 'POST', '/friends/requests', { headers: key(), body: { userId: b } });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.state, 'PENDING');
  assert.match(sent.body.requestId, /^fr-/);
  const polled = await call(b, 'GET', '/inbox/summary', { headers: { 'if-none-match': etag } });
  assert.equal(polled.status, 200);
  assert.equal(polled.body.unread, 1);
  assert.equal(polled.body.pendingRequests, 1);

  const list = await call(b, 'GET', '/inbox');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const [notice] = list.body.items;
  assert.equal(notice.kind, 'FRIEND_REQUEST');
  assert.deepEqual(notice.actor, cardOf(a));
  assert.deepEqual(notice.subject, { requestId: sent.body.requestId });
  assert.deepEqual(notice.actions, ['ACCEPT', 'DECLINE']);
  assert.equal(notice.unread, true);
  assert.equal('actorUserId' in notice, false);

  const incoming = await call(b, 'GET', '/friends/requests?direction=in');
  assert.deepEqual(incoming.body.items.map((i) => [i.requestId, i.user]), [[sent.body.requestId, cardOf(a)]]);
  assert.deepEqual((await call(b, 'GET', `/relationship/${a}`)).body, { relationship: 'INCOMING', requestId: sent.body.requestId });

  const accepted = await call(b, 'POST', `/friends/requests/${sent.body.requestId}/accept`, { headers: key() });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body.friend.user, cardOf(a));
  assert.deepEqual((await call(b, 'GET', '/inbox')).body.items, [], 'the request notice is retracted');
  assert.deepEqual((await call(a, 'GET', '/inbox')).body.items.map((i) => [i.kind, i.actor]), [['FRIEND_ACCEPTED', cardOf(b)]]);
  assert.deepEqual((await call(a, 'GET', '/friends')).body.items.map((i) => i.user), [cardOf(b)]);
  assert.deepEqual((await call(b, 'GET', '/friends?limit=1')).body.items.map((i) => i.user), [cardOf(a)]);
  assert.deepEqual((await call(a, 'GET', `/relationship/${b}`)).body, { relationship: 'FRIEND' });
  assert.equal((await call(a, 'POST', '/friends/requests', { headers: key(), body: { userId: b } })).body.code, 'ALREADY_FRIENDS');

  assert.equal((await call(a, 'DELETE', `/friends/${b}`)).status, 204);
  assert.equal((await call(a, 'DELETE', `/friends/${b}`)).status, 204, 'idempotent');
  assert.deepEqual((await call(b, 'GET', '/friends')).body.items, []);
});

test('silent decline, replay with the same key, IDEMPOTENCY_MISMATCH and 428 without a key', async () => {
  const a = await user(); const b = await user(); const c = await user();
  const k = key();
  const sent = await call(a, 'POST', '/friends/requests', { headers: k, body: { userId: b } });
  const again = await call(a, 'POST', '/friends/requests', { headers: k, body: { userId: b } });
  assert.equal(again.status, 201);
  assert.deepEqual(again.body, { ...sent.body, replay: true });
  const mismatch = await call(a, 'POST', '/friends/requests', { headers: k, body: { userId: c } });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, 'IDEMPOTENCY_MISMATCH');
  assert.equal((await call(b, 'POST', `/friends/requests/${sent.body.requestId}/decline`)).status, 428);

  const declined = await call(b, 'POST', `/friends/requests/${sent.body.requestId}/decline`, { headers: key() });
  assert.deepEqual([declined.status, declined.body.state], [200, 'DECLINED']);
  assert.deepEqual((await call(a, 'GET', '/friends/requests?direction=out')).body.items.map((i) => i.requestId), [sent.body.requestId], 'the sender still sees it pending');
  assert.deepEqual((await call(a, 'GET', `/relationship/${b}`)).body, { relationship: 'OUTGOING', requestId: sent.body.requestId });
  const canceled = await call(a, 'POST', `/friends/requests/${sent.body.requestId}/cancel`, { headers: key() });
  assert.deepEqual([canceled.status, canceled.body.state], [200, 'CANCELED']);
  assert.equal((await call(c, 'POST', `/friends/requests/${sent.body.requestId}/accept`, { headers: key() })).status, 404, 'not addressed to c');
});

test('a notice whose actor the viewer may no longer see is not served; block → 404 for the other one; read and dismiss', async () => {
  const a = await user(); const b = await user(); const c = await user();
  await call(b, 'POST', '/friends/requests', { headers: key(), body: { userId: a } });
  await call(c, 'POST', '/friends/requests', { headers: key(), body: { userId: a } });
  // A block that did not go through the graph (as a notice written in a race with it): the HTTP layer still hides that actor.
  await pool.query('INSERT INTO social_blocks(blocker_id, blocked_id) VALUES ($1, $2)', [b, a]);
  const shown = (await call(a, 'GET', '/inbox')).body.items;
  assert.deepEqual(shown.map((i) => i.actor.userId), [c]);
  await pool.query('DELETE FROM social_blocks WHERE blocker_id = $1', [b]);

  const blocked = await call(a, 'POST', '/blocks', { body: { userId: b } });
  assert.deepEqual([blocked.status, blocked.body], [200, { blocked: true }]);
  assert.deepEqual((await call(a, 'GET', '/blocks')).body.items.map((i) => i.user), [cardOf(b)]);
  assert.deepEqual((await call(a, 'GET', '/inbox')).body.items.map((i) => i.actor.userId), [c], 'the blocked user\'s request and notice are gone');
  const hidden = await call(b, 'GET', `/relationship/${a}`);
  assert.deepEqual([hidden.status, hidden.body.code], [404, 'USER_NOT_FOUND']);
  assert.equal((await call(b, 'POST', '/friends/requests', { headers: key(), body: { userId: a } })).body.code, 'USER_NOT_FOUND');
  assert.equal((await call(a, 'DELETE', `/blocks/${b}`)).status, 204);
  assert.deepEqual((await call(b, 'GET', `/relationship/${a}`)).body, { relationship: 'NONE' });

  const [notice] = (await call(a, 'GET', '/inbox')).body.items;
  const read = await call(a, 'POST', '/inbox/read', { body: { throughSeq: notice.seq } });
  assert.deepEqual([read.status, read.body.unread], [200, 0]);
  assert.equal((await call(a, 'GET', '/inbox')).body.items[0].unread, false);
  assert.equal((await call(a, 'DELETE', `/inbox/${notice.seq}`)).status, 204);
  assert.equal((await call(a, 'DELETE', `/inbox/${notice.seq}`)).status, 204, 'idempotent');
  assert.deepEqual((await call(a, 'GET', '/inbox')).body.items, []);
  assert.equal((await call(a, 'GET', '/inbox?limit=51')).status, 400);
});

test('People: friends with status, at most 60 a minute (429 with Retry-After); status set and cleared', async () => {
  const a = await user(); const b = await user();
  const { body: { requestId } } = await call(a, 'POST', '/friends/requests', { headers: key(), body: { userId: b } });
  await call(b, 'POST', `/friends/requests/${requestId}/accept`, { headers: key() });
  const status = await call(b, 'PUT', '/me/status', { body: { text: 'cooking' } });
  assert.equal(status.body.status.text, 'cooking');
  assert.equal((await call(b, 'PUT', '/me/status', { body: { text: 'x'.repeat(17) } })).status, 400);

  const friends = await call(a, 'GET', '/people?filter=friends');
  assert.equal(friends.status, 200);
  assert.deepEqual(friends.body.items.map((i) => [i.user, i.relationship, i.status.text, i.counts.friends]), [[cardOf(b), 'FRIEND', 'cooking', 1]]);
  assert.deepEqual((await call(a, 'GET', '/people')).body, { items: [], next: null }, 'Everyone needs the directory of Ola 4');
  assert.equal((await call(a, 'GET', '/people?q=a')).status, 400, 'at least 2 characters');
  assert.deepEqual((await call(b, 'PUT', '/me/status', { body: { text: null } })).body, { status: null });

  for (let used = 2; used < SOCIAL_LIMITS.peopleSearch.max; used++) assert.equal((await call(a, 'GET', '/people?filter=friends')).status, 200);
  const limited = await call(a, 'GET', '/people?filter=friends');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'RATE_LIMITED');
  const retry = Number(limited.headers.get('retry-after'));
  assert.ok(retry >= 1 && retry <= 60, `Retry-After ${retry}`);
});
