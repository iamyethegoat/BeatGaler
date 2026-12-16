'use strict';

// X80-C U2: Direct containment decides only from the session resolved by P9-B and its installation link. It reads no
// accounts file, keeps no session bindings and writes nothing; sign-in, logout, disconnect and OAuth guard themselves.
const assert = require('node:assert/strict');
const test = require('node:test');
const { installationOwner, installHttpContainment, wrapHttpContainmentPost, wrapHttpContainmentGet } = require('../http-containment');

function response() {
  const res = { statusCode: 200, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  return res;
}

// A request whose session P9-B already resolved, with the installation fields of `resolve`.
function signed(userId, { installationId = 'own', owned = true, body = {}, headers = {} } = {}) {
  return { headers, body, beatgalerSessionSecurity: { ok: true, innerHash: `hash-${userId}`, userId,
    record: { user_id: userId, installation_id: installationId, installation_linked_at: installationId && owned ? new Date(1) : null } } };
}

function run(req) {
  const res = response();
  let passed = false;
  installationOwner(req, res, () => { passed = true; });
  return { passed, status: res.statusCode, error: res.body?.error };
}

test('the resolved session authorizes its own linked installation and replaces the body one', () => {
  const own = signed('usr_a', { body: { beatgalerUserId: 'foreign' } });
  assert.equal(run(own).passed, true);
  assert.equal(own.body.beatgalerUserId, 'own');
  const noBody = signed('usr_a', { body: undefined });
  assert.equal(run(noBody).passed, true);
  assert.deepEqual(noBody.body, { beatgalerUserId: 'own' });
  for (const [req, status, error] of [
    [signed('usr_a', { installationId: null }), 403, 'This session is not bound to an authorized BeatGaler installation. Sign in again.'],
    [signed('usr_a', { owned: false }), 403, 'This installation is not authorized for the signed-in account.'],
    // No resolved session (absent, revoked, or an account with a tombstone, which `resolve` excludes).
    [{ headers: { authorization: 'Bearer token' }, body: {} }, 401, 'Session expired. Sign in again.'],
    [{ headers: {}, body: {}, beatgalerSessionSecurity: { ok: false } }, 401, 'Session expired. Sign in again.'],
  ]) {
    assert.deepEqual(Object.values(run(req)), [false, status, error]);
  }
});

test('the wrappers guard the installation routes only, and only once installed', () => {
  const ctx = { entries: {} };
  const register = (wrap, routePath, handlers) => wrap.call({ ctx, next: (_route, ...list) => list }, routePath, handlers);
  const handler = () => {};
  assert.deepEqual(register(wrapHttpContainmentPost, '/events/ticket', [handler]), [handler], 'not installed: pass through');
  installHttpContainment(ctx);
  for (const route of ['/auth/register', '/auth/login', '/auth/session', '/auth/logout', '/auth/oauth/start',
    '/auth/oauth/poll', '/telegram/disconnect', '/image/fetch']) {
    assert.deepEqual(register(wrapHttpContainmentPost, route, [handler]), [handler], route);
  }
  assert.deepEqual(register(wrapHttpContainmentGet, '/auth/oauth/:provider/callback', [handler]), [handler]);
  for (const route of ['/events/ticket', '/telegram/connect/start']) {
    assert.deepEqual(register(wrapHttpContainmentPost, route, [handler]), [installationOwner, handler], route);
  }
  assert.deepEqual(register(wrapHttpContainmentGet, '/telegram/connect/status', [handler]), [installationOwner, handler]);
  assert.deepEqual(register(wrapHttpContainmentGet, '/events/ticket', [handler]), [handler], 'the method counts');
});
