'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const { createAccountEntryRoutes } = require('../account-entry-routes');
const { SESSION_COOKIE, CSRF_COOKIE } = require('../account-request-credentials');
const { createSessionSecurityRuntime } = require('../session-security');
const { createSessionAuthority } = require('../session-authority');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');
const { sha256String } = require('../auth-helpers');

async function fixture(t) {
  const f = createMemoryFixture();
  const userId = f.seed.user({ username: 'one#0001', email: 'one@example.test' });
  const proof = { kind: 'password', userId, generation: '1' };
  const [a, b] = [await f.port.sessions.issue({ userId, proof }), await f.reopen().sessions.issue({ userId, proof })];
  const observed = [];
  const faults = new Set();
  const sessions = createSessionAuthority({
    ...f.port.sessions,
    accounts: f.port.accounts,
    ...Object.fromEntries(['resolve', 'list', 'revoke', 'revokeAll'].map(name => [name, input => {
      observed.push(name);
      if (faults.has(name)) throw Object.assign(new Error('private database data'), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
      return f.port.sessions[name](input);
    }])),
  });
  const security = createSessionSecurityRuntime({ sessions });
  const app = express();
  app.use(security.cors);
  app.use((req, res, next) => {
    if (req.headers.origin === 'https://app.example.test') {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    return next();
  });
  const payload = { ok: true, token: a, account: { token: a, user: { id: userId } } };
  app.post('/issue', (req, res) => security.sendSession(req, res, payload, a));
  app.post('/issue-at', express.json(), (req, res) => security.sendSession(req, res, payload, a, { expiresAt: new Date(Date.now() + req.body.inMs) }));
  const pass = (_path, _req, _res, next) => next();
  app.use(createAccountEntryRoutes({ sessions, security, durable: { ip: pass, target: pass }, memory: { ip: pass, target: pass },
    registrationOpen: () => true, deliveryConfigured: false, resolveUserPlan: async () => 'test',
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const call = async (path, headers = {}, data = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { call, a, b, userId, f, observed, faults, payload };
}

const web = { 'x-beatgaler-client': 'web', origin: 'https://app.example.test' };

test('session cookies keep main\'s fixed Max-Age whatever this process believes about the expiry (PostgreSQL decides it)', async t => {
  const f = await fixture(t);
  const maxAge = async inMs => (await f.call('/issue-at', web, { inMs })).headers.getSetCookie()
    .map(cookie => Number(/; Max-Age=(\d+);/.exec(cookie)[1]));
  // A clock ahead or behind PostgreSQL (expiry seen as past, near or beyond 30 days) never changes the cookie.
  for (const inMs of [30 * 86_400_000 + 5000, 9_500, -86_400_000]) assert.deepEqual(await maxAge(inMs), [2592000, 2592000]);
});
const auth = token => ({ ...web, cookie: SESSION_COOKIE + '=' + token + '; ' + CSRF_COOKIE + '=csrf',
  'x-beatgaler-csrf': 'csrf' });

test('the Web receives only host-bound cookies even when a caller supplied a nested token', async t => {
  const f = await fixture(t);
  const result = await f.call('/issue', web);
  assert.equal(result.status, 200);
  assert.equal(JSON.stringify(result.body).includes(f.a), false);
  assert.equal(result.body.session_transport, 'cookie');
  assert.deepEqual(result.body.account, { user: { id: f.userId } });
  assert.equal(f.payload.account.token, f.a);
  const cookies = result.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.match(cookies[0], /^__Host-beatgaler_session=.*; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=None$/);
  assert.match(cookies[1], /^__Host-beatgaler_csrf=.*; Path=\/; Max-Age=\d+; Secure; SameSite=None$/);
  assert.equal(result.headers.get('access-control-allow-credentials'), 'true');
  assert.match(result.headers.get('access-control-allow-headers'), /X-BeatGaler-CSRF/);
  const legacy = await f.call('/issue');
  assert.equal(legacy.body.token, f.a);
  assert.deepEqual(legacy.headers.getSetCookie(), []);
});

test('a store outage wins over CSRF and preserves browser cookies on reads and revocations', async t => {
  const { faults, call, observed, a, b } = await fixture(t);
  faults.add('resolve');
  const broken = await call('/auth/account', { ...auth(a), 'x-beatgaler-csrf': 'wrong' });
  assert.equal(broken.status, 503);
  assert.equal(broken.body.code, 'SESSION_AUTHORITY_UNAVAILABLE');
  assert.deepEqual(broken.headers.getSetCookie(), []);
  assert.deepEqual(observed, ['resolve']);
  faults.delete('resolve');
  const listed = await call('/auth/sessions', auth(a));
  assert.equal(listed.body.sessions.length, 2);
  assert.equal(listed.body.sessions.filter(row => row.current).length, 1);
  assert.ok(listed.body.sessions.every(row => /^ses_[a-f0-9]{24}$/.test(row.id)));
  assert.equal(JSON.stringify(listed.body).includes(a), false);
  assert.equal(JSON.stringify(listed.body).includes(sha256String(b)), false);
  const target = listed.body.sessions.find(row => !row.current).id;
  const paths = { list: '/auth/sessions', revoke: '/auth/sessions/revoke', revokeAll: '/auth/sessions/revoke-all' };
  for (const operation of ['list', 'revoke', 'revokeAll']) {
    faults.add(operation);
    const result = await call(paths[operation], auth(a), { session_id: target });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'SESSION_AUTHORITY_UNAVAILABLE');
    assert.deepEqual(result.headers.getSetCookie(), []);
    faults.delete(operation);
  }
  const wrong = await call('/auth/sessions/revoke', auth(a), { session_id: 'ses_absent' });
  assert.equal(wrong.status, 404);
  assert.equal(wrong.body.code, 'SESSION_NOT_FOUND');
});

test('closing all sessions revokes their capabilities and clears the browser cookies after COMMIT', async t => {
  const { call, a, b, userId, f } = await fixture(t);
  const capabilities = [a, b].map(token => f.seed.capability(userId, sha256String(token)));
  const result = await call('/auth/sessions/revoke-all', auth(a));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, revoked_count: 2, current_revoked: true });
  assert.equal(result.headers.getSetCookie().filter(line => line.includes('Max-Age=0')).length, 2);
  assert.deepEqual(capabilities.map(id => f.capabilityStatus(id)), ['REVOKED', 'REVOKED']);
  assert.equal((await call('/auth/account', auth(a))).status, 401);
  assert.equal((await call('/auth/account', auth(b))).status, 401);
});
