'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const assemblyPath = require.resolve('../catalog-assembly');
const gateway = require('../catalog-gateway-runtime');
const { readCatalogConfig } = require('../catalog/config');

function fixture(t, { cutoverAuthority = 'postgres', nativeEnabled = true, activationRows = [] } = {}) {
  const limits = { maxBeats: 7, youtubePerDay: 30, youtubePerMonth: 300 };
  const calls = [];
  const record = (name, result) => (...args) => {
    calls.push([name, ...args]);
    return result;
  };
  const cutover = { authority: cutoverAuthority };
  const pool = { query: record('query', { rows: activationRows }), end: record('end') };
  const authority = { config: { nativeEnabled }, availability: record('availability') };
  const queries = { keySource: 'fake' };
  const commands = {};
  const operations = {};
  const purge = {};
  const worker = {};
  const prepareControlPlaneCutover = record('cutover', cutover);
  const stubs = {
    './control-plane-cutover-runtime': { prepareControlPlaneCutover },
    './access-runtime': { configure: record('access'), catalogAccess: record('catalogAccess', limits), projectAccess: record('projectAccess') },
    './catalog/authority': { createCatalogAuthority: record('authority', authority) },
    './catalog/queries': { buildCatalogQueries: record('queries', queries) },
    './catalog/commands': { buildCatalogCommands: record('commands', commands) },
    './catalog/operations': { buildCatalogOperations: record('operations', operations) },
    './catalog-gateway-runtime': {
      gatewayFromEnv: (config) => {
        record('gateway')(config);
        return gateway.gatewayFromEnv({ ...config, clientProvider: { open() {} }, sdk: { Api: {}, bigInt: BigInt } });
      },
    },
    './catalog/playback': { buildCatalogPlayback: record('playback') },
    './catalog/media': { buildCatalogMedia: record('media') },
    './catalog-deletion-journal': { createFileDeletionJournal: record('journal', {}) },
    './catalog/purge': { buildCatalogPurge: record('purge', purge) },
    './catalog/prefix-packs': { buildPrefixPacks: record('prefixPacks') },
    './catalog/publisher-presets': { buildPublisherPresets: record('publisherPresets') },
    './catalog/publish-permits': { buildPublishPermits: record('publishPermits') },
    './catalog/direct': { buildCatalogDirect: record('direct', null) },
    './catalog/native-transport-provisioning': { buildNativeTransportProvisioner: record('transport') },
    './catalog/worker': { createCatalogWorker: record('worker', worker) },
  };
  const load = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (request) {
    if (this.filename === assemblyPath && Object.hasOwn(stubs, request)) return stubs[request];
    return load.call(this, request);
  });
  t.mock.method(console, 'log', record('log'));
  delete require.cache[assemblyPath];
  t.after(() => { delete require.cache[assemblyPath]; });
  const assembly = require(assemblyPath);
  const runServer = (env = {}, { pool: serverPool = pool } = {}) => assembly.assembleServerCatalog({
    ctx: { pool: serverPool, config: readCatalogConfig(env) }, env, cutover, onGatewayConfigured: record('publishGateway'),
  });
  return {
    assembly, calls, pool, authority, queries, commands, operations, purge, worker, cutover, limits,
    prepareControlPlaneCutover, runServer,
    order: () => calls.map(([name]) => name),
    input: (label) => calls.find(([name]) => name === label)?.[1],
  };
}

test('Ensamblado HTTP: conserva orden, catálogo sin gateway ni journal y estado (G-d/G-e)', async (t) => {
  const f = fixture(t);
  const services = await f.runServer();
  assert.deepEqual(f.order(), [
    'authority', 'queries', 'commands', 'operations', 'gateway', 'publishGateway',
    'playback', 'media', 'purge', 'prefixPacks', 'publisherPresets', 'publishPermits', 'direct', 'transport', 'log',
  ]);
  assert.equal(services.authority, f.authority);
  assert.equal(services.queries, f.queries);
  assert.equal(services.commands, f.commands);
  assert.equal(services.operations, f.operations);
  assert.equal(services.purge, f.purge);
  assert.deepEqual(f.input('purge'), { pool: f.pool, authority: f.authority, gateway: null, journal: null });
  assert.equal(f.input('publishGateway'), null);
  assert.equal(f.input('direct'), null);
  assert.equal(f.input('log'), '[catalog] native=enabled cursor-keys=fake gateway=none journal=none');
  assert.deepEqual(await f.input('publishPermits').resolveAccess('user-2'), f.limits, 'los permisos de publicación usan la misma cuota de Access');
});

test('G-a: rechaza riesgo aceptado sin autoridad habilitada o sin activación SQL REUSED_UNROTATED', async (t) => {
  const f = fixture(t, { activationRows: [{ direct_token_exposure: 'ROTATED' }] });
  const env = { BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED: ' true ' };
  await assert.rejects(f.runServer(env, { pool: null }), {
    message: 'STOP-GATE: reused bot risk acceptance requires an enabled native PostgreSQL authority',
  });
  assert.deepEqual(f.order(), ['queries', 'commands', 'operations']);
  f.calls.length = 0;
  await assert.rejects(f.runServer(env), {
    message: 'STOP-GATE: reused bot risk acceptance requires REUSED_UNROTATED SQL activation',
  });
  assert.deepEqual(f.order(), ['authority', 'queries', 'commands', 'operations', 'query']);
  assert.equal(f.input('query'), 'SELECT transport_bot_ids, direct_token_exposure FROM catalog_native_activation');
});

test('G-b: Direct en producción sin G2 aborta después de purge', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.runServer({ NODE_ENV: 'prod', BEATGALER_CATALOG_DIRECT_ENABLED: 'true' }), {
    message: 'STOP-GATE: BEATGALER_CATALOG_DIRECT_ENABLED=true in production requires proven G2 or owner-accepted unrotated-bot risk; refusing to start.',
  });
  assert.deepEqual(f.order().slice(-4), ['publishGateway', 'playback', 'media', 'purge']);
});

test('G-c: pasa el entorno al gateway y su rechazo precede a G-b', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.runServer({
    BEATGALER_DEPLOYMENT_ENV: 'production',
    BEATGALER_CATALOG_DIRECT_ENABLED: 'true',
    BEATGALER_CATALOG_GATEWAY_ENABLED: 'true',
  }), {
    message: 'STOP-GATE: BEATGALER_CATALOG_GATEWAY_ENABLED=true in production requires proven G2 or explicitly accepted reused-bot risk; refusing to start.',
  });
  assert.deepEqual(f.order(), ['authority', 'queries', 'commands', 'operations', 'gateway']);
});

test('Ensamblado del worker: sin cutover ni lectura de cuentas; conserva disponibilidad, Access y dependencias del runner', async (t) => {
  const f = fixture(t);
  const env = { BEATGALER_CATALOG_JOURNAL_DIR: ' fake-journal ' };
  const ctx = { pool: f.pool, config: readCatalogConfig(env) };
  const catalog = await f.assembly.assembleWorkerCatalog({ ctx, env });
  assert.equal(f.assembly.prepareControlPlaneCutover, undefined, 'E6: the retired account cutover is not exported');
  assert.deepEqual(f.order(), ['authority', 'availability', 'access', 'queries', 'commands', 'operations', 'gateway', 'journal', 'purge', 'worker']);
  assert.equal(f.input('authority').controlPlaneAuthority, 'postgres');
  assert.deepEqual(f.input('journal'), { dir: 'fake-journal' });
  const runner = f.input('worker');
  assert.deepEqual({ ...runner, log: undefined }, {
    pool: f.pool, operations: f.operations, queries: f.queries, commands: f.commands,
    transport: null, purge: f.purge, options: { pollMs: 1000 }, log: undefined,
  });
  assert.deepEqual(catalog, { worker: f.worker, gatewayRuntime: null, mediaGateway: null });
  // P5: la cuota del catálogo es la de Access (el tope de uso razonable D11 se prueba en access-runtime-consumers.test.cjs).
  assert.deepEqual(await f.input('operations').resolveAccess('user-1'), f.limits);
  assert.equal(f.input('catalogAccess'), 'user-1');
});

test('X120: el worker acepta las banderas G2 sin consultar la exposición de la fila SQL', async (t) => {
  const f = fixture(t, { activationRows: [{ direct_token_exposure: 'ROTATED' }] });
  const env = {
    BEATGALER_CATALOG_NATIVE_ENABLED: 'true',
    BEATGALER_CATALOG_GATEWAY_ENABLED: 'true',
    BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED: 'true',
    NODE_ENV: 'production',
  };
  const config = readCatalogConfig(env);
  const catalog = await f.assembly.assembleWorkerCatalog({ ctx: { pool: f.pool, config }, env: {} });
  assert.ok(catalog.mediaGateway);
  assert.equal(f.order().includes('query'), false);
  for (const consumer of ['authority', 'queries', 'gateway']) {
    assert.equal(f.input(consumer).catalogConfig, config);
  }
  await assert.rejects(f.runServer(env), /requires REUSED_UNROTATED SQL activation/);
});
