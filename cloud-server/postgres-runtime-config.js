'use strict';

const { requiredEnv } = require('./runtime-env');

function integerEnv(value, fallback, { min, max, name }) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function postgresConfig(env = requiredEnv()) {
  const connectionString = String(env.DATABASE_URL || '').trim();
  if (!connectionString) throw new Error('PostgreSQL requires DATABASE_URL.');
  const sslMode = String(env.BEATGALER_POSTGRES_SSL_MODE || 'require').toLowerCase();
  if (!['disable', 'require'].includes(sslMode)) {
    throw new Error('BEATGALER_POSTGRES_SSL_MODE must be disable or require.');
  }
  return Object.freeze({
    connectionString,
    max: integerEnv(env.BEATGALER_POSTGRES_POOL_MAX, 10, { min: 1, max: 100, name: 'BEATGALER_POSTGRES_POOL_MAX' }),
    externalWaitMax: integerEnv(env.BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX, 3, { min: 1, max: 100, name: 'BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX' }),
    connectionTimeoutMillis: integerEnv(env.BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS, 5000, { min: 100, max: 60000, name: 'BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS' }),
    idleTimeoutMillis: integerEnv(env.BEATGALER_POSTGRES_IDLE_TIMEOUT_MS, 30000, { min: 1000, max: 600000, name: 'BEATGALER_POSTGRES_IDLE_TIMEOUT_MS' }),
    statementTimeoutMillis: integerEnv(env.BEATGALER_POSTGRES_STATEMENT_TIMEOUT_MS, 15000, { min: 100, max: 300000, name: 'BEATGALER_POSTGRES_STATEMENT_TIMEOUT_MS' }),
    ssl: sslMode === 'require' ? { rejectUnauthorized: true } : false,
  });
}

function createPostgresPool(Pool, env = requiredEnv(), options = {}) {
  if (typeof Pool !== 'function') throw new Error('A PostgreSQL Pool constructor is required.');
  const { externalWait = false } = options;
  const config = postgresConfig(env);
  const pool = new Pool({
    connectionString: config.connectionString,
    max: options.max ?? (externalWait ? config.externalWaitMax : config.max),
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    statement_timeout: config.statementTimeoutMillis,
    ssl: Object.hasOwn(options, 'ssl') ? options.ssl : config.ssl,
    application_name: options.max === 1 ? 'beatgaler-cloud-save-queue' : externalWait ? 'beatgaler-cloud-external-wait' : 'beatgaler-cloud',
  });
  pool.on('error', () => console.error('[postgres-pool] idle-client-error'));
  // pg solo mantiene su propio oyente mientras el cliente está inactivo.
  pool.on('connect', (client) => {
    client.on('error', () => console.error('[postgres-pool] client-error'));
  });
  return pool;
}

module.exports = { postgresConfig, createPostgresPool };
