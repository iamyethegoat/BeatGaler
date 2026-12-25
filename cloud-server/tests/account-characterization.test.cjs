'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('account entry never refreshes an expired provider token and disconnect requires reauthentication', async () => {
  let readProfile;
  const disconnects = [];
  const { attempts } = require('./helpers/catalog-net-guard.cjs');
  await withCloud(async (_app, send) => {
    const login = await send('POST', '/auth/login', {
      body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
    });
    assert.equal(login.status, 200, login.data);
    const token = JSON.parse(login.data).token;
    assert.ok(token);
    const headers = { authorization: `Bearer ${token}` };
    const restored = await send('POST', '/auth/session', { headers, body: { beatgalerUserId: account.beatgalerUserId } });
    const view = await send('POST', '/auth/account', { headers, body: {} });
    for (const response of [login, restored, view]) {
      assert.equal(response.status, 200, response.data);
      assert.deepEqual(JSON.parse(response.data).user.providers.x, { connected: true, username: 'composition', name: null });
      assert.doesNotMatch(response.data, /expired-(access|refresh)-fixture/);
    }
    const unlink = await send('POST', '/auth/oauth/disconnect', { headers, body: { provider: 'x' } });
    assert.equal(unlink.status, 401, unlink.data);
    assert.equal(JSON.parse(unlink.data).code, 'REAUTH_REQUIRED');
    assert.deepEqual(disconnects, [], 'H3: zero disconnect effects before proof');
    assert.deepEqual(attempts.filter(entry => entry.host !== '127.0.0.1'), [], '§5.4: entry and projection do not call the provider');
  }, {
    prepare() {
      Object.assign(process.env, { BEATGALER_OAUTH_PUBLIC_BASE: 'https://oauth.example.test',
        X_CLIENT_ID: 'fixture-x', X_CLIENT_SECRET: 'fixture-x-secret' });
    },
    seedAuthority(memory) { readProfile = memory.reopen().accounts.profile; },
    accountOverrides: {
      async profile(actor) {
        const profile = await readProfile(actor);
        profile.user.providers.x = { id: 'x-fixture', username: 'composition', tokenExpiresAt: 1,
          accessToken: 'expired-access-fixture', refreshToken: 'expired-refresh-fixture' };
        return profile;
      },
      async disconnectProvider(input) { disconnects.push(input); },
    },
  });
});
