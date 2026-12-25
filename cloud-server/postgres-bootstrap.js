'use strict';

const { requiredEnv } = require('./runtime-env');
const { postgresConfig, createPostgresPool } = require('./postgres-runtime-config');
const { applyMigrations, assertKnownMigrations } = require('./postgres-migrations');
const { recordError } = require('./error-log');

async function startPostgresControlPlane({ env = requiredEnv(), PoolCtor, apply = applyMigrations, forwardGuard = assertKnownMigrations,
  enableExternalWait = true, onMigrationError = () => {} } = {}) {
  const config = postgresConfig(env);
  if (!config.enabled) return Object.freeze({ enabled: false, pool: null, externalWaitPool: null, migrations: null });

  const Pool = PoolCtor || require('pg').Pool;
  const pool = createPostgresPool(Pool, env);
  let externalWaitPool = null;
  try {
    if (enableExternalWait) externalWaitPool = createPostgresPool(Pool, env, { externalWait: true });
    const migrations = await apply(pool);
    // T16: guarda hacia delante tras aplicar lo conocido; una DB "por delante" del binario detiene el arranque.
    if (typeof forwardGuard === 'function') await forwardGuard(pool);
    return Object.freeze({ enabled: true, pool, externalWaitPool, migrations });
  } catch (error) {
    try { onMigrationError(); } catch (_) {}
    await closePostgresPools(pool, externalWaitPool);
    throw error;
  }
}

// E5 · P10: pools only. Nothing migrates before the single-Cloud lock (cloud-authority-boot.js decides when).
async function openPostgresPools({ env = requiredEnv(), PoolCtor, enableExternalWait = true } = {}) {
  const config = postgresConfig(env);
  if (!config.enabled) throw new Error('STOP-ENV ACCOUNT_AUTHORITY_POSTGRES_REQUIRED: PostgreSQL is not enabled.');
  const Pool = PoolCtor || require('pg').Pool;
  const pool = createPostgresPool(Pool, env);
  let externalWaitPool = null;
  try {
    if (enableExternalWait) externalWaitPool = createPostgresPool(Pool, env, { externalWait: true });
    // PostgreSQL unavailable fails here, before anything can listen.
    await pool.query('SELECT 1');
    return Object.freeze({ pool, externalWaitPool });
  } catch (error) {
    await closePostgresPools(pool, externalWaitPool);
    throw new Error(`STOP-ENV POSTGRES_UNAVAILABLE: ${error?.code || 'connection failed'}`);
  }
}

function createQueuePool(env = requiredEnv()) {
  return createPostgresPool(require('pg').Pool, env, { max: 1 });
}

async function closePostgresPools(...pools) {
  await Promise.allSettled(pools.filter(Boolean).map(async pool => pool.end()));
}

function installPostgresShutdown(pool, processLike = process, { externalWaitPool, getQueuePool = () => null, beforeClose = async () => {} } = {}) {
  if (!pool || typeof pool.end !== 'function') return () => {};
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await beforeClose(); } catch (error) { recordError('shutdown', error); }
    await closePostgresPools(pool, externalWaitPool, getQueuePool());
  };
  const onSignal = () => { void close(); };
  processLike.once('SIGINT', onSignal);
  processLike.once('SIGTERM', onSignal);
  return close;
}

module.exports = { closePostgresPools, createQueuePool, openPostgresPools, startPostgresControlPlane, installPostgresShutdown };
