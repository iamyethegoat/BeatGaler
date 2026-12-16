'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('../password-kdf');

test('composed login cannot take another account installation or emit a credential on conflict', async () => {
  const email = 'other@example.test';
  const foreignInstallation = 'foreign-installation';
  let otherId;
  await withCloud(async (_app, send) => {
    const login = (address, installation) => send('POST', '/auth/login', {
      headers: { 'x-beatgaler-client': 'web' },
      body: { email: address, password: account.password, beatgalerUserId: installation },
    });
    const rejected = await login(account.email, foreignInstallation);
    assert.equal(rejected.status, 403, rejected.data);
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal(JSON.parse(rejected.data).token, undefined);
    const owner = await login(email, foreignInstallation);
    assert.equal(owner.status, 200, owner.data);
    assert.equal(JSON.parse(owner.data).user.id, otherId);
    assert.equal((await login(account.email, account.beatgalerUserId)).status, 200);
  }, {
    async seedAuthority({ seed }) {
      const salt = 'abcdef0123456789abcdef0123456789';
      const password = { hash: await hashPassword(account.password, salt), salt, algorithm: PASSWORD_HASH_ALGORITHM };
      otherId = seed.user({ username: 'other', email, password });
      seed.vault(otherId, { title: 'Otro vault' });
      seed.installation(otherId, foreignInstallation);
    },
  });
});
