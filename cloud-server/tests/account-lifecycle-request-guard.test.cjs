'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { SESSION_COOKIE } = require('../account-request-credentials');
const { createSessionSecurityRuntime } = require('../session-security');
const { createSessionAuthority } = require('../session-authority');
const { sha256String } = require('../auth-helpers');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');
const { listen } = require('./helpers/account-b-http.cjs');

test('a revoked cookie is rejected before the core handler and incidental Polar credentials are ignored', async t => {
  const fixture = createMemoryFixture();
  const userId = fixture.seed.user({ username: 'guard', email: 'guard@example.test' });
  const session = await fixture.port.sessions.issue({ userId, proof: { kind: 'password', userId, generation: '1' } });
  const sessionHash = sha256String(session);
  let calls = 0;
  const sessions = createSessionAuthority({
    ...fixture.port.sessions,
    resolve(hash) { calls++; return fixture.port.sessions.resolve(hash); },
  });
  const security = createSessionSecurityRuntime({ sessions });
  const router = express.Router();
  router.use(security.requestMiddleware);
  router.get('/read', (_req, res) => res.json({ reached: true }));
  router.post('/webhooks/polar', (_req, res) => res.json({ reached: true }));
  const listener = await listen(router);
  t.after(() => listener.close());
  const headers = { 'x-beatgaler-client': 'web', cookie: `${SESSION_COOKIE}=${session}` };
  const read = credentials => listener.request('/read', { method: 'GET', headers: credentials });
  assert.equal((await read({ authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await read({})).status, 200);
  assert.equal((await read(headers)).status, 200);
  assert.equal(calls, 2);
  await fixture.reopen().sessions.revoke({ actor: { userId, sessionHash }, target: sessionHash });
  const rejected = await read(headers);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.body.code, 'SESSION_INVALID');
  assert.match(rejected.cookies[0], /Max-Age=0/);
  assert.equal((await listener.request('/webhooks/polar', { headers: { ...headers, authorization: 'Bearer incidental' } })).status, 200);
  assert.equal(calls, 3);
});
