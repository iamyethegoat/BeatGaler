'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getRuntimeEnv } = require('../runtime-env');
const { readCatalogConfig } = require('../catalog/config');

test('runtime environment keeps the live object and parses the current values on each call', (t) => {
  const keys = [
    'BEATGALER_CATALOG_WORKER_ENABLED',
    'BEATGALER_CATALOG_WORKER_HEALTH_MS',
  ];
  const original = keys.map(key => process.env[key]);
  t.after(() => {
    for (const [index, key] of keys.entries()) {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    }
  });
  for (const key of keys) delete process.env[key];

  const env = getRuntimeEnv();
  assert.equal(env, process.env);
  assert.equal(readCatalogConfig(env).workerEnabled, false);
  assert.equal(readCatalogConfig(env).workerHealthMs, 60_000);

  env.BEATGALER_CATALOG_WORKER_ENABLED = 'TrUe';
  env.BEATGALER_CATALOG_WORKER_HEALTH_MS = '2500';
  assert.equal(readCatalogConfig(env).workerEnabled, true);
  assert.equal(readCatalogConfig(env).workerHealthMs, 2500);

  env.BEATGALER_CATALOG_WORKER_ENABLED = ' true ';
  env.BEATGALER_CATALOG_WORKER_HEALTH_MS = 'invalid';
  assert.equal(readCatalogConfig(env).workerEnabled, false);
  assert.ok(Number.isNaN(readCatalogConfig(env).workerHealthMs));
});

test('las fábricas sin env explícito fallan con un error claro', () => {
  const { postgresConfig } = require('../postgres-runtime-config');
  const { createOperationsRuntime } = require('../operations-runtime');
  assert.throws(() => postgresConfig(), { name: 'TypeError', message: 'env required' });
  assert.throws(() => createOperationsRuntime({}), { name: 'TypeError', message: 'env required' });
  assert.equal(postgresConfig({}).enabled, false);
});
