'use strict';
// Primitivos de bots gestionados que direct-transport-control.js expone para herramientas de operador
// (scripts/bot-pool-probe.cjs): mismo managerBotApiCall (JSON sin cambios; FormData solo para subir un archivo pequeño),
// retry_after de Telegram en el error, token gestionado y renovación por el bot gestor para un bot fuera del pool.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-managed-bots-operator-'));
const poolFile = path.join(tmp, 'transport-bots.json');
fs.writeFileSync(poolFile, JSON.stringify({ bots: [{ id: 'Bot01', managed: true, telegram_user_id: '1001', manager_token_env: 'MANAGER_OPERATOR_TEST_TOKEN' }] }));
process.env.TRANSPORT_BOTS_FILE = poolFile;
process.env.TRANSPORT_POOL_STATE = path.join(tmp, 'transport-pool-state.json');
process.env.DIRECT_DIAGNOSTICS_DIR = path.join(tmp, 'diagnostics');
process.env.MANAGER_OPERATOR_TEST_TOKEN = 'manager-secret-for-test';
const { createDirectFixture } = require('./helpers/direct-control-fixture.cjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function harness(reply) {
  const requests = [];
  const { managedBots } = createDirectFixture({
    managedTokenRetryPolicy: { attempts: 1, baseMs: 0, maxMs: 0 },
    async managerBotFetch(url, options) { requests.push({ url, options }); return reply(url, options); },
  });
  return { managedBots, requests };
}
const ok = (result) => ({ ok: true, status: 200, async json() { return { ok: true, result }; } });

test('managedBots: expone los primitivos sin tocar el archivo de estado del pool', () => {
  const { managedBots } = harness(() => ok(true));
  assert.deepEqual(Object.keys(managedBots).sort(), ['inviteAndPromote', 'loadPool', 'managerBotApiCall', 'resolveManagedToken', 'rotateManagedToken']);
  assert.deepEqual(managedBots.loadPool().map((b) => b.id), ['Bot01']);
  assert.equal(fs.existsSync(process.env.TRANSPORT_POOL_STATE), false);
});

test('managerBotApiCall: JSON igual que antes; FormData va tal cual y sin cabecera JSON; el error lleva retry_after y no el token', async () => {
  const { managedBots, requests } = harness((url) => (url.endsWith('/sendDocument')
    ? { ok: false, status: 429, async json() { return { ok: false, error_code: 429, description: 'Too Many Requests: retry after 9', parameters: { retry_after: 9 } }; } }
    : ok({ id: 1 })));
  assert.deepEqual(await managedBots.managerBotApiCall('123:bot-token', 'getMe', {}), { id: 1 });
  assert.deepEqual(requests[0].options.headers, { 'Content-Type': 'application/json' });
  assert.equal(requests[0].options.body, '{}');
  const form = new FormData();
  form.set('chat_id', '-1001');
  form.set('document', new Blob([Buffer.alloc(16)]), 'probe.bin');
  await assert.rejects(managedBots.managerBotApiCall('123:bot-token', 'sendDocument', form), (error) => {
    assert.equal(error.api_error_code, 429); assert.equal(error.retry_after, 9);
    assert.ok(!String(error.message).includes('bot-token'));
    return true;
  });
  assert.equal(requests[1].options.body, form);
  assert.equal(requests[1].options.headers, undefined);
});

test('resolveManagedToken/rotateManagedToken: bot fuera del pool por el bot gestor (get y replace) con su telegram_user_id', async () => {
  const { managedBots, requests } = harness((url) => ok(url.endsWith('/replaceManagedBotToken') ? '2002:new' : '2002:current'));
  const bot = { id: 'Bot55', managed: true, telegram_user_id: '2002', manager_token_env: 'MANAGER_OPERATOR_TEST_TOKEN' };
  assert.equal(await managedBots.resolveManagedToken(bot), '2002:current');
  assert.equal(await managedBots.rotateManagedToken(bot), '2002:new');
  assert.deepEqual(requests.map((r) => [r.url.split('/').pop(), JSON.parse(r.options.body)]), [['getManagedBotToken', { user_id: 2002 }], ['replaceManagedBotToken', { user_id: 2002 }]]);
  assert.ok(requests.every((r) => r.url.includes('/botmanager-secret-for-test/')));
});
