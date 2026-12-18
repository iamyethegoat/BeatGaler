'use strict';
// Ola 5 · S4: /social/v1 over real HTTP in loopback, without a database (the services are recording doubles; the PostgreSQL flow is in
// social-routes.integration.cjs). Covers: the real Cloud boot mounts the router behind the session resolver (401 without a session,
// 403 CSRF_REQUIRED on a write without the CSRF header, the session user is the only one acted for); flag off → 404 everywhere; every
// manifest endpoint reaches its service and the router serves exactly the manifest; ETag/304 on the summary; 428 without
// Idempotency-Key; 429 with Retry-After; notices become cards and those with a hidden actor are left out.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { createSocialRouter, socialRoutes } = require('../social/routes');
const { CatalogQueryError } = require('../catalog/cursor');
const { readCatalogConfig } = require('../catalog/config');
const manifest = require('../social/api-manifest.json');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

const SESSION_HASH = 'a'.repeat(64);
const card = (id) => ({ userId: id, handle: `h-${id}`, displayName: `d-${id}`, avatar: null });

// Recording doubles of graph and inbox: each call is kept as [name, ...args]; `fail` makes the next call of that name throw.
function doubles() {
  const calls = [];
  const fail = new Map();
  const state = { summary: { unread: 2, pendingRequests: 1, version: '7' } };
  const answer = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    if (fail.has(name)) { const error = fail.get(name); fail.delete(name); throw error; }
    return typeof result === 'function' ? result(...args) : result;
  };
  const inbox = {
    summary: answer('summary', () => state.summary),
    list: answer('list', {
      items: [
        { seq: 9, kind: 'FRIEND_REQUEST', actorUserId: 'u-ok', count: 1, unread: true, createdAt: 't', updatedAt: 't', subject: { requestId: 'fr-1' } },
        { seq: 8, kind: 'FRIEND_ACCEPTED', actorUserId: 'u-hidden', count: 1, unread: true, createdAt: 't', updatedAt: 't', subject: {} },
        { seq: 7, kind: 'COPY_SAVED', actorUserId: null, count: 3, unread: false, createdAt: 't', updatedAt: 't', subject: { beatId: 'b1', actorIds: ['u-hidden', 'u-ok'] } },
        { seq: 6, kind: 'BEAT_RECEIVED', actorUserId: 'u-ok', count: 1, unread: false, createdAt: 't', updatedAt: 't', subject: { doorId: 'd', rights: 'LISTEN_DOWNLOAD' } },
      ],
      next: '6',
    }),
    markRead: answer('markRead', { unread: 0, version: '8' }),
    dismiss: answer('dismiss', { removed: true }),
  };
  const graph = {
    visibleCards: answer('visibleCards', (_userId, ids) => new Map(ids.filter((id) => id === 'u-ok').map((id) => [id, card(id)]))),
    listFriends: answer('listFriends', { items: [], next: null }),
    listRequests: answer('listRequests', { items: [], next: null }),
    requestFriend: answer('requestFriend', { requestId: 'fr-1', state: 'PENDING', replay: false }),
    acceptRequest: answer('acceptRequest', { friend: { user: card('u2'), since: 't' }, replay: false }),
    declineRequest: answer('declineRequest', { state: 'DECLINED', replay: false }),
    cancelRequest: answer('cancelRequest', { state: 'CANCELED', replay: false }),
    unfriend: answer('unfriend', { changed: true }),
    relationship: answer('relationship', { relationship: 'NONE' }),
    listBlocks: answer('listBlocks', { items: [] }),
    block: answer('block', { changed: true }),
    unblock: answer('unblock', { changed: true }),
    people: answer('people', { items: [], next: null }),
    setStatus: answer('setStatus', { status: { text: 'hi', expiresAt: 't' } }),
  };
  return { social: { graph, inbox }, calls, fail, state, names: () => calls.map(([name]) => name) };
}

// The router alone on loopback, with a Bearer of the form `Bearer <userId>`.
async function mount(t, social) {
  const app = express();
  app.use(express.json());
  const authenticate = (req, res) => {
    const m = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
    if (m) return { id: m[1] };
    res.status(401).json({ error: 'Session expired. Sign in again.' });
    return null;
  };
  app.use(createSocialRouter({ social, authenticate, getActor: (_req, user) => ({ userId: user.id, sessionHash: SESSION_HASH }) }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  await once(server, 'listening');
  return (method, path, { user = 'me', headers = {}, body } = {}) => fetch(`http://127.0.0.1:${server.address().port}/social/v1${path}`, {
    method,
    headers: { ...(user ? { authorization: `Bearer ${user}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// A request for each manifest endpoint: concrete path, body and headers.
function sample(endpoint) {
  const path = endpoint.path.replace(':seq', '9').replace(':id', 'fr-1').replace(':userId', 'u2');
  const body = endpoint.path === '/me/status' ? { text: 'hi' } : endpoint.path === '/inbox/read' ? { throughSeq: 9 }
    : endpoint.method === 'POST' && ['/friends/requests', '/blocks'].includes(endpoint.path) ? { userId: 'u2' } : undefined;
  return { path, body, headers: endpoint.idempotencyKey ? { 'idempotency-key': 'k-1' } : {} };
}

// First: the Cloud boot checks that no other loopback connection happened in this process before it.
test('the real Cloud boot mounts /social/v1 behind the session resolver: 401, CSRF and the session user', async (t) => {
  const d = doubles();
  await withCloud(async (_app, send) => {
    const browser = { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1' };
    assert.equal((await send('GET', '/social/v1/inbox/summary', { headers: browser })).status, 401);
    const login = await send('POST', '/auth/login', {
      headers: browser, body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
    });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'].map((c) => c.split(';', 1)[0]).join('; ');
    const session = { ...browser, cookie };
    const summary = await send('GET', '/social/v1/inbox/summary', { headers: session });
    assert.equal(summary.status, 200);
    assert.equal(summary.headers['cache-control'], 'no-store');
    assert.deepEqual(d.calls.at(-1), ['summary', account.id]);

    const write = { method: 'POST', path: '/social/v1/friends/requests', body: { userId: 'u2' } };
    const noCsrf = await send(write.method, write.path, { headers: { ...session, 'idempotency-key': 'k-1' }, body: write.body });
    assert.equal(noCsrf.status, 403);
    assert.equal(JSON.parse(noCsrf.data).code, 'CSRF_REQUIRED');
    assert.equal(d.names().includes('requestFriend'), false, 'a write without CSRF never reaches the graph');
    const ok = await send(write.method, write.path, {
      headers: { ...session, 'idempotency-key': 'k-1', 'x-beatgaler-csrf': JSON.parse(login.data).csrf_token }, body: write.body,
    });
    assert.equal(ok.status, 201);
    assert.deepEqual(d.calls.at(-1), ['requestFriend', { userId: account.id, idempotencyKey: 'k-1', toUserId: 'u2' }]);
  }, {
    prepare() {
      const assembly = require('../catalog-assembly');
      const { assembleServerCatalog } = assembly;
      t.mock.method(assembly, 'assembleServerCatalog', async (options) => ({ ...await assembleServerCatalog(options), social: d.social }));
    },
  });
});

test('the manifest lists exactly the routes the router serves', () => {
  const served = socialRoutes(doubles().social).map(([method, path]) => `${method.toUpperCase()} ${path}`).sort();
  assert.deepEqual(manifest.endpoints.map((e) => `${e.method} ${e.path}`).sort(), served);
  assert.equal(manifest.prefix, '/social/v1');
});

test('every manifest endpoint answers through its service, as the session user, with no-store', async (t) => {
  const d = doubles();
  const send = await mount(t, d.social);
  for (const endpoint of manifest.endpoints) {
    const { path, body, headers } = sample(endpoint);
    const before = d.calls.length;
    const res = await send(endpoint.method, path, { body, headers });
    assert.ok([200, 201, 204].includes(res.status), `${endpoint.method} ${endpoint.path} → ${res.status}`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(d.calls.length > before, `${endpoint.method} ${endpoint.path} reached a service`);
    for (const [, first] of d.calls.slice(before)) assert.ok(first === 'me' || first?.userId === 'me', 'acts only for the session user');
  }
  const request = d.calls.find(([name]) => name === 'requestFriend')[1];
  assert.deepEqual(request, { userId: 'me', idempotencyKey: 'k-1', toUserId: 'u2' });
  assert.deepEqual(d.calls.find(([name]) => name === 'dismiss').slice(1), ['me', '9']);
  assert.deepEqual(d.calls.find(([name]) => name === 'block')[1], { userId: 'me', otherId: 'u2' });
});

test('flag off: every /social/v1 route answers 404, with or without a session', async (t) => {
  const send = await mount(t, null);
  for (const [method, path, user] of [['GET', '/inbox/summary', 'me'], ['POST', '/friends/requests', 'me'], ['GET', '/people', null]]) {
    const res = await send(method, path, { user });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not found', code: 'NOT_FOUND', detail: {} });
  }
  assert.equal(readCatalogConfig({ BEATGALER_SOCIAL_ENABLED: 'true' }).socialEnabled, false, 'it also needs the doors');
  assert.equal(readCatalogConfig({ BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true' }).socialEnabled, true);
  assert.equal(readCatalogConfig({ BEATGALER_DOORS_ENABLED: 'true' }).socialEnabled, false);
});

test('summary: ETag over what it shows; If-None-Match → 304 until something changes', async (t) => {
  const d = doubles();
  const send = await mount(t, d.social);
  const first = await send('GET', '/inbox/summary');
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.equal(etag, 'W/"v7.2.1"');
  assert.deepEqual(await first.json(), { unread: 2, pendingRequests: 1, version: '7' });
  const same = await send('GET', '/inbox/summary', { headers: { 'if-none-match': etag } });
  assert.equal(same.status, 304);
  assert.equal(await same.text(), '');
  // A request canceled after its notice was dismissed changes the count without a new version: the ETag still changes.
  d.state.summary = { unread: 2, pendingRequests: 0, version: '7' };
  const changed = await send('GET', '/inbox/summary', { headers: { 'if-none-match': etag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
});

test('inbox list: actors become cards, hidden actors are left out, actions per kind', async (t) => {
  const d = doubles();
  const send = await mount(t, d.social);
  const res = await send('GET', '/inbox?limit=4&before=10');
  assert.equal(res.status, 200);
  const page = await res.json();
  assert.deepEqual(d.calls.find(([name]) => name === 'list').slice(1), ['me', { before: '10', limit: 4 }]);
  assert.deepEqual(page.items.map((n) => n.seq), [9, 7, 6], 'the notice of a hidden actor is not served');
  assert.deepEqual(page.items[0], { seq: 9, kind: 'FRIEND_REQUEST', actor: card('u-ok'), count: 1, unread: true, createdAt: 't', updatedAt: 't',
    subject: { requestId: 'fr-1' }, actions: ['ACCEPT', 'DECLINE'] });
  assert.deepEqual(page.items[1].subject, { beatId: 'b1', actors: [card('u-ok')] }, 'grouped actors: cards, hidden ones out, no raw ids');
  assert.equal(page.items[1].actor, null);
  assert.deepEqual(page.items[2].actions, ['PLAY', 'SAVE']);
  assert.equal(page.next, '6');
});

test('errors: 401 without a session, 428 without Idempotency-Key, 400 on bad input, 429 with Retry-After, 500 opaque', async (t) => {
  const d = doubles();
  const send = await mount(t, d.social);
  assert.equal((await send('GET', '/friends', { user: null })).status, 401);
  const noKey = await send('POST', '/friends/requests/fr-1/accept');
  assert.equal(noKey.status, 428);
  assert.equal((await noKey.json()).code, 'PRECONDITION_REQUIRED');
  assert.equal(d.names().includes('acceptRequest'), false, 'nothing runs without the key');
  const repeated = await send('GET', '/friends?q=a&q=b');
  assert.equal(repeated.status, 400);
  assert.equal((await repeated.json()).code, 'INPUT_INVALID');

  d.fail.set('people', new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs: 1500 }));
  const limited = await send('GET', '/people?q=ab');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '2');
  const limitedBody = await limited.json();
  assert.deepEqual([limitedBody.code, limitedBody.detail], ['RATE_LIMITED', { retryAfterMs: 1500 }]);

  d.fail.set('relationship', new Error('boom'));
  const broken = await send('GET', '/relationship/u2');
  assert.equal(broken.status, 500);
  assert.deepEqual(await broken.json(), { error: 'social request failed', code: 'SOCIAL_INTERNAL_ERROR', detail: {} });

  const pending = await send('POST', '/friends/requests', { headers: { 'idempotency-key': 'k-2' }, body: { userId: 'u2' } });
  assert.equal(pending.status, 201);
  const crossed = d.social.graph;
  crossed.requestFriend = async () => ({ state: 'ACCEPTED', since: 't', replay: false });
  assert.equal((await send('POST', '/friends/requests', { headers: { 'idempotency-key': 'k-3' }, body: { userId: 'u3' } })).status, 200, 'a crossed request is a friendship: 200');
});
