'use strict';
// X120 — Caracterización (sin red, con dobles) de la excepción G2 «bots reutilizados sin rotar» en Cloud y worker.
// Fija el comportamiento ACTUAL: el Cloud exige la fila SQL REUSED_UNROTATED cuando se acepta el riesgo; el worker
// solo exige que exista una fila de activación (authority.availability) y acepta la excepción por banderas.
// Si un proceso empieza a exigir (o deja de exigir) la fila, esta prueba se pone roja: el cambio es decisión del propietario.

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const assemblyPath = require.resolve('../catalog-assembly');
const gateway = require('../catalog-gateway-runtime');
const { readCatalogConfig } = require('../catalog/config');

const ACTIVATION_SQL = /FROM catalog_native_activation/;
const row = (exposure) => ({
  environment_id: 'env-x120', run_id: 'run-x120', transport_bot_ids: '["bot-1"]',
  direct_token_exposure: exposure, activated_at: new Date(0),
});

function harness(t, activationRows) {
  const queries = [];
  const ended = [];
  const pool = {
    query: async (sql) => {
      queries.push(String(sql));
      if (ACTIVATION_SQL.test(sql)) return { rows: activationRows };
      throw new Error(`unexpected SQL in X120 harness: ${sql}`);
    },
    connect: async () => { throw new Error('X120 harness: no client checkout expected'); },
    end: async () => { ended.push(true); },
  };
  const opened = [];
  const stubs = {
    './control-plane-cutover-runtime': { prepareControlPlaneCutover: async () => ({ authority: 'postgres' }) },
    './access-runtime': { configure() {}, catalogAccess: async () => ({}), projectAccess: async () => ({}) },
    './catalog/queries': { buildCatalogQueries: () => ({ keySource: 'fake' }) },
    './catalog/commands': { buildCatalogCommands: () => ({}) },
    './catalog/operations': { buildCatalogOperations: () => ({}) },
    './catalog-gateway-runtime': {
      // Gateway real (guarda incluida) con proveedor de sesiones de bot falso: nunca se abre Telegram.
      gatewayFromEnv: (input) => gateway.gatewayFromEnv({
        ...input, clientProvider: { open: async (botId) => { opened.push(botId); throw new Error('no network'); } }, sdk: { Api: {}, bigInt: BigInt },
      }),
    },
    './catalog/playback': { buildCatalogPlayback: () => null },
    './catalog/media': { buildCatalogMedia: () => null },
    './catalog-deletion-journal': { createFileDeletionJournal: () => ({}) },
    './catalog/purge': { buildCatalogPurge: (cfg) => ({ gateway: cfg ? cfg.gateway : null }) },
    './catalog/prefix-packs': { buildPrefixPacks: () => null },
    './catalog/direct': { buildCatalogDirect: () => null },
    './catalog/native-transport-provisioning': { buildNativeTransportProvisioner: () => null },
    './catalog/worker': { createCatalogWorker: (deps) => ({ deps }) },
  };
  const load = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (request) {
    if (this.filename === assemblyPath && Object.hasOwn(stubs, request)) return stubs[request];
    return load.call(this, request);
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  delete require.cache[assemblyPath];
  t.after(() => { delete require.cache[assemblyPath]; });
  const assembly = require(assemblyPath);
  const ctx = (env) => ({ pool, config: readCatalogConfig(env) });

  async function outcome(run) {
    try {
      const result = await run();
      if (result === null) return 'REFUSED';
      return result.mediaGateway || (result.purge && result.purge.gateway) ? 'GATEWAY' : 'NO_GATEWAY';
    } catch (error) {
      return `THROW ${error.message}`;
    }
  }
  return {
    queries, ended, opened,
    worker: (env) => outcome(() => assembly.assembleWorkerCatalog({ ctx: ctx(env), env: {} })),
    cloud: (env) => outcome(() => assembly.assembleServerCatalog({
      ctx: ctx(env), env: {}, cutover: { authority: 'postgres' }, onGatewayConfigured() {},
    })),
  };
}

const PROD = { NODE_ENV: 'production', BEATGALER_CATALOG_NATIVE_ENABLED: 'true', BEATGALER_CATALOG_GATEWAY_ENABLED: 'true' };
const OWNER = { BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED: 'true' };
const NOT_ACTIVATED = 'THROW CATALOG_UNAVAILABLE: catalog is unavailable (NOT_ACTIVATED)';
const CLOUD_ROW = 'THROW STOP-GATE: reused bot risk acceptance requires REUSED_UNROTATED SQL activation';
const CLOUD_NATIVE = 'THROW STOP-GATE: reused bot risk acceptance requires an enabled native PostgreSQL authority';
const GATEWAY_GATE = 'THROW STOP-GATE: BEATGALER_CATALOG_GATEWAY_ENABLED=true in production requires proven G2 or explicitly accepted reused-bot risk; refusing to start.';

// [caso, entorno, filas de activación, resultado worker, resultado Cloud]
const CASES = [
  ['banderas + fila REUSED_UNROTATED', { ...PROD, ...OWNER }, [row('REUSED_UNROTATED')], 'GATEWAY', 'GATEWAY'],
  // X120: el worker monta el gateway con una fila que NO registra la exposición reutilizada; el Cloud se niega.
  ['banderas + fila ROTATED (sin REUSED_UNROTATED)', { ...PROD, ...OWNER }, [row('ROTATED')], 'GATEWAY', CLOUD_ROW],
  ['banderas + fila FRESH_BOTS (sin REUSED_UNROTATED)', { ...PROD, ...OWNER }, [row('FRESH_BOTS')], 'GATEWAY', CLOUD_ROW],
  // Sin ninguna fila de activación el worker tampoco arranca: lo para authority.availability(), no la guarda G2.
  ['banderas + sin fila de activación', { ...PROD, ...OWNER }, [], NOT_ACTIVATED, CLOUD_ROW],
  ['fila REUSED_UNROTATED + sin banderas de excepción', PROD, [row('REUSED_UNROTATED')], GATEWAY_GATE, GATEWAY_GATE],
  ['parcial: excepción sin NATIVE', { ...PROD, ...OWNER, BEATGALER_CATALOG_NATIVE_ENABLED: 'false' }, [row('REUSED_UNROTATED')], 'REFUSED', CLOUD_NATIVE],
  ['parcial: excepción + NATIVE sin GATEWAY, fila ROTATED', { ...PROD, ...OWNER, BEATGALER_CATALOG_GATEWAY_ENABLED: '' }, [row('ROTATED')], 'NO_GATEWAY', CLOUD_ROW],
  // Con G2_APPROVED ninguno de los dos procesos consulta la exposición de la fila.
  ['parcial: G2_APPROVED sin excepción, fila ROTATED', { ...PROD, BEATGALER_CATALOG_G2_APPROVED: 'true' }, [row('ROTATED')], 'GATEWAY', 'GATEWAY'],
];

for (const [name, env, rows, workerExpected, cloudExpected] of CASES) {
  test(`X120 caracterización · ${name}`, async (t) => {
    const h = harness(t, rows);
    assert.equal(await h.worker(env), workerExpected, 'worker');
    assert.equal(await h.cloud(env), cloudExpected, 'Cloud');
    assert.deepEqual(h.opened, [], 'ningún bot abre sesión durante el arranque (gateway perezoso)');
  });
}

test('X120: el worker solo lee la fila mediante availability (mismo SELECT que la autoridad), nunca su exposición G2', async (t) => {
  const h = harness(t, [row('ROTATED')]);
  assert.equal(await h.worker({ ...PROD, ...OWNER }), 'GATEWAY');
  assert.deepEqual(h.queries, ['SELECT environment_id, run_id, transport_bot_ids, direct_token_exposure, activated_at FROM catalog_native_activation']);
  h.queries.length = 0;
  assert.equal(await h.cloud({ ...PROD, ...OWNER }), CLOUD_ROW);
  assert.deepEqual(h.queries, ['SELECT transport_bot_ids, direct_token_exposure FROM catalog_native_activation']);
});
