'use strict';

const assert = require('assert');
const { EventEmitter } = require('node:events');
const { postgresConfig, createPostgresPool } = require('../postgres-runtime-config.js');

const DATABASE_URL = 'postgres://example.invalid/beatgaler';
assert.throws(() => postgresConfig({}), /requires DATABASE_URL/);
assert.throws(() => postgresConfig({ DATABASE_URL, BEATGALER_POSTGRES_SSL_MODE: 'prefer' }), /disable or require/);
assert.throws(() => postgresConfig({ DATABASE_URL, BEATGALER_POSTGRES_POOL_MAX: '0' }), /between 1 and 100/);

class FakePool extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
  }
}

const pool = createPostgresPool(FakePool, {
  DATABASE_URL,
  BEATGALER_POSTGRES_SSL_MODE: 'disable',
  BEATGALER_POSTGRES_POOL_MAX: '12',
  BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS: '4000',
  BEATGALER_POSTGRES_IDLE_TIMEOUT_MS: '20000',
  BEATGALER_POSTGRES_STATEMENT_TIMEOUT_MS: '10000',
});
assert.equal(pool.options.max, 12);
assert.equal(pool.options.ssl, false);
assert.equal(pool.options.application_name, 'beatgaler-cloud');
assert.equal(pool.options.statement_timeout, 10000);

console.log('PASS PostgreSQL runtime config: bounds, fail-closed');
