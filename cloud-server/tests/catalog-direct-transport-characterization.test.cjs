'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { attempts } = require('./helpers/catalog-net-guard.cjs');
require('./helpers/no-dotenv.cjs');

const directPath = require.resolve('../direct-transport-control');
const { getCatalogTelegramTransport } = require('../catalog-telegram-transport');
const chatId = '-1001234567890';
const botId = '202';
const botToken = 'fake-assigned-bot-token';
const apiHash = 'fake-telegram-api-hash';
const permanentKey = Buffer.alloc(256, 0x9b);
const secretFields = {
  bot_token: botToken,
  telegram_api_hash: apiHash,
  permanent_auth_key: permanentKey.toString('base64'),
};
const pool = [
  { id: 'first', token: 'fake-other-bot-token' },
  { id: botId, label: 'Assigned', token: botToken, telegram_user_id: 2020, internal: secretFields },
];

function assertPublic(value) {
  // JSON completo, incluidos objetos y elementos de arrays.
  const json = JSON.stringify(value);
  assert.doesNotMatch(json, /"(?:bot_token|(?:telegram_)?api_hash|permanent_auth_key|perm_auth_key|auth_key|credential_envelope)"\s*:/i);
  for (const secret of [...pool.map(bot => bot.token), apiHash, permanentKey.toString('base64'), permanentKey.toString('hex')]) {
    assert.equal(json.includes(secret), false, 'El JSON público contiene una credencial ficticia.');
  }
}

function seed(dir) {
  const poolFile = path.join(dir, 'pool.json');
  const stateFile = path.join(dir, 'state.json');
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const setPool = (bots) => write(poolFile, { bots });
  const setState = (state) => write(stateFile, state);
  setPool(pool);
  setState({
    bots: { [botId]: { credential_version: 7, rotation_pending: true, quarantined: true } },
    // Restos de releases anteriores: el Cloud ya no los lee ni los escribe.
    leases: { current: { bot_id: botId, status: 'ACTIVE' }, cleaned: { bot_id: botId, status: 'CLEANED' } },
    operations: { current: { bot_id: botId } },
    active_leases: { [botId]: { chat_id: chatId, lease_id: 'legacy' } },
  });
  return {
    setPool, setState, poolFile, stateFile,
    env: {
      BEATGALER_DIRECT_TRANSPORT: 'off', TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: apiHash,
      TRANSPORT_BOTS_FILE: poolFile, TRANSPORT_POOL_STATE: stateFile, DIRECT_DIAGNOSTICS_DIR: path.join(dir, 'diag'),
    },
  };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-direct-characterization-'));
  const oldEnv = process.env;
  t.after(() => {
    process.env = oldEnv;
    delete require.cache[directPath];
    fs.rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(attempts, []);
  });
  const files = seed(dir);
  process.env = { NODE_ENV: 'test', ...files.env };
  const calls = [];
  const replies = {
    getManagedBotToken: 'fake-managed-token',
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api.telegram.org');
    const [, token, method] = target.pathname.split('/');
    assert.equal(options.method, 'POST');
    assert.ok(Object.hasOwn(replies, method), 'Método inesperado del Bot API');
    calls.push([method, token, JSON.parse(options.body)]);
    return { ok: true, json: async () => ({ ok: true, result: replies[method] }) };
  });
  const control = require(directPath);
  return { ...files, control, transport: getCatalogTelegramTransport(), calls, replies };
}

test('catalogBotCredential elige el bot solicitado, conserva la versión y rechaza un ID desconocido', async (t) => {
  const f = fixture(t);
  const stateBefore = fs.readFileSync(f.stateFile, 'utf8');
  assert.deepEqual(await f.transport.catalogBotCredential(202), { token: botToken, telegramUserId: '2020', credentialVersion: 7 });
  assert.deepEqual(await f.transport.catalogBotCredential('first'), { token: pool[0].token, telegramUserId: null, credentialVersion: 1 });
  await assert.rejects(f.transport.catalogBotCredential('missing'), {
    message: 'Unknown transport bot missing.', code: 'BOT_UNKNOWN', transient: false,
  });
  assert.deepEqual(f.calls, []);
  assert.equal(fs.readFileSync(f.stateFile, 'utf8'), stateBefore);
});

test('catalogBotCredential comparte peticiones al gestor por versión y vuelve a pedir el token si cambia', async (t) => {
  const f = fixture(t);
  process.env.TEST_MANAGER_TOKEN = 'fake-manager-token';
  f.setPool([pool[0], { ...pool[1], token: undefined, managed: true, manager_token_env: 'TEST_MANAGER_TOKEN' }]);
  const read = () => f.transport.catalogBotCredential(botId);
  const expected = { token: 'fake-managed-token', telegramUserId: '2020', credentialVersion: 7 };
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
  assert.deepEqual(await read(), expected);
  f.setState({ bots: { [botId]: { credential_version: 8 } } });
  f.replies.getManagedBotToken = 'fake-managed-token-v8';
  assert.deepEqual(await read(), { ...expected, token: 'fake-managed-token-v8', credentialVersion: 8 });
  assert.deepEqual(f.calls, Array.from({ length: 2 }, () => ['getManagedBotToken', 'botfake-manager-token', { user_id: 2020 }]));
});

// Ola 2: la sesión interna es la del bot del arriendo; no lleva chat (el navegador recibe la lista de cajones) ni un id inventado.
test('catalogDirectSession conserva la sesión interna del bot del arriendo, sin chat ni id propio', async (t) => {
  const { transport } = fixture(t);
  const sessionId = 'ds-00000000-0000-4000-8000-000000000001';
  const start = (overrides) => transport.catalogDirectSession({ botId: 202, sessionId, ...overrides });
  const session = await start();
  assert.deepEqual(session, {
    ok: true, mode: 'catalog-v1-direct', session_id: sessionId,
    transport_id: botId, transport_user_id: '2020', transport_username: null,
    bot_token: botToken, telegram_api_id: 12345, telegram_api_hash: apiHash,
    generation: 1, credential_version: 7, heartbeat_interval_ms: 60000, heartbeat_timeout_ms: 300000,
    token_rotation_enabled: false, lease_state: 'ACTIVE',
  });
  assert.deepEqual(await start(), session);
  assert.equal((await start({ botId: 'first' })).transport_id, 'first');
  assert.equal((await start({ sessionId: null })).session_id, null, 'el precalentamiento no tiene arriendo');
  await assert.rejects(start({ botId: 'missing' }), { code: 'BOT_UNKNOWN' });
  process.env.TELEGRAM_API_ID = 'invalid';
  await assert.rejects(start(), { message: 'TELEGRAM_API_ID must be a positive integer.' });
});

test('poolStatus distingue flag, credenciales y pool ausente; los leases heredados del archivo de estado quedan inertes', (t) => {
  const f = fixture(t);
  const stateBefore = fs.readFileSync(f.stateFile, 'utf8');
  assert.equal(f.control.poolStatus().configured, false);
  process.env.BEATGALER_DIRECT_TRANSPORT = 'true';
  const status = f.control.poolStatus();
  assertPublic(status);
  assert.deepEqual(status, {
    configured: true,
    bots: [
      { id: 'first', label: 'first', managed: false, credential_version: 1 },
      { id: botId, label: 'Assigned', managed: false, credential_version: 7 },
    ],
  });
  assert.equal(fs.readFileSync(f.stateFile, 'utf8'), stateBefore, 'leer el estado no lo reescribe');
  assert.deepEqual(fs.readdirSync(path.dirname(f.stateFile)).filter(name => /\.lock$|\.tmp-/.test(name)), []);
  delete process.env.TELEGRAM_API_HASH;
  assert.equal(f.control.poolStatus().configured, false);
  fs.unlinkSync(f.poolFile);
  process.env.TELEGRAM_API_HASH = apiHash;
  assert.deepEqual(f.control.poolStatus(), { configured: false, bots: [] });
});

test('stripDirectCredentials elimina las credenciales planas de su entrada vigente', () => {
  const { stripDirectCredentials } = require('../catalog/authority');
  const session = { bot_token: botToken, api_hash: apiHash, telegram_api_hash: apiHash, api_id: 42, telegram_api_id: 12345, nested: [{ transport_id: botId }] };
  const stripped = stripDirectCredentials(session);
  assertPublic(stripped);
  assert.deepEqual(stripped, { nested: [{ transport_id: botId }] });
  assert.equal(session.bot_token, botToken);
});

function fakePermanentAuthorization(t) {
  const boundaryRequire = createRequire(require.resolve('../productive-temp-auth-boundary'));
  const webRequire = createRequire(boundaryRequire.resolve('@mtcute/web'));
  const coreDir = path.dirname(webRequire.resolve('@mtcute/core'));
  const imports = [];
  class FakeConnection {
    _session = { _authKey: { setup: (key) => assert.equal(key, permanentKey) }, updateTimeOffset() {} };
    onUsable = { add: (callback) => { this.notifyUsable = callback; } };
    constructor({ salts }) { this._salts = salts; }
    connect() { this.notifyUsable(); }
    onConnectionUsable() {}
    async sendRpc(request) {
      imports.push(request);
      return { _: 'auth.authorization', user: { id: 2020, bot: true } };
    }
  }
  const load = Module.prototype.require;
  t.mock.method(Module.prototype, 'require', function (request) {
    if (request === path.join(coreDir, 'network/session-connection.cjs')) return { SessionConnection: FakeConnection };
    if (request === path.join(coreDir, 'network/authorization.cjs')) return { doAuthorization: async () => [permanentKey, null, 0] };
    return load.call(this, request);
  });
  return imports;
}

async function observeRoute(router, method, url, request = {}) {
  const stack = Array.isArray(router.stack) ? router.stack : (router._router || router.router).stack;
  const route = stack.find(layer => layer.route?.path === url && layer.route.methods[method])?.route;
  assert.ok(route, method + ' ' + url + ' debe estar registrada');
  const req = { method: method.toUpperCase(), url, headers: {}, ...request };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body: JSON.parse(JSON.stringify(body)) }); },
    };
    route.dispatch(req, res, error => reject(error || new Error('La ruta no respondió')));
  });
}

// Ola 2 (S2): la sesión ya no sale del chat CURRENT ni del bot del vault, sino de un arriendo (drawers.js); la ruta con arriendos, sus
// ventanas y sus 409 se prueban en catalog-direct.test.cjs y catalog-direct.integration.cjs. Aquí queda la frontera de autorización real.
test('transformSession emite bootstrap y vínculo sin secretos', async (t) => {
  const { transport } = fixture(t);
  const imports = fakePermanentAuthorization(t);
  const { transformSession } = require('../productive-temp-auth-boundary');
  const internal = await transport.catalogDirectSession({ botId, sessionId: 'ds-00000000-0000-4000-8000-000000000001' });
  const rejected = await transformSession({ ...internal, ok: false, credential_envelope: secretFields }, null);
  assertPublic(rejected);
  assert.equal(rejected.ok, false);

  const bootstrap = await transformSession(internal, null);
  assertPublic(bootstrap);
  assert.deepEqual(bootstrap.temp_auth, { version: 1, api_id: 12345, dc_id: 2, expected_bot_id: '2020', expires_at: null, binding: null });
  assert.equal(bootstrap.temp_auth_required, true);
  assert.equal(bootstrap.mode, 'galer-direct-temp-mtproto');
  assert.equal(bootstrap.session_id, internal.session_id);
  assert.equal(bootstrap.transport_id, botId);

  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const long = (low) => ({ low, high: 0, unsigned: false });
  const binding = await transformSession(internal, { expiresAt, msgId: long(4), nonce: long(1), tempAuthKeyId: long(2), tempSessionId: long(3) });
  assertPublic(binding);
  assert.equal(binding.session_id, bootstrap.session_id);
  assert.equal(binding.temp_auth_required, false);
  assert.equal(binding.temp_auth.expires_at, expiresAt);
  assert.ok(Buffer.from(binding.temp_auth.binding.encrypted_message, 'base64').length > 24);
  const keyId = crypto.createHash('sha1').update(permanentKey).digest().subarray(-8);
  assert.deepEqual(binding.temp_auth.binding.perm_auth_key_id, { low: keyId.readInt32LE(), high: keyId.readInt32LE(4), unsigned: false });
  assert.deepEqual(imports, [{ _: 'auth.importBotAuthorization', flags: 0, apiId: 12345, apiHash, botAuthToken: botToken }]);
});

// Ola 2: la ruta real con el servicio real y la frontera real; solo los arriendos (drawers.js) y SQL son dobles. Sustituye a la
// caracterización de la sesión por chat CURRENT que retiró S2.
test('POST /catalog/v1/direct/session: arriendo de la sesión web, bootstrap y vínculo reales, sin secretos ni chat suelto; stop lo libera', async (t) => {
  const { transport } = fixture(t);
  fakePermanentAuthorization(t);
  const { transformSession } = require('../productive-temp-auth-boundary');
  const { createCatalogDirect } = require('../catalog/direct');
  const { createCatalogRouter } = require('../catalog/routes');
  const HASH = 'a'.repeat(64);
  const SID = 'ds-00000000-0000-4000-8000-000000000001';
  const lease = (status) => ({ sessionId: SID, userId: 'u1', botId, familyId: 'A', status });
  const leases = [];
  const drawers = {
    async reserveLease(a) { leases.push(['reserve', a]); return lease('RESERVED'); },
    async renewLease(a) { leases.push(['renew', a]); return { lease: lease('RESERVED') }; },
    async bindLease(a) { leases.push(['bind', { ...a, expiresAt: a.expiresAt.toISOString() }]); return lease('ACTIVE'); },
    async releaseLease(a) { leases.push(['release', a]); return { released: true }; },
    async liveDrawers() { return [{ chatId, writable: true }]; },
    leaseForTicket() { throw new Error('no ticket here'); },
  };
  const ctx = { user_id: 'u1', migration_state: 'IDLE', authority_era: 'era-1', authority_epoch: '4' };
  const authority = { async resolveContext() { return ctx; }, async requireLibraryForMutation() { return ctx; } };
  const pool = { async query() { return { rows: [] }; }, async connect() { throw new Error('no transaction in a session'); } };
  const operations = { markDispatched() {}, putReceipt() {}, bindSenderInTx() {} };
  const direct = createCatalogDirect({ pool, authority, operations, drawers, sessionSource: (a) => transport.catalogDirectSession(a), bindBuilder: transformSession });
  const router = createCatalogRouter({ authority, queries: {}, operations, direct, authenticate: () => ({ id: 'u1' }), getActor: () => ({ userId: 'u1', sessionHash: HASH }) });
  const post = (url, body) => observeRoute(router, 'post', url, { body, get: () => undefined });

  const reserved = await post('/catalog/v1/direct/session', {});
  assertPublic(reserved.body);
  assert.equal(reserved.status, 200);
  assert.deepEqual([reserved.body.session_id, reserved.body.transport_id, reserved.body.lease_state, reserved.body.temp_auth_required], [SID, botId, 'RESERVED', true]);
  assert.deepEqual(reserved.body.drawers, [{ chatId, writable: true }]);
  assert.equal('chat_id' in reserved.body || 'resolver_chat_id' in reserved.body, false, 'sin chat suelto: el navegador recibe la lista de cajones');
  assert.deepEqual(leases.at(-1), ['reserve', { userId: 'u1', webSessionHash: HASH, preferBotId: null, warmBotIds: [] }]);

  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const long = (low) => ({ low, high: 0, unsigned: false });
  const bound = await post('/catalog/v1/direct/session', { sessionId: SID, tempAuthMetadata: { expiresAt, msgId: long(4), nonce: long(1), tempAuthKeyId: long(2), tempSessionId: long(3) } });
  assertPublic(bound.body);
  assert.deepEqual([bound.status, bound.body.session_id, bound.body.lease_state, bound.body.temp_auth.expires_at], [200, SID, 'ACTIVE', expiresAt]);
  assert.ok(bound.body.temp_auth.binding, 'el vínculo de la clave temporal sale de la frontera real');
  assert.deepEqual(leases.at(-1), ['bind', { userId: 'u1', webSessionHash: HASH, sessionId: SID, expiresAt: new Date(expiresAt * 1000).toISOString(), rebind: false }]);

  const stopped = await post('/catalog/v1/direct/session/stop', { sessionId: SID });
  assert.deepEqual(stopped, { status: 200, body: { released: true } });
  assert.deepEqual(leases.at(-1), ['release', { userId: 'u1', webSessionHash: HASH, sessionId: SID }]);
});

test('GET /transport/status publica la identidad del pool y omite incluso las credenciales anidadas de su fixture', async () => {
  const { withCloud } = require('./helpers/composition-cloud.cjs');
  let files;
  await withCloud(async (app) => {
    process.env.BEATGALER_DIRECT_TRANSPORT = 'true';
    const status = (remoteAddress) => observeRoute(app, 'get', '/transport/status', { socket: { remoteAddress } });
    assert.deepEqual(await status('192.0.2.1'), { status: 404, body: { error: 'Not available.' } });
    const response = await status('127.0.0.1');
    assert.equal(response.status, 200);
    assertPublic(response.body);
    assert.deepEqual(Object.keys(response.body).sort(), ['bots', 'direct', 'ok']);
    assert.deepEqual([response.body.ok, response.body.direct], [true, true]);
    assert.deepEqual(response.body.bots.map(bot => [bot.id, bot.credential_version]), [['first', 1], [botId, 7]]);
    files.setPool([]);
    const invalid = await status('127.0.0.1');
    assert.deepEqual(invalid, { status: 503, body: { ok: false, direct: false, error: 'Cloud transport status is unavailable.' } });
    assertPublic(invalid.body);
  }, {
    inMemory: true,
    prepare(dir) {
      files = seed(dir);
      Object.assign(process.env, files.env);
    },
  });
});
