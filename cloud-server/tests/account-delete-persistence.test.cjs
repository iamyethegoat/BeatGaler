'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { sha256String } = require('../auth-helpers');

test('X123: deletion through the composed router persists only in the authority and survives reopening it', async () => {
  await withCloud(async (_app, send, memory) => {
    const { port } = memory.authority;
    const userId = account.id;
    const proof = { kind: 'password', userId, generation: '1' };
    const token = await port.issue({ userId, proof, installationId: account.beatgalerUserId });
    const sessionHash = sha256String(token);
    const actor = { userId, sessionHash };
    const permit = await port.accounts.issueReauth({ actor, proof: { ...proof, sessionHash } });
    const headers = { authorization: `Bearer ${token}` };
    const deleted = await send('POST', '/auth/account/delete', { headers, body: { reauthToken: permit.reauth_token } });
    assert.equal(deleted.status, 200, deleted.data);
    assert.equal(JSON.parse(deleted.data).deleted, true);
    assert.equal(await memory.reopen().sessions.resolve(sessionHash), null);
    assert.equal(await memory.reopen().accounts.loginCandidate(account.email), null);
    const replay = await send('POST', '/auth/account', { headers, body: {} });
    assert.equal(replay.status, 401, replay.data);
    const files = fs.readdirSync(process.env.BEATGALER_STATE_DIR, { recursive: true }).map(name => path.basename(name));
    assert.deepEqual(files.filter(name => /^(accounts-data|account-lifecycle-state|authz-session-bindings)\.json(?:\.|$)/.test(name)), []);
  });
});
