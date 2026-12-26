'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('the composed Cloud answers every request with its id, and a hidden 503 leaves the reason under that id', async () => {
  const lines = [];
  const original = console.error;
  const quotaStore = {
    async consume(scope) {
      if (scope.startsWith('/auth/password/reset/request')) throw Object.assign(new Error('relation "auth_rate_limit_buckets" does not exist'), { code: '42P01' });
      return { allowed: true, count: 1, remaining: 1, retryAfterMs: 1000 };
    },
    async cleanupExpired() {},
  };
  await withCloud(async (_app, request) => {
    const status = await request('GET', '/transport/status');
    assert.match(status.headers['x-request-id'], /^[0-9a-f]{8}$/);
    console.error = (...parts) => lines.push(parts.join(' '));
    let answer;
    try {
      answer = await request('POST', '/auth/password/reset/request', { body: { email: account.email },
        headers: { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1' } });
    } finally { console.error = original; }
    assert.deepEqual([answer.status, JSON.parse(answer.data).code], [503, 'AUTH_RATE_LIMIT_STORE_UNAVAILABLE']);
    const [entry] = lines.filter(line => line.startsWith('[error] ')).map(line => JSON.parse(line.slice(8)));
    assert.deepEqual([entry.requestId, entry.route, entry.code], [answer.headers['x-request-id'], '/auth/password/reset/request', '42P01']);
    assert.equal(lines.join('\n').includes(account.email), false);
  }, { quotaStore });
});
