'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stableUserId, usernameSeed } = require('../signup-activation-coordinator');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('a signup user id and its username seed are stable', () => {
  const first = stableUserId('signup-first');
  assert.equal(first, stableUserId('signup-first'));
  const second = stableUserId('signup-second');
  assert.notEqual(first, second);
  assert.ok(Number.isInteger(usernameSeed(first)) && usernameSeed(first) >= 0 && usernameSeed(first) < 10_000);
});

test('the composed login accepts email and does not resolve a username as a credential', async () => {
  await withCloud(async (_app, send) => {
    const login = email => send('POST', '/auth/login', { headers: { 'x-beatgaler-client': 'web' },
      body: { email, password: account.password, beatgalerUserId: account.beatgalerUserId } });
    const accepted = await login(account.email);
    assert.equal(accepted.status, 200, accepted.data);
    const rejected = await login(account.username);
    // Contrato público de main (R2): un nombre de usuario recibe 401 EMAIL_LOGIN_REQUIRED con el texto de cualquier denegación.
    assert.equal(rejected.status, 401, rejected.data);
    assert.deepEqual(JSON.parse(rejected.data), { error: 'Invalid email or password.', code: 'EMAIL_LOGIN_REQUIRED' });
    assert.equal(rejected.headers['set-cookie'], undefined);
  });
});
