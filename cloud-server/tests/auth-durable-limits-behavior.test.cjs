'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

const reset = '/auth/password/reset/request';

test('IP limits precede parsing, and malformed input spends no target or shared quota', async () => {
  const events = [];
  const buckets = new Map();
  const quotaStore = {
    async consume(scope, key, limit) {
      const id = JSON.stringify([scope, key]);
      const count = (buckets.get(id) ?? 0) + 1;
      buckets.set(id, count);
      events.push(scope);
      return { allowed: count <= limit, retryAfterMs: 60_000 };
    },
    async cleanupExpired() {},
  };
  await withCloud(async (_app, send) => {
    const from = (ip, body) => send('POST', reset, { headers: { 'x-forwarded-for': ip }, body });
    const invalid = ['not an object', { email: { nested: true } }, { email: 'new@example.test' }];
    for (let i = 0; i < invalid.length; i++) {
      const response = await from('192.0.2.6', invalid[i]);
      assert.equal(response.status, i === 2 ? 429 : 400, response.data);
    }
    assert.deepEqual(events, Array(3).fill(`${reset}:ip`));
    const target = { email: account.email };
    assert.equal((await from('192.0.2.1', target)).status, 202);
    assert.equal((await from('192.0.2.1', target)).status, 202);
    const before = events.length;
    const blocked = await from('192.0.2.1', target);
    assert.equal(blocked.status, 429);
    assert.equal(JSON.parse(blocked.data).code, 'AUTH_RATE_LIMITED');
    assert.deepEqual(events.slice(before), [`${reset}:ip`]);
    assert.equal((await from('192.0.2.2', target)).status, 202, 'another IP retains its own quota');
    const repeated = await send('GET', '/auth/oauth/x/callback?state=a&state=b&code=c&code=d');
    assert.equal(repeated.status, 400);
    assert.equal((await send('GET', '/healthz')).status, 200);
  }, {
    quotaStore, requestTimeoutMs: 8_000, warmup: false,
    prepare() {
      Object.assign(process.env, { BEATGALER_TRUST_PROXY_HOPS: '1', BEATGALER_AUTH_SEND_IP_MAX: '2',
        BEATGALER_AUTH_SEND_TARGET_MAX: '5' });
    },
  });
});
