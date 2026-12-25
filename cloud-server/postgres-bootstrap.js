'use strict';

const { requiredEnv } = require('./runtime-env');
const { createPostgresPool } = require('./postgres-runtime-config');
const { recordError } = require('./error-log');

// E5 · P10: pools only. Nothing migrates before the single-Cloud lock (cloud-authority-boot.js decides when).
async function openPostgresPools({ env = requiredEnv(), PoolCtor, enableExternalWait = true } = {}) {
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

module.exports = { closePostgresPools, openPostgresPools, installPostgresShutdown };
