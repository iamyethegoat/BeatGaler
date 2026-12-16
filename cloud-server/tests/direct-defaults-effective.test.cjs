'use strict';
// Valores efectivos de heartbeat que direct-transport-control entrega en la sesión Direct del catálogo:
// un proceso hijo con el entorno exacto observa la sesión interna (antes de la frontera de autorización temporal).

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-direct-defaults-'));
const poolFile = path.join(tmp, 'transport-bots.json');
fs.writeFileSync(poolFile, JSON.stringify({ bots: [{ id: 'BotTest', token: 'fake-bot-token', telegram_user_id: '12345' }] }));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const fixturePath = require.resolve('./helpers/direct-control-fixture.cjs');
const CHILD = `
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'telegram') return { TelegramClient: class {}, Api: {} };
  if (request === 'telegram/sessions') return { StringSession: class {} };
  return originalLoad.call(this, request, parent, isMain);
};
const { createDirectFixture } = require(${JSON.stringify(fixturePath)});
async function main() {
  const { catalogTransport } = createDirectFixture({ async managerBotFetch() { throw new Error('Unexpected Bot API call'); } });
  const session = await catalogTransport.catalogDirectSession({ botId: 'BotTest', chatId: '-1001' });
  process.stdout.write('@@' + JSON.stringify({
    heartbeatInterval: session.heartbeat_interval_ms,
    heartbeatTimeout: session.heartbeat_timeout_ms,
    rotation: session.token_rotation_enabled,
  }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
`;

function effective(vars = {}) {
  const env = {};
  for (const k of ['Path', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'NODE_OPTIONS', 'CATALOG_NET_POLICY']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  Object.assign(env, {
    TRANSPORT_BOTS_FILE: poolFile,
    TRANSPORT_POOL_STATE: path.join(tmp, 'state.json'),
    DIRECT_DIAGNOSTICS_DIR: path.join(tmp, 'diag'),
    TELEGRAM_API_ID: '12345',
    TELEGRAM_API_HASH: 'fake-api-hash',
  }, vars);
  const r = spawnSync(process.execPath, [...process.execArgv, '-e', CHILD], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.split('@@')[1]);
}

test('sin variables: heartbeat 60 s, timeout 5 min y sin rotación de token', () => {
  assert.deepEqual(effective(), { heartbeatInterval: 60_000, heartbeatTimeout: 300_000, rotation: false });
});

test('con variables fijadas se respetan; la rotación de token ya no tiene interruptor', () => {
  const v = effective({
    DIRECT_TOKEN_ROTATION_ENABLED: ' YES ',
    DIRECT_HEARTBEAT_INTERVAL_MS: '45000',
    DIRECT_HEARTBEAT_TIMEOUT_MS: '120000',
  });
  assert.deepEqual(v, { heartbeatInterval: 45_000, heartbeatTimeout: 120_000, rotation: false });
});

test('los mínimos acotan heartbeat e intervalo', () => {
  const v = effective({ DIRECT_HEARTBEAT_INTERVAL_MS: '1000', DIRECT_HEARTBEAT_TIMEOUT_MS: '1000' });
  assert.equal(v.heartbeatInterval, 30_000);
  assert.equal(v.heartbeatTimeout, 60_000);
});
