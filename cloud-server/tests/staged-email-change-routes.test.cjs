'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createAccountEmailRoutes } = require('../account-email-routes');
const { listen, testGuards } = require('./helpers/account-http.cjs');

test('staged resend keeps its cooldown and limit public, and its parser ahead of commands', async t => {
  const calls = [];
  const actor = { userId: 'user', sessionHash: 'a'.repeat(64) };
  const router = createAccountEmailRoutes({
    ...testGuards({ resolveActor: async () => actor }),
    deliveryConfigured: true,
    accounts: {
      async resendEmailChange(input) {
        calls.push(input);
        const code = calls.length === 1 ? 'EMAIL_CHANGE_RESEND_COOLDOWN' : 'EMAIL_CHANGE_RESEND_LIMIT';
        throw Object.assign(new Error('private upstream details'), { code, retryAfterMs: 2100 });
      },
    },
  });
  const server = await listen(router);
  t.after(() => server.close());
  const route = '/auth/email/change/resend';
  const oversized = await server.request(route, { body: { pad: 'x'.repeat(17 * 1024) } });
  assert.equal(oversized.status, 413);
  assert.deepEqual(calls, []);
  for (const [code, message] of [
    ['EMAIL_CHANGE_RESEND_COOLDOWN', 'Wait before requesting another confirmation message.'],
    ['EMAIL_CHANGE_RESEND_LIMIT', 'Confirmation message limit reached. Start again later.'],
  ]) {
    const response = await server.request(route, { body: {} });
    assert.equal(response.status, 429);
    assert.deepEqual(response.body, { code, error: message });
    assert.equal(response.headers['retry-after'], '3');
  }
  assert.deepEqual(calls, [{ actor }, { actor }]);
});
