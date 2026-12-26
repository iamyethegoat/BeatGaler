'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootCloud } = require('./helpers/boot-gates.cjs');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');

const { url, allow } = runnerDatabase();
const pg = {
  DATABASE_URL: url,
  BEATGALER_POSTGRES_SSL_MODE: 'disable',
  BEATGALER_SIGNUP_PEPPER: 'test-only-authority-pepper-0123456789abcdef',
  BEATGALER_SECRET_ENVELOPE_KEY_B64: Buffer.alloc(32, 7).toString('base64'),
};

test('the real composed Cloud boots the PostgreSQL account authority on a fresh database', async () => {
  const result = await bootCloud(pg, { pgAllow: allow, timeoutMs: 90_000 });
  assert.equal(result.failureMessage, null, result.output.slice(-1500));
  assert.equal(result.listening, true, result.output.slice(-1500));
  assert.match(result.output, /authority=postgres accounts=postgres/);
});

test('the real composed Cloud refuses to start without DATABASE_URL', async () => {
  const result = await bootCloud({ ...pg, DATABASE_URL: undefined }, { pgAllow: allow });
  assert.equal(result.listening, false);
  assert.match(result.failureMessage ?? '', /ACCOUNT_AUTHORITY_POSTGRES_REQUIRED/);
  assert.notEqual(result.exitCode, 0);
});
