'use strict';
// Runner separado del worker del catálogo: exige PostgreSQL, un Cloud vivo y la activación. Sin gateway (BEATGALER_CATALOG_GATEWAY_ENABLED) solo
// ejecuta jobs SQL (conjuntos, lotes bulk, commits); los de verificación/reconciliación quedan en reintento acotado.
// SIGTERM/SIGINT: deja de reclamar, termina los handlers en curso y sale; leases y checkpoints quedan durables (no borra jobs).
require('dotenv').config({ quiet: true });
const { getRuntimeEnv } = require('./runtime-env');
const { readCatalogConfig } = require('./catalog/config');
const { openPostgresPools } = require('./postgres-bootstrap');
const { postgresConfig } = require('./postgres-runtime-config');
const { assembleWorkerCatalog } = require('./catalog-assembly');
const { assertAccountAuthorityConfig, assertExactSchema } = require('./cloud-authority-boot');
const { guardEpoch } = require('./identity-oauth-evidence');
const { recordError } = require('./error-log');
const { installProcessGuards } = require('./process-guards');
const { startPeriodicPass } = require('./periodic-pass');

// E5 · P10 (§10.3): the worker starts AFTER the Cloud, on the exact schema, without migrating or decrypting accounts.
// A live Cloud is the single holder of the authority lock with a published epoch; without it the worker refuses.
async function requireWorkerAuthority(pool, { exactSchema = assertExactSchema, liveEpoch = query => guardEpoch(query) } = {}) {
  await exactSchema(pool);
  const epoch = await liveEpoch((sql, values) => pool.query(sql, values));
  if (!epoch) throw new Error('STOP-ENV CATALOG_WORKER_CLOUD_REQUIRED: no live Cloud holds the authority lock.');
  return epoch;
}

async function main() {
  const env = getRuntimeEnv();
  const config = readCatalogConfig(env);
  assertAccountAuthorityConfig(env);
  const postgres = postgresConfig(env);
  const { pool } = await openPostgresPools({ env, enableExternalWait: false });
  try {
    await requireWorkerAuthority(pool);
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }
  const ctx = Object.freeze({ pool, config, postgres });
  const { worker, gatewayRuntime, mediaGateway } = await assembleWorkerCatalog({ ctx, env });
  let shuttingDown = false;
  let stopHealth = () => {};
  const shutdown = async (signal, code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[catalog-worker] ${signal}: stopping (leases and checkpoints stay durable)`);
    await Promise.all([stopHealth(), worker.stop()]);
    await gatewayRuntime?.close?.();
    await pool.end().catch(() => {});
    process.exit(code);
  };
  installProcessGuards({ stop: (reason) => shutdown(reason, 1) });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  worker.start();
  const { claimMax, leaseMs, globalConcurrency, perLibraryConcurrency } = worker.options;
  console.log(
    `[catalog-worker] started owner=${worker.owner} gateway=${mediaGateway ? 'bot-router(lazy)' : 'none'} claimMax=${claimMax}` +
      ` lease=${leaseMs}ms concurrency=${globalConcurrency}/${perLibraryConcurrency}`,
  );
  const reportHealth = async () => console.log('[catalog-worker] health', JSON.stringify(await worker.health()));
  stopHealth = startPeriodicPass({
    intervalMs: config.workerHealthMs,
    run: () => reportHealth().catch((error) => recordError('catalog-worker', error)),
  });
}

if (require.main === module) {
  main().catch((error) => { console.error('[catalog-worker] fatal', error?.message || error); process.exit(1); });
}
module.exports = { main, requireWorkerAuthority };
