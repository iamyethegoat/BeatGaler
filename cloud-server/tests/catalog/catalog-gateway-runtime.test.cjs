'use strict';
// T16/T11 + Ola 2 (S4) — Gateway real sobre cajones compartidos: bot miembro del cajón, cliente perezoso, guardas de arranque, D12 (canal sin
// remitente, sin messages.Search). Sin red ni credenciales reales: `resolveBots` falso + Telegram FAKE detrás del adaptador real
// `createTelegramGateway`. Etiqueta FAKE: no es evidencia de proveedor (G2 NOT_PROVEN; S4 se valida contra Telegram real en M1).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const rt = require('../../catalog-gateway-runtime.js');
const g = require('../../catalog/transport-gateway.js');
const { createFakeTelegramServer, rpcError } = require('../helpers/catalog-fake-mtproto.cjs');
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
const sdk = { Api, bigInt };
const TOKEN = '123456789:AAFakeTokenFakeTokenFakeTokenFakeToken00';
const DEV = { BEATGALER_CATALOG_GATEWAY_ENABLED: 'true', NODE_ENV: 'development' };
const A = '-1001001'; const B = '-1001002';

// Cajón FAKE (D12): el bot que verifica no es quien publicó, así que Telegram le da la publicación de canal sin from_id, con out=false y
// post=true. Solo los miembros leen (si no, CHANNEL_PRIVATE) y un bot no puede llamar a messages.Search.
function fakeDrawers() {
  const posts = new Map(); const members = new Map(); const calls = []; let next = 500;
  const chatOf = (peer) => `-100${String(peer.channelId)}`;
  return {
    calls, members,
    post(chatId, caption, { size = 100 } = {}) {
      const id = next++; const documentId = String(9000 + id);
      posts.set(`${chatId}:${id}`, { className: 'Message', id, out: false, post: true, peerId: new Api.PeerChannel({ channelId: bigInt(chatId.slice(4)) }), message: caption, date: 1,
        media: { className: 'MessageMediaDocument', document: { className: 'Document', id: bigInt(documentId), size: bigInt(String(size)), attributes: [] } } });
      return { messageId: id, documentId };
    },
    session({ selfId }) {
      return {
        async invoke(req) {
          calls.push([selfId, req.className]);
          if (req.className === 'messages.Search') throw rpcError('BOT_METHOD_INVALID', 400);
          const chatId = chatOf(req.channel || req.peer);
          if (!(members.get(chatId) || new Set()).has(selfId)) throw rpcError('CHANNEL_PRIVATE', 400);
          if (req.className === 'channels.GetMessages') return { className: 'messages.ChannelMessages', messages: req.id.map(({ id }) => posts.get(`${chatId}:${id}`) || { className: 'MessageEmpty', id }) };
          if (req.className === 'channels.DeleteMessages') { let n = 0; for (const id of req.id) n += posts.delete(`${chatId}:${id}`) ? 1 : 0; return { className: 'messages.AffectedMessages', ptsCount: n }; }
          throw rpcError('METHOD_NOT_SUPPORTED_BY_FAKE', 400);
        },
      };
    },
  };
}
// Miembros listos por cajón, mejor primero (lo que en el montaje da memberBotsForChat); cuenta las consultas.
function members(map) {
  const fn = async (chatId) => { fn.calls.push(chatId); if (map[chatId] instanceof Error) throw map[chatId]; return map[chatId] || []; };
  fn.calls = []; fn.map = map;
  return fn;
}
function provider(server, { fail = null } = {}) {
  const opened = [];
  return {
    opened,
    async open(botId) {
      opened.push(botId);
      const f = fail && fail(botId); if (f) throw f;
      const selfId = botId.replace(/\D/g, '');
      const client = server.session({ selfId }); client.disconnected = false; client.disconnect = async () => { client.disconnected = true; };
      return { client, telegramUserId: selfId };
    },
    async close() { this.closed = true; },
  };
}
const cap = (operationId, partKey = 'MASTER:0') => g.captionFor({ operationId, partKey });
// Efecto enrutado (miembros frescos de SQL en cada llamada): borrar un id inexistente no cambia nada en el fake.
const effect = (gw, chatId, messageId = 999_999) => gw.deleteMessage({ chatId, messageId });

test('guardas de arranque: apagado por defecto; encendido exige plano PG; producción exige dictamen G2', () => {
  assert.equal(rt.gatewayFromEnv({ pool: {}, env: {} }), null);
  assert.equal(rt.gatewayFromEnv({ pool: {}, env: { BEATGALER_CATALOG_GATEWAY_ENABLED: 'false' } }), null);
  assert.throws(() => rt.gatewayFromEnv({ pool: null, env: { BEATGALER_CATALOG_GATEWAY_ENABLED: 'true' } }), /STOP-ENV/);
  assert.throws(() => rt.gatewayFromEnv({ pool: {}, env: { BEATGALER_CATALOG_GATEWAY_ENABLED: 'true', NODE_ENV: 'production' }, clientProvider: provider(createFakeTelegramServer()), sdk }), /STOP-GATE/);
  assert.throws(() => rt.assertGatewayAllowed({ BEATGALER_CATALOG_GATEWAY_ENABLED: 'true', BEATGALER_DEPLOYMENT_ENV: 'production' }), /STOP-GATE/);
  const ok = rt.gatewayFromEnv({ pool: {}, env: { BEATGALER_CATALOG_GATEWAY_ENABLED: 'true', NODE_ENV: 'production', BEATGALER_CATALOG_G2_APPROVED: 'true' }, clientProvider: provider(createFakeTelegramServer()), sdk });
  assert.ok(ok && ok.gateway);
  assert.equal(rt.gatewayFromEnv({ pool: {}, env: DEV, clientProvider: provider(createFakeTelegramServer()), sdk }).gateway.verifyMessage.constructor.name, 'AsyncFunction');
  assert.throws(() => rt.createGatewayRuntime({ clientProvider: provider(createFakeTelegramServer()), sdk }), /resolveBots/, 'sin resolveBots no hay enrutado (la ruta por vaults ya no existe)');
});

test('owner-risk exception is explicit and never equals G2 approval', () => {
  const base = {
    NODE_ENV: 'production', BEATGALER_CATALOG_GATEWAY_ENABLED: 'true',
    BEATGALER_CATALOG_G2_APPROVED: 'false',
    BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED: 'true',
  };
  assert.throws(() => rt.assertGatewayAllowed({ ...base, BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED: 'false' }), /STOP-GATE/);
  assert.equal(rt.assertGatewayAllowed(base), true);
  assert.equal(rt.G2_FLAG, 'BEATGALER_CATALOG_G2_APPROVED');
  assert.equal(rt.OWNER_EXCEPTION_FLAG, 'BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED');
});

test('cajón: lee un bot MIEMBRO (el primero con sesión abierta; si no hay, el primero); perezoso; interfaz SOLO de metadatos (E77)', async () => {
  const drawers = fakeDrawers(); drawers.members.set(A, new Set(['20', '21'])); drawers.members.set(B, new Set(['21']));
  const resolveBots = members({ [A]: ['Bot20', 'Bot21'], [B]: ['Bot21'] }); const prov = provider(drawers);
  const { gateway } = rt.gatewayFromEnv({ pool: {}, env: DEV, clientProvider: prov, sdk, resolveBots });
  assert.deepEqual(prov.opened, [], 'ninguna sesión ni credencial se toca hasta la primera operación');
  assert.deepEqual(Object.keys(gateway).filter((k) => typeof gateway[k] === 'function').sort(), ['deleteMessage', 'probeAbsence', 'searchByRandomId', 'verifyMessage'], 'sin envío ni descarga de bytes');
  assert.equal(gateway.proveUniqueMatch, undefined, 'sin prueba de unicidad la reconciliación sigue en revisión manual (E5 opción A)');
  const pb = drawers.post(B, cap('op-b'));
  assert.equal((await gateway.verifyMessage({ chatId: B, messageId: pb.messageId, senderId: 'Bot21', operationId: 'op-b', partKey: 'MASTER:0' })).size, 100);
  // A lo envió Bot20 (lo dice el arriendo); Bot21 ya tiene sesión y es miembro de A → lee Bot21, sin abrir otra.
  const pa = drawers.post(A, cap('op-a'));
  const v = await gateway.verifyMessage({ chatId: A, messageId: pa.messageId, senderId: 'Bot20', operationId: 'op-a', partKey: 'MASTER:0' });
  assert.deepEqual([v.size, v.documentId, v.provider], [100, pa.documentId, 'telegram']);
  assert.deepEqual(prov.opened, ['Bot21'], 'una sesión, reutilizada en todos los cajones de los que es miembro');
  assert.deepEqual(new Set(drawers.calls.map(([who]) => who)), new Set(['21']));
  assert.deepEqual(resolveBots.calls, [B, A], 'los miembros salen de resolveBots, uno por cajón');
  // Sin ninguna sesión abierta se abre el primer miembro.
  const fresh = rt.createGatewayRuntime({ resolveBots: members({ [A]: ['Bot20', 'Bot21'] }), clientProvider: provider(drawers), sdk });
  await fresh.gateway.verifyMessage({ chatId: A, messageId: pa.messageId, operationId: 'op-a', partKey: 'MASTER:0' });
  assert.equal(await fresh.botForChat(A), 'Bot20');
});

test('D12 en canal: la verificación no depende de out ni del remitente; exige la marca del pie y el documento del recibo', async () => {
  const drawers = fakeDrawers(); drawers.members.set(A, new Set(['21']));
  const { gateway } = rt.createGatewayRuntime({ resolveBots: members({ [A]: ['Bot21'] }), clientProvider: provider(drawers), sdk });
  const p = drawers.post(A, cap('op-1', 'FILES:0:0'), { size: 4096 });
  const ask = (over = {}) => gateway.verifyMessage({ chatId: A, messageId: p.messageId, operationId: 'op-1', partKey: 'FILES:0:0', ...over });
  for (const senderId of ['Bot20', 'Bot21', '123456789', '987']) assert.equal((await ask({ senderId })).size, 4096, `remitente esperado ${senderId}: la publicación no trae remitente`);
  assert.equal((await ask({ documentId: p.documentId })).documentId, p.documentId);
  await assert.rejects(ask({ documentId: '1' }), (e) => e.code === 'PROVIDER_DOCUMENT_MISMATCH' && e.transient === false);
  await assert.rejects(ask({ partKey: 'FILES:1:0' }), (e) => e.code === 'PROVIDER_CAPTION_MISMATCH' && e.transient === false);
  await assert.rejects(ask({ operationId: null, partKey: null }), (e) => e.code === 'PROVIDER_MARKER_REQUIRED' && e.transient === false, 'sin remitente, sin marca no hay prueba de identidad');
  await assert.rejects(ask({ messageId: 4242 }), (e) => e.code === 'PROVIDER_MESSAGE_NOT_FOUND');
  // El MAIN de prefijos (E75) también es una publicación de canal: se verifica por su marca de paquete.
  const main = drawers.post(A, g.packCaptionFor('pk-abc'), { size: 777 });
  assert.equal((await gateway.verifyMessage({ chatId: A, messageId: main.messageId, packId: 'pk-abc' })).size, 777);
  await assert.rejects(gateway.verifyMessage({ chatId: A, messageId: main.messageId, packId: 'pk-other' }), (e) => e.code === 'PROVIDER_CAPTION_MISMATCH');
});

test('sin miembro listo falla cerrado antes de abrir sesión: cajón vacío, chat que no es cajón, chat inválido y SQL caída', async () => {
  const drawers = fakeDrawers(); const prov = provider(drawers);
  const resolveBots = members({ [A]: [], '-1001009': new Error('pool down') });
  const { gateway, metrics } = rt.createGatewayRuntime({ resolveBots, clientProvider: prov, sdk });
  for (const chatId of [A, '-1001999']) {
    await assert.rejects(gateway.verifyMessage({ chatId, messageId: 5, operationId: 'op', partKey: 'MASTER:0' }), (e) => e.code === 'CHAT_BOT_UNRESOLVED' && e.transient === true && e.status === 503 && e.effectPossible === false);
    await assert.rejects(effect(gateway, chatId), (e) => e.code === 'CHAT_BOT_UNRESOLVED' && e.effectPossible === false);
  }
  await assert.rejects(gateway.probeAbsence({ chatId: '-1001009', messageId: 5 }), (e) => e.message === 'pool down' && e.effectPossible === false);
  await assert.rejects(effect(gateway, 'abc; DROP'), (e) => e.code === 'CHAT_INVALID' && e.effectPossible === false);
  assert.equal(resolveBots.calls.includes('abc; DROP'), false, 'un chat inválido no llega a SQL');
  assert.deepEqual([prov.opened, drawers.calls, metrics.unresolvedChat], [[], [], 4], 'ningún rechazo abrió sesión ni llamó a Telegram');
});

test('D12 búsqueda: SEARCH_UNSUPPORTED permanente, sin abrir sesión ni llamar a messages.Search (la reconcilia MASTER)', async () => {
  const drawers = fakeDrawers(); drawers.members.set(A, new Set(['20'])); const prov = provider(drawers);
  const resolveBots = members({ [A]: ['Bot20'] });
  const { gateway, metrics } = rt.createGatewayRuntime({ resolveBots, clientProvider: prov, sdk });
  const err = await gateway.searchByRandomId({ chatId: A, senderId: 'Bot20', randomId: '-5', declaredSize: 100, operationId: 'op-1', partKey: 'MASTER:0' }).then(() => null, (e) => e);
  // El worker trata transient=false como BLOCKED inmediato: la parte sigue en RECONCILE, nunca se reenvía.
  assert.deepEqual([err && err.code, err.transient, err.effectPossible, err.classification.action], ['SEARCH_UNSUPPORTED', false, false, 'RECONCILE']);
  assert.deepEqual([prov.opened, resolveBots.calls, drawers.calls, metrics.searchRefused], [[], [], [], 1]);
});

test('miembros: lecturas con caché corta (TTL); el borrado relee SQL; un bot retirado del cajón deja de usarse', async () => {
  const drawers = fakeDrawers(); drawers.members.set(A, new Set(['20', '21'])); let t = 1000;
  const resolveBots = members({ [A]: ['Bot20'] }); const prov = provider(drawers);
  const { gateway } = rt.createGatewayRuntime({ resolveBots, clientProvider: prov, sdk, chatTtlMs: 5000, now: () => t });
  const p = drawers.post(A, cap('op-1'));
  const read = () => gateway.verifyMessage({ chatId: A, messageId: p.messageId, operationId: 'op-1', partKey: 'MASTER:0' });
  await read(); await read();
  assert.equal(resolveBots.calls.length, 1, 'las lecturas del mismo cajón salen de la caché corta');
  await effect(gateway, A); await effect(gateway, A);
  assert.equal(resolveBots.calls.length, 3, 'cada borrado relee los miembros');
  // Bot20 sale del cajón (MISSING en SQL). Un efecto nunca usa la caché: va por Bot21 aunque la sesión de Bot20 siga abierta. Dentro del TTL
  // una lectura usa la lista en caché (límite documentado); pasado el TTL, la vigente.
  resolveBots.map[A] = ['Bot21']; drawers.calls.length = 0;
  await read(); // caché: Bot20
  await effect(gateway, A); // SQL fresco: Bot21 (y refresca la caché)
  await read();
  resolveBots.map[A] = ['Bot20'];
  await read(); // dentro del TTL: Bot21
  t += 5001;
  await read(); // pasado el TTL: Bot20
  assert.deepEqual(drawers.calls.map(([who, rpc]) => `${who}:${rpc}`), ['20:channels.GetMessages', '21:channels.DeleteMessages', '21:channels.GetMessages', '21:channels.GetMessages', '20:channels.GetMessages']);
  assert.deepEqual(prov.opened, ['Bot20', 'Bot21']);
});

test('un bot que ya no puede leer el cajón: lectura reintentable sin efecto, se vacía la caché y la siguiente usa el miembro vigente; el borrado no se suaviza', async () => {
  const drawers = fakeDrawers(); drawers.members.set(A, new Set(['21'])); // Telegram ya lo sacó; SQL aún no (el monitor tarda hasta 10 min)
  const resolveBots = members({ [A]: ['Bot20'] });
  const { gateway, metrics } = rt.createGatewayRuntime({ resolveBots, clientProvider: provider(drawers), sdk, chatTtlMs: 60_000 });
  const p = drawers.post(A, cap('op-1'));
  const read = () => gateway.verifyMessage({ chatId: A, messageId: p.messageId, operationId: 'op-1', partKey: 'MASTER:0' });
  await assert.rejects(read(), (e) => e.code === 'GATEWAY_BOT_NOT_MEMBER' && e.transient === true && e.effectPossible === false && e.reason === 'CHANNEL_PRIVATE');
  await assert.rejects(gateway.probeAbsence({ chatId: A, messageId: p.messageId }), (e) => e.code === 'GATEWAY_BOT_NOT_MEMBER');
  await assert.rejects(effect(gateway, A), (e) => e.code === 'DELETE_REJECTED_PERMANENT', 'un efecto rechazado sigue siendo permanente');
  assert.equal(metrics.notMember, 3);
  resolveBots.map[A] = ['Bot21'];
  assert.equal((await read()).size, 100, 'sin esperar el TTL: la caché del cajón se vació');
});

test('fallo al abrir sesión: transitorio, sin filtrar el secreto, no se cachea y el siguiente intento reabre', async () => {
  const server = createFakeTelegramServer(); let n = 0;
  const prov = provider(server, { fail: () => (++n === 1 ? Object.assign(new Error(`AUTH ${TOKEN}`), { code: 'ECONNRESET' }) : null) });
  const { gateway } = rt.createGatewayRuntime({ resolveBots: members({ [A]: ['Bot20'] }), clientProvider: prov, sdk });
  await assert.rejects(effect(gateway, A), (e) => { assert.equal(e.code, 'GATEWAY_BOT_UNAVAILABLE'); assert.equal(e.transient, true); assert.ok(!JSON.stringify([e.message, e.detail, e.stack]).includes(TOKEN), 'el token no aparece en el error'); return true; });
  assert.equal((await effect(gateway, A)).requested, true);
  assert.deepEqual(prov.opened, ['Bot20', 'Bot20']);
  // fallo permanente declarado por el proveedor (identidad distinta) → no transitorio
  const bad = provider(server, { fail: () => Object.assign(new Error('x'), { code: 'BOT_IDENTITY_MISMATCH', transient: false }) });
  const r2 = rt.createGatewayRuntime({ resolveBots: members({ [A]: ['Bot20'] }), clientProvider: bad, sdk });
  await assert.rejects(effect(r2.gateway, A), (e) => e.code === 'GATEWAY_BOT_UNAVAILABLE' && e.transient === false);
  // identidad no numérica → cerrado
  const odd = rt.createGatewayRuntime({ resolveBots: members({ [A]: ['Bot20'] }), clientProvider: { async open() { return { client: server.session({ selfId: '20' }), telegramUserId: 'abc' }; } }, sdk });
  await assert.rejects(effect(odd.gateway, A), (e) => e.code === 'BOT_IDENTITY_INVALID');
});

test('credencial revocada: la sesión se descarta y desconecta; la siguiente operación reabre (token nuevo del pool)', async () => {
  const server = createFakeTelegramServer(); const prov = provider(server); const clients = [];
  const origOpen = prov.open.bind(prov); prov.open = async (b) => { const o = await origOpen(b); clients.push(o.client); return o; };
  const { gateway, close } = rt.createGatewayRuntime({ resolveBots: members({ [A]: ['Bot20'] }), clientProvider: prov, sdk });
  assert.equal((await effect(gateway, A)).requested, true);
  server.revokeBot('20');
  await assert.rejects(effect(gateway, A), (e) => e.code === 'CREDENTIAL_REVOKED');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(clients[0].disconnected, true, 'sesión revocada desconectada');
  assert.equal(gateway.runtime.botsOpen(), 0);
  await close();
  assert.equal(prov.closed, true);
});

test('proveedor real: token solo hacia start(); identidad distinta o fallo → se desconecta y no se filtra', async () => {
  const log = []; let me = '20'; let failStart = false;
  class FakeClient { constructor() { this.session = {}; } setLogLevel() {} async connect() { log.push('connect'); } async start(o) { log.push(`start:${o.botAuthToken === TOKEN}`); if (failStart) throw new Error(`bad ${o.botAuthToken}`); } async getMe() { return { id: me }; } async disconnect() { log.push('disconnect'); } }
  const telegram = { TelegramClient: FakeClient, StringSession: class {} };
  const p = rt.createRealBotClientProvider({ credentialFor: async () => ({ token: TOKEN, telegramUserId: '20' }), apiCredentials: () => ({ apiId: 1, apiHash: 'h' }), telegram });
  const o = await p.open('Bot20'); assert.equal(o.telegramUserId, '20'); assert.deepEqual(log, ['connect', 'start:true']);
  me = '99'; log.length = 0;
  await assert.rejects(p.open('Bot20'), (e) => e.code === 'BOT_IDENTITY_MISMATCH' && e.transient === false); assert.ok(log.includes('disconnect'));
  me = '20'; failStart = true; log.length = 0;
  await assert.rejects(p.open('Bot20')); assert.ok(log.includes('disconnect'));
  await p.close();
  const noCreds = rt.createRealBotClientProvider({ credentialFor: async () => ({ token: TOKEN }), apiCredentials: () => { throw Object.assign(new Error('missing'), { code: 'API_CREDENTIALS_MISSING' }); }, telegram });
  await assert.rejects(noCreds.open('Bot20'), (e) => e.code === 'API_CREDENTIALS_MISSING');
});

test('FLOOD_WAIT al abrir la sesión del bot (hallazgo G3 real): sin efecto externo, cooldown sin volver a llamar a Telegram; con otro miembro libre se usa ese', async () => {
  const server = createFakeTelegramServer(); let t = 1_000_000; let opens = 0;
  const flood = () => Object.assign(new Error('FLOOD_WAIT_40'), { code: 420, seconds: 40 });
  const prov = provider(server, { fail: (botId) => { if (botId !== 'Bot20') return null; opens++; return opens === 1 ? flood() : null; } });
  const resolveBots = members({ [A]: ['Bot20'], [B]: ['Bot20', 'Bot21'] });
  const { gateway } = rt.createGatewayRuntime({ resolveBots, clientProvider: prov, sdk, now: () => t });
  const err1 = await effect(gateway, A).then(() => null, (e) => e);
  assert.equal(err1.code, 'GATEWAY_BOT_UNAVAILABLE'); assert.equal(err1.effectPossible, false); assert.equal(err1.retryAfterMs, 40_000); assert.equal(err1.reason, 'FLOOD_WAIT');
  t += 10_000; // dentro del cooldown: no se llama a Telegram
  const err2 = await effect(gateway, A).then(() => null, (e) => e);
  assert.equal(err2.reason, 'FLOOD_COOLDOWN'); assert.equal(err2.effectPossible, false); assert.equal(err2.retryAfterMs, 30_000); assert.equal(opens, 1, 'el cooldown no abre sesión');
  assert.equal((await effect(gateway, B)).requested, true, 'en un cajón con otro miembro libre se usa ese');
  assert.deepEqual(prov.opened, ['Bot20', 'Bot21']);
  t += 31_000; // vencido: reabre
  assert.equal((await effect(gateway, A)).requested, true);
  assert.equal(opens, 2);
});
