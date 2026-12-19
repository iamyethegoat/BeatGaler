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
  const keyring = { fake: 'keyring' };
  const fileKeys = { fake: 'fileKeys' };
  const drawerSql = { writeDrawerFor() {}, recordStored() {} };
  const drawers = { leaseForTicket() {} };
  const prewarmed = [];
  const visitorDirect = { prewarm: async () => { prewarmed.push('VISITOR'); } };
  const social = { inbox: { fake: 'inbox' } };
  const copies = { fake: 'copies' };
  const stopMonitor = () => {};
  const stopSweep = () => {};
  // Sesión MASTER de prueba: close() la cierra y rechaza lo que la pasada tenga pendiente (como cerrar el cliente de gramjs).
  const master = { opened: [], closes: 0, pending: null };
  const openMasterSession = async (args) => {
    master.opened.push(args);
    let fail; const closedSignal = new Promise((_, reject) => { fail = reject; });
    closedSignal.catch(() => {});
    return { port: { closedSignal }, close: async () => { master.closes++; fail(new Error('MASTER closed')); } };
  };
  const createDrawerOperator = ({ master: port }) => ({ monitorOnce: () => (master.pending ? port.closedSignal : Promise.resolve({ drawers: 0 })) });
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
    './catalog/file-keys': { createFileKeys: record('fileKeys', fileKeys) },
    './catalog/drawers': { ...drawerSql, createDrawers: record('drawers', drawers) },
    './catalog/shared-media': { buildDoors: record('doors', null) },
    './catalog/visitor-direct': { createVisitorDirect: record('visitorDirect', visitorDirect) },
    './social/routes': { buildSocial: record('social', social) },
    './catalog/saved-copies': { createSavedCopies: record('copies', copies) },
    './social/inbox-sweep': { startInboxSweep: record('sweep', stopSweep) },
    './drawer-operator': { startMembershipMonitor: record('monitor', stopMonitor), openMasterSession, createDrawerOperator },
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
  const ownerNameOf = async () => 'purp';
  const runServer = (env = {}, { pool: serverPool = pool } = {}) => assembly.assembleServerCatalog({
    ctx: { pool: serverPool, config: readCatalogConfig(env) }, env, cutover, onGatewayConfigured: record('publishGateway'), keyring, ownerNameOf,
  });
  return {
    assembly, calls, master, pool, visitorDirect, prewarmed, authority, queries, commands, operations, purge, worker, cutover, limits, keyring, fileKeys, drawerSql, drawers, stopMonitor, social, copies, stopSweep,
    prepareControlPlaneCutover, runServer, ownerNameOf,
    order: () => calls.map(([name]) => name),
    input: (label) => calls.find(([name]) => name === label)?.[1],
  };
}

test('Ensamblado HTTP: conserva orden, catálogo sin gateway ni journal y estado (G-d/G-e)', async (t) => {
  const f = fixture(t);
  const services = await f.runServer();
  assert.deepEqual(f.order(), [
    'authority', 'fileKeys', 'queries', 'commands', 'operations', 'gateway', 'publishGateway',
    'playback', 'media', 'purge', 'prefixPacks', 'publisherPresets', 'publishPermits', 'direct', 'doors', 'log',
  ]);
  assert.deepEqual(f.input('fileKeys'), { keyring: f.keyring }, 'las claves de archivo usan el anillo que resuelve server.js');
  assert.deepEqual(f.input('operations').drawers, f.drawerSql);
  assert.equal(f.input('operations').fileKeys, f.fileKeys);
  assert.equal(f.input('media').fileKeys, f.fileKeys);
  const { resolveAccess, log: doorsLog, catalogConfig: doorsConfig, ...doorsInput } = f.input('doors');
  assert.equal(doorsConfig.coworkEnabled, false, 'the doors read the Cowork flags from the same catalog config');
  assert.deepEqual(doorsInput, { enabled: false, pool: f.pool, authority: f.authority, fileKeys: f.fileKeys, keyring: f.keyring, visitorDirect: null,
    ownerNameOf: f.ownerNameOf }, 'the public name of the owner (identity-authority.publicName) reaches the doors as server.js hands it');
  assert.deepEqual([typeof resolveAccess, typeof doorsLog], ['function', 'function']);
  assert.deepEqual([services.drawers, services.doors, services.stopMembershipMonitor], [null, null, null], 'sin Direct no hay cajones ni monitor');
  assert.equal(services.authority, f.authority);
  assert.equal(services.queries, f.queries);
  assert.equal(services.commands, f.commands);
  assert.equal(services.operations, f.operations);
  assert.equal(services.purge, f.purge);
  assert.deepEqual(f.input('purge'), { pool: f.pool, authority: f.authority, gateway: null, journal: null });
  assert.equal(f.input('publishGateway'), null);
  assert.equal(f.input('direct'), null);
  assert.equal(services.social, null, 'sin BEATGALER_SOCIAL_ENABLED no hay amigos ni Inbox');
  assert.equal(f.input('log'), '[catalog] native=enabled cursor-keys=fake gateway=none journal=none drawers=off doors=off share=off social=off history=off cowork=off looks=off');
  assert.deepEqual(await f.input('publishPermits').resolveAccess('user-2'), f.limits, 'los permisos de publicación usan la misma cuota de Access');
});

test('Ola 2 con Direct: cajones para la sesión, el ticket y el MAIN; monitor de membresía; puertas según su bandera', async (t) => {
  const f = fixture(t);
  const services = await f.runServer({ BEATGALER_CATALOG_DIRECT_ENABLED: 'true', BEATGALER_CATALOG_PREFIX_PACKS_ENABLED: 'true', BEATGALER_CATALOG_DIRECT_PREWARM_BOTS: '0', BEATGALER_DOORS_ENABLED: 'true' });
  assert.deepEqual(f.order(), [
    'authority', 'fileKeys', 'queries', 'commands', 'operations', 'gateway', 'publishGateway',
    'playback', 'media', 'purge', 'drawers', 'prefixPacks', 'publisherPresets', 'publishPermits', 'direct', 'drawers', 'visitorDirect', 'doors', 'monitor', 'log',
  ]);
  // Ola 3: los visitantes tienen sus propios cajones (bots VISITOR) y su Direct B con la misma sesión de bot y el mismo vínculo que el dueño.
  const visitorDrawers = f.calls.filter(([name]) => name === 'drawers')[1][1];
  assert.equal(visitorDrawers.principal, 'VISITOR');
  const visitor = f.input('visitorDirect');
  assert.deepEqual([visitor.drawers, visitor.sessionSource, visitor.bindBuilder], [f.drawers, f.input('direct').sessionSource, f.input('direct').bindBuilder]);
  assert.equal(f.input('doors').visitorDirect, f.visitorDirect);
  assert.equal(f.input('drawers').pool, f.pool);
  const packs = f.input('prefixPacks');
  assert.deepEqual([packs.drawers.writeDrawerFor, packs.drawers.recordStored, packs.drawers.leaseForTicket], [f.drawerSql.writeDrawerFor, f.drawerSql.recordStored, f.drawers.leaseForTicket]);
  assert.equal(packs.fileKeys, f.fileKeys);
  assert.equal('directReads' in packs, false);
  const direct = f.input('direct');
  assert.equal(direct.drawers, f.drawers);
  assert.equal(direct.operations, f.operations);
  assert.equal(f.input('doors').enabled, true);
  assert.equal(typeof f.input('monitor').operator.monitorOnce, 'function');
  assert.equal(services.drawers, f.drawers);
  assert.equal(services.stopMembershipMonitor, f.stopMonitor);
  assert.equal(f.input('log'), '[catalog] native=enabled cursor-keys=fake gateway=none journal=none drawers=on doors=off share=off social=off history=off cowork=off looks=off');
});

test('Ola 3: al arrancar se precalientan los bots TRANSPORT y después los VISITOR; 0 apaga los dos y sin puertas no hay visitantes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const order = [];
  const direct = { prewarm: async ({ maxBots }) => { order.push(`TRANSPORT:${maxBots}`); } };
  f.visitorDirect.prewarm = async () => { order.push('VISITOR'); };
  const load = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (request) {
    if (request === './catalog/direct') return { buildCatalogDirect: () => direct };
    return load.call(this, request);
  });
  delete require.cache[assemblyPath];
  const assembly = require(assemblyPath);
  const run = (env) => assembly.assembleServerCatalog({ ctx: { pool: f.pool, config: readCatalogConfig(env) }, env, cutover: f.cutover, onGatewayConfigured() {}, keyring: f.keyring });
  const on = { BEATGALER_CATALOG_DIRECT_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true', BEATGALER_CATALOG_DIRECT_PREWARM_BOTS: '2' };
  await run(on);
  assert.deepEqual(order, [], 'nada antes de 3 s: el arranque no espera');
  t.mock.timers.tick(3000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(order, ['TRANSPORT:2', 'VISITOR']);
  order.length = 0;
  await run({ ...on, BEATGALER_CATALOG_DIRECT_PREWARM_BOTS: '0' });
  await run({ ...on, BEATGALER_DOORS_ENABLED: 'false' });
  t.mock.timers.tick(3000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(order, ['TRANSPORT:2'], 'con 0 no hay precalentado; sin puertas solo los TRANSPORT');
});

test('Ola 5: amigos, Inbox, copias guardadas y barrido solo con BEATGALER_SOCIAL_ENABLED y las puertas, sobre el pool del Cloud', async (t) => {
  for (const [env, on] of [[{ BEATGALER_SOCIAL_ENABLED: 'true' }, false], [{ BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true' }, true]]) {
    const f = fixture(t);
    const services = await f.runServer(env);
    assert.equal(services.social, on ? f.social : null);
    assert.deepEqual(f.input('social'), on ? { pool: f.pool, profiles: require('../catalog/social-profiles') } : undefined);
    assert.deepEqual([services.copies, services.stopInboxSweep], on ? [f.copies, f.stopSweep] : [null, null]);
    if (!on) { assert.deepEqual([f.input('copies'), f.input('sweep')], [undefined, undefined]); continue; }
    const { resolveAccess, catalogConfig: copiesConfig, ...wired } = f.input('copies');
    assert.equal(copiesConfig.socialEnabled, true, 'saving a copy reads the Cowork flags from the same catalog config');
    assert.deepEqual(wired, { pool: f.pool, authority: f.authority, fileKeys: f.fileKeys, inbox: f.social.inbox }, 'guardar una copia recibe el Inbox social por inyección');
    assert.deepEqual(await resolveAccess('user-2'), f.limits, 'el límite de copias sale de la misma cuota de Access');
    assert.equal(f.input('sweep').inbox, f.social.inbox);
    assert.match(f.input('log'), / doors=off share=off social=on history=off cowork=off looks=off$/);
  }
  const off = fixture(t, { cutoverAuthority: 'json' });
  assert.equal((await off.runServer({ BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true' })).social, null, 'sin autoridad PostgreSQL no se monta');
});

test('monitor: cada pasada abre MASTER con el pool del Cloud y lo cierra; al vencer su plazo cierra MASTER y la pasada termina', async (t) => {
  const f = fixture(t);
  await f.runServer({ BEATGALER_CATALOG_DIRECT_ENABLED: 'true', BEATGALER_CATALOG_DIRECT_PREWARM_BOTS: '0' });
  const { operator } = f.input('monitor');
  assert.deepEqual(await operator.monitorOnce({ signal: new AbortController().signal }), { drawers: 0 });
  assert.deepEqual([f.master.opened, f.master.closes], [[{ pool: f.pool, masterId: 'Master01' }], 1]);
  f.master.pending = true;
  const expiry = new AbortController();
  const pass = operator.monitorOnce({ signal: expiry.signal });
  await new Promise((resolve) => setImmediate(resolve));
  expiry.abort(new Error('deadline'));
  await assert.rejects(pass, /MASTER closed/);
  assert.ok(f.master.closes >= 2, 'the expired pass closed its MASTER session');
  const late = new AbortController(); late.abort(new Error('already expired'));
  await assert.rejects(operator.monitorOnce({ signal: late.signal }), /already expired/);
  assert.equal(f.master.opened.length, 3);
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
  assert.deepEqual(f.order(), ['authority', 'fileKeys', 'queries', 'commands', 'operations', 'query']);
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
  assert.deepEqual(f.order(), ['authority', 'fileKeys', 'queries', 'commands', 'operations', 'gateway']);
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
  // Ola 2: el worker no tiene anillo de claves; sus operaciones solo usan el SQL de los cajones.
  assert.deepEqual([f.input('operations').drawers, f.input('operations').fileKeys], [f.drawerSql, null]);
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

test('Ola 4: perfiles, carpetas, galería pública y denuncias solo existen con las puertas, sobre sus mismos servicios', async (t) => {
  const f = fixture(t);
  assert.equal((await f.runServer({ BEATGALER_DOORS_ENABLED: 'true' })).publicSide, null, 'sin puertas construidas no hay lado público');
  const doors = { sharedMedia: { issueSharedAccessMany: async () => [] }, doorStore: { loadFacts: async () => ({}) } };
  const load = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (request) {
    if (this.filename === assemblyPath && request === './catalog/shared-media') return { buildDoors: ({ enabled }) => (enabled ? doors : null) };
    return load.call(this, request);
  });
  delete require.cache[assemblyPath];
  const assembly = require(assemblyPath);
  f.queries.signer = { sign: () => 'cursor', verify: () => ({ payload: {} }) };
  f.authority.requireLibraryForMutation = async () => ({});
  const pool = { ...f.pool, connect: async () => assert.fail('assembling opens no connection') };
  const run = (env) => assembly.assembleServerCatalog({ ctx: { pool, config: readCatalogConfig(env) }, env, cutover: f.cutover, onGatewayConfigured() {}, keyring: f.keyring });
  assert.equal((await run({})).publicSide, null, 'bandera apagada: null y sus rutas responden 404');
  const { publicSide, doors: mounted } = await run({ BEATGALER_DOORS_ENABLED: 'true' });
  assert.equal(mounted, doors);
  assert.deepEqual(Object.keys(publicSide).sort(), ['folders', 'gallery', 'moderation', 'profiles', 'sessions']);
  assert.deepEqual(Object.keys(publicSide.profiles).sort(), ['checkHandle', 'getMine', 'putMine']);
  assert.deepEqual(Object.keys(publicSide.gallery).sort(), ['access', 'beat', 'beats', 'folder', 'folderBeats', 'folders', 'profile', 'tags', 'visitorDoor']);
  for (const name of ['list', 'create', 'update', 'remove', 'addItems', 'removeItems']) assert.equal(typeof publicSide.folders[name], 'function', name);
  for (const name of ['report', 'mine', 'appeal']) assert.equal(typeof publicSide.moderation[name], 'function', name);
});

test('Ola 6: historial con su bandera; Cowork solo con historial, amigos y puertas; operaciones delegadas en el Cloud y en el worker', async (t) => {
  const COWORK_ENV = { BEATGALER_HISTORY_ENABLED: 'true', BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true', BEATGALER_COWORK_ENABLED: 'true' };
  const f = fixture(t);
  Object.assign(f.keyring, { activeKeyVersion: 1, resolveKey: () => Buffer.alloc(32, 7) });
  f.queries.signer = { sign: () => 'cursor', verify: () => ({ payload: {} }) };
  f.authority.requireLibraryForMutation = async () => ({});
  f.pool.connect = async () => assert.fail('assembling opens no connection');
  const doors = { sharedMedia: { issueSharedAccessMany: async () => [] }, doorStore: { loadFacts: async () => ({}) } };
  const load = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (request) {
    if (this.filename === assemblyPath && request === './catalog/shared-media') return { buildDoors: (input) => { f.calls.push(['doors', input]); return input.enabled ? doors : null; } };
    return load.call(this, request);
  });
  delete require.cache[assemblyPath];
  const assembly = require(assemblyPath);
  const run = async (env) => {
    f.calls.length = 0;
    const services = await assembly.assembleServerCatalog({ ctx: { pool: f.pool, config: readCatalogConfig(env) }, env, cutover: f.cutover, onGatewayConfigured() {}, keyring: f.keyring });
    return { services, operations: f.input('operations'), log: f.input('log') };
  };

  // Todo apagado: ni historial ni Cowork, y las operaciones no reciben piezas de Cowork.
  let r = await run({});
  assert.deepEqual([r.services.history, r.services.cowork, r.operations.cowork], [null, null, null]);
  assert.match(r.log, / history=off cowork=off looks=off$/);

  // Solo el historial: sus cuatro órdenes del dueño; Cowork sigue apagado aunque estén las puertas y los amigos.
  r = await run({ BEATGALER_HISTORY_ENABLED: 'true', BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true' });
  assert.deepEqual(Object.keys(r.services.history).sort(), ['getHistory', 'issueHistoryAccess', 'listHistory', 'restore']);
  assert.deepEqual([r.services.cowork, r.operations.cowork], [null, null]);
  assert.match(r.log, / history=on cowork=off looks=off$/);

  // La bandera de Cowork sin amigos (o sin historial) no enciende nada: config.js ya la apaga.
  for (const env of [{ ...COWORK_ENV, BEATGALER_SOCIAL_ENABLED: 'false' }, { ...COWORK_ENV, BEATGALER_HISTORY_ENABLED: 'false' }]) {
    r = await run(env);
    assert.deepEqual([r.services.cowork, r.operations.cowork], [null, null]);
  }

  // Todo encendido: permisos, ediciones y lecturas del colaborador; las operaciones reciben los hechos de puertas y los cerrojos sociales.
  r = await run(COWORK_ENV);
  const { grants, edits, reads } = r.services.cowork;
  for (const name of ['invite', 'inviteLink', 'previewLink', 'acceptLink', 'list', 'accept', 'decline', 'leave', 'revoke', 'cancel']) assert.equal(typeof grants[name], 'function', name);
  assert.equal(typeof edits.patchBeat, 'function');
  assert.deepEqual(Object.keys(reads).sort(), ['getBeat', 'listBeats', 'listFolders']);
  assert.equal(typeof r.operations.cowork.doorStore.loadFacts, 'function');
  assert.equal(r.operations.cowork.lockUsers, require('../social/graph').lockUsers);
  assert.equal(f.input('doors').catalogConfig.coworkEnabled, true);
  assert.match(r.log, / history=on cowork=on looks=off$/);

  // Ola 8: la foto de perfil por capas solo con BEATGALER_LOOKS_ENABLED; apagada, /looks/v1 responde 404 (services.looks null).
  assert.equal(r.services.looks, null);
  r = await run({ BEATGALER_LOOKS_ENABLED: 'true' });
  assert.deepEqual(Object.keys(r.services.looks).sort(), ['claimInvite', 'createCodeInTx', 'equip', 'finish', 'giftInTx', 'looksOf', 'markSeen', 'me', 'palette', 'redeem', 'start']);
  assert.match(r.log, / looks=on$/);

  // El worker instala las operaciones delegadas: también recibe las piezas de Cowork con las banderas encendidas, y ninguna sin ellas.
  for (const [env, on] of [[COWORK_ENV, true], [{}, false]]) {
    f.calls.length = 0;
    await assembly.assembleWorkerCatalog({ ctx: { pool: f.pool, config: readCatalogConfig({ ...env, BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }) }, env });
    const cowork = f.input('operations').cowork;
    assert.equal(cowork === null, !on);
    if (on) assert.equal(cowork.lockUsers, require('../social/graph').lockUsers);
  }
});
