'use strict';

// X80-C policy (U1 open point): behind the proxy the Cloud uses the Host header only and compares it with an exact
// configured host. X-Forwarded-Host is never trusted (there is no allow-list), so a forged one cannot pass the OAuth
// Web gate nor change the SameSite of the session cookies.
const assert = require('node:assert/strict');
const test = require('node:test');
const { requestHost, clearBrowserCookies } = require('../account-request-credentials');

const req = headers => ({ headers });
const sameSite = request => {
  const cookies = [];
  clearBrowserCookies(request, { getHeader: () => cookies.length ? cookies : undefined,
    setHeader: (_name, value) => { cookies.splice(0, cookies.length, ...value); } });
  return cookies.map(cookie => /SameSite=(\w+)/.exec(cookie)[1]);
};

test('requestHost reads Host only and ignores X-Forwarded-Host', () => {
  assert.equal(requestHost(req({ host: 'Api.BeatGaler.com' })), 'api.beatgaler.com');
  assert.equal(requestHost(req({ host: 'api.beatgaler.com', 'x-forwarded-host': 'evil.example' })), 'api.beatgaler.com');
  assert.equal(requestHost(req({ 'x-forwarded-host': 'api.beatgaler.com' })), '', 'no Host: nothing matches (fail-closed)');
});

test('a forged X-Forwarded-Host does not turn a cross-site origin into a same-site cookie', () => {
  assert.deepEqual(sameSite(req({ host: 'api.beatgaler.com', origin: 'https://api.beatgaler.com' })), ['Strict', 'Strict']);
  assert.deepEqual(sameSite(req({ host: 'api.beatgaler.com', origin: 'https://evil.example',
    'x-forwarded-host': 'evil.example' })), ['None', 'None']);
});

// X80-C policy (U1 open point): the profile read of /auth/email/verification/request stays inside its delivery window.
test('withinBudget: a read slower than the window yields undefined at the deadline; a fast read keeps its value', async () => {
  const { withinBudget } = require('../cloud-account-composition');
  const started = Date.now();
  assert.equal(await withinBudget(new Promise(() => {}), 50), undefined);
  assert.ok(Date.now() - started < 1000, 'the hung read does not hold the slot');
  assert.deepEqual(await withinBudget(Promise.resolve({ user: { email: 'a@example.test' } }), 50),
    { user: { email: 'a@example.test' } });
  await assert.rejects(withinBudget(Promise.reject(Object.assign(new Error('x'), { code: 'E' })), 50), { code: 'E' });
});
