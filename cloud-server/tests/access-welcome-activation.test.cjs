'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createAccountEmailRoutes } = require('../account-email-routes');
const { failure } = require('../identity-command');
const { listen, testGuards } = require('./helpers/account-http.cjs');

test('verification retries a failed authority command and rejects replay', async t => {
  const pending = new Set(['verification-fixture']);
  const verified = new Set();
  let failOnce = true;
  const server = await listen(createAccountEmailRoutes({
    ...testGuards(),
    accounts: {
      async verifyEmail({ token }) {
        if (failOnce) {
          failOnce = false;
          throw failure('SESSION_AUTHORITY_UNAVAILABLE');
        }
        if (!pending.delete(token)) throw failure('ACCOUNT_TOKEN_INVALID');
        verified.add(token);
      },
    },
  }));
  t.after(() => server.close());
  const confirm = () => server.request('/auth/email/verification/confirm', { body: { token: 'verification-fixture' } });
  const failed = await confirm();
  assert.deepEqual([failed.status, failed.body.code, verified.size], [503, 'EMAIL_VERIFICATION_RETRY', 0]);
  const retry = await confirm();
  assert.deepEqual([retry.status, retry.body, verified.size], [200, { ok: true, verified: true }, 1]);
  const replay = await confirm();
  assert.deepEqual([replay.status, replay.body.code, verified.size], [400, 'EMAIL_VERIFICATION_INVALID', 1]);
});
