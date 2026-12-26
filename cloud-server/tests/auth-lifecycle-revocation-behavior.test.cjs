'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { SESSION_COOKIE } = require('../account-request-credentials');
const { sha256String } = require('../auth-helpers');

test('revocation by another authority runtime rejects both bearer and cookie without affecting another session', async () => {
  await withCloud(async (_app, send, memory) => {
    const { port } = memory.authority;
    const userId = account.id;
    const proof = { kind: 'password', userId, generation: '1' };
    const token = await port.issue({ userId, proof });
    const other = await port.issue({ userId, proof });
    const sessionHash = sha256String(token);
    const call = headers => send('POST', '/auth/account', { rawWeb: true, headers, body: {} });
    const bearer = { authorization: `Bearer ${token}` };
    const browser = { 'x-beatgaler-client': 'web', cookie: `${SESSION_COOKIE}=${token}` };
    assert.equal((await call(bearer)).status, 200);
    await memory.reopen().sessions.revoke({ actor: { userId, sessionHash }, target: sessionHash });
    for (const headers of [bearer, browser]) {
      const response = await call(headers);
      assert.equal(response.status, 401, response.data);
      assert.equal(JSON.parse(response.data).code, 'SESSION_INVALID');
    }
    assert.ok(await port.resolve(sha256String(other)));
  });
});
