'use strict';
// E70 — Direct B: cableado HTTP del plano directo con módulos FALSOS (sin red externa, sin PostgreSQL) + validaciones puras de direct.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { createCatalogRouter } = require('../../catalog/routes.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');
const { createCatalogDirect, SESSION_PROTOCOL } = require('../../catalog/direct.js');

function listen(router) { const app = express(); app.use(express.json()); app.use(router); return new Promise((resolve) => { const server = http.createServer(app); server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })); }); }
function raw(port, method, p, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* sin cuerpo */ } resolve({ status: res.statusCode, body: json }); }); });
    req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
  });
}
const fakeCmd = () => new Proxy({}, { get: () => async () => ({}) });
const auth = (req, res) => { if (req.headers.authorization !== 'Bearer ok') { res.status(401).json({ code: 'UNAUTHENTICATED' }); return null; } return { id: 'u1' }; };

test('POST /catalog/v1/direct/session/stop sin sesión devuelve 401', async () => {
  const router = createCatalogRouter({
    getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }),
    authority: {},
    queries: {},
    commands: fakeCmd(),
    operations: {},
    direct: {},
    authenticate: auth,
  });
  const { server, port } = await listen(router);
  try {
    const response = await raw(port, 'POST', '/catalog/v1/direct/session/stop');
    assert.equal(response.status, 401);
  } finally {
    server.close();
  }
});

test('rutas Direct B: sesión sin cabeceras X-Catalog; ticket/informe/recibo con era/época; intentos; acceso solo con referencias (sin concesiones de bytes); 501 sin el módulo', async () => {
  const calls = [];
  const direct = {
    async startSession(a) { calls.push(['session', a]); return { protocol: SESSION_PROTOCOL, temp_auth_required: !a.tempAuthMetadata }; },
    async stopSession(a) { calls.push(['stop', a]); return { released: true }; },
    async issueSendTicket(a) { calls.push(['ticket', a]); return { operationId: a.operationId, partKey: a.partKey, attempt: 1, randomId: '-1', caption: 'c', chatId: '-1001' }; },
    async reportSend(a) { calls.push(['report', a]); if (a.outcome === 'BAD') throw new CatalogQueryError('INPUT_INVALID', 400, 'bad', {}); return { state: a.outcome }; },
    async submitReceipt(a) { calls.push(['receipt', a]); return { operationId: a.operationId, upload: { state: 'RECEIPT' } }; },
    async listAttempts(a) { calls.push(['attempts', a]); return { operationId: a.operationId, attempts: [] }; },
  };
  const mediaMod = { async issueAccess(a) { calls.push(['access', a]); return { fileId: a.fileId, parts: [] }; }, async confirmBytes(a) { calls.push(['bytes', a]); return { level: 'BYTES', bytesVerified: true }; } };
  const ops = new Proxy({}, { get: () => async () => ({}) });
  const router = createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: {}, queries: {}, commands: fakeCmd(), operations: ops, direct, media: mediaMod, authenticate: auth });
  const { server, port } = await listen(router);
  try {
    const J = { authorization: 'Bearer ok', 'content-type': 'application/json' }; const H = { ...J, 'x-catalog-era': 'e1', 'x-catalog-epoch': '1' };
    let r = await raw(port, 'POST', '/catalog/v1/direct/session', { headers: J, body: {} });
    assert.deepEqual([r.status, r.body.temp_auth_required, calls.at(-1)[1]], [200, true, { userId: 'u1', webSessionHash: 'a'.repeat(64), sessionId: null, tempAuthMetadata: null, rebind: false }]);
    r = await raw(port, 'POST', '/catalog/v1/direct/session', { headers: J, body: { sessionId: SID, tempAuthMetadata: { expiresAt: 1 }, rebind: true } });
    assert.deepEqual([r.body.temp_auth_required, calls.at(-1)[1].sessionId, calls.at(-1)[1].tempAuthMetadata, calls.at(-1)[1].rebind], [false, SID, { expiresAt: 1 }, true]);
    r = await raw(port, 'POST', '/catalog/v1/direct/session/stop', { headers: J, body: { sessionId: SID } });
    assert.deepEqual([r.body, calls.at(-1)], [{ released: true }, ['stop', { userId: 'u1', webSessionHash: 'a'.repeat(64), sessionId: SID }]]);
    assert.equal((await raw(port, 'POST', '/catalog/v1/direct/session', { headers: { 'content-type': 'application/json' }, body: {} })).status, 401);
    r = await raw(port, 'POST', '/catalog/v1/operations/top-1/parts/m0/send-ticket', { headers: H, body: { sessionId: SID } });
    assert.deepEqual([r.status, r.body.randomId, calls.at(-1)[1]], [201, '-1', { userId: 'u1', webSessionHash: 'a'.repeat(64), sessionId: SID, era: 'e1', epoch: '1', operationId: 'top-1', partKey: 'm0' }]);
    assert.equal((await raw(port, 'POST', '/catalog/v1/operations/top-1/parts/m0/send-ticket', { headers: J })).status, 428, 'exige era/época');
    r = await raw(port, 'POST', '/catalog/v1/operations/top-1/parts/m0/send-report', { headers: H, body: { attempt: 1, outcome: 'REJECTED', code: 'FLOOD_WAIT_3', retryAfterMs: 3000 } });
    assert.deepEqual([r.status, calls.at(-1)[1].attempt, calls.at(-1)[1].outcome, calls.at(-1)[1].retryAfterMs], [200, 1, 'REJECTED', 3000]);
    assert.equal((await raw(port, 'POST', '/catalog/v1/operations/top-1/parts/m0/send-report', { headers: H, body: { attempt: 1, outcome: 'BAD' } })).body.code, 'INPUT_INVALID');
    r = await raw(port, 'PUT', '/catalog/v1/operations/top-1/parts/m0/direct-receipt', { headers: H, body: { attempt: 2, receipt: { messageId: 9, size: 3 } } });
    assert.deepEqual([r.status, calls.at(-1)[1].attempt, calls.at(-1)[1].receipt], [200, 2, { messageId: 9, size: 3 }]);
    r = await raw(port, 'GET', '/catalog/v1/operations/top-1/attempts', { headers: J });
    assert.deepEqual([r.status, calls.at(-1)], [200, ['attempts', { userId: 'u1', operationId: 'top-1' }]]);
    // E77: no existen rutas de bytes (capacidad, subida, PROJECT por Cloud ni medios por token): 501 explícito
    for (const [m, p] of [['POST', '/catalog/v1/operations/top-1/parts/m0/capability'], ['PUT', `/catalog/v1/transfer/upload/${'T'.repeat(43)}`], ['PUT', '/catalog/v1/operations/top-1/parts/PROJECT:0/project'], ['GET', `/catalog/v1/media/${'T'.repeat(43)}`]]) assert.equal((await raw(port, m, p, { headers: H })).status, 501, `${m} ${p}`);
    // lectura: el acceso solo autoriza y devuelve referencias; el parámetro ?direct ya no existe
    await raw(port, 'POST', '/catalog/v1/files/f-1/access?direct=1', { headers: H });
    assert.deepEqual(calls.at(-1)[1], { userId: 'u1', fileId: 'f-1', epoch: '1' });
    r = await raw(port, 'POST', '/catalog/v1/files/f-1/parts/0/bytes', { headers: J, body: { sha256: 'a'.repeat(64), size: 5 } });
    assert.deepEqual([r.status, calls.at(-1)[1].partIndex, calls.at(-1)[1].size], [200, 0, 5]);
    await raw(port, 'POST', '/catalog/v1/files/f-1/parts/x/bytes', { headers: J, body: { sha256: 'a'.repeat(64), size: 5 } });
    assert.equal(calls.at(-1)[1].partIndex, -1, 'índice no numérico se rechaza en el módulo');
  } finally { server.close(); }
  // sin el módulo direct: las rutas no existen (501 explícito) y /context no anuncia la capacidad
  const bare = createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: { async resolveContext() { return { authority_era: 'e1' }; } }, queries: {}, commands: fakeCmd(), operations: new Proxy({}, { get: () => async () => ({}) }), authenticate: auth });
  const b = await listen(bare);
  try {
    const J = { authorization: 'Bearer ok', 'content-type': 'application/json' };
    assert.equal((await raw(b.port, 'POST', '/catalog/v1/direct/session', { headers: J, body: {} })).status, 501);
    assert.equal((await raw(b.port, 'POST', '/catalog/v1/operations/top-1/parts/m0/send-ticket', { headers: { ...J, 'x-catalog-era': 'e', 'x-catalog-epoch': '1' } })).status, 501);
    assert.equal((await raw(b.port, 'GET', '/catalog/v1/context', { headers: J })).body.capabilities.direct, false);
  } finally { b.server.close(); }
});

const never = () => { throw new Error('no debe tocar SQL'); };
const sqlFree = { authority: { requireLibraryForMutation: never, availability: never, resolveContext: never }, operations: { markDispatched: never, putReceipt: never, bindSenderInTx: never } };
const HASH = 'a'.repeat(64);
const SID = 'ds-00000000-0000-4000-8000-000000000001';

test('direct.js: argumentos inválidos se rechazan antes de tocar PostgreSQL; sin transporte o sin cajones no hay sesión ni ticket', async () => {
  const d = createCatalogDirect({ ...sqlFree, pool: { connect: never, query: never } });
  const ticket = { userId: 'u1', webSessionHash: HASH, sessionId: SID, era: 'e', epoch: '1' };
  for (const bad of [{ operationId: '', partKey: 'm0' }, { operationId: 'top-1', partKey: 'a b' }, { operationId: 'x'.repeat(65), partKey: 'm0' }]) {
    await assert.rejects(d.issueSendTicket({ ...ticket, ...bad }), (e) => e.code === 'INPUT_INVALID');
  }
  for (const bad of [{ webSessionHash: 'x' }, { webSessionHash: undefined }, { sessionId: 'cdirect-abc' }, { sessionId: 7 }]) {
    await assert.rejects(d.issueSendTicket({ ...ticket, operationId: 'top-1', partKey: 'm0', ...bad }), (e) => e.code === 'INPUT_INVALID', JSON.stringify(bad));
  }
  await assert.rejects(d.issueSendTicket({ ...ticket, operationId: 'top-1', partKey: 'm0' }), (e) => e.code === 'DRAWERS_NOT_READY' && e.status === 503, 'sin cajones no hay ticket');
  await assert.rejects(d.reportSend({ userId: 'u1', era: 'e', epoch: '1', operationId: 'top-1', partKey: 'm0', attempt: 0, outcome: 'REJECTED' }), (e) => e.code === 'INPUT_INVALID');
  for (const outcome of ['SENT', 'ok', '', undefined, null]) await assert.rejects(d.reportSend({ userId: 'u1', era: 'e', epoch: '1', operationId: 'top-1', partKey: 'm0', attempt: 1, outcome }), (e) => e.code === 'INPUT_INVALID', String(outcome));
  await assert.rejects(d.submitReceipt({ userId: 'u1', era: 'e', epoch: '1', operationId: 'top-1', partKey: 'm0', attempt: 1.5, receipt: {} }), (e) => e.code === 'INPUT_INVALID');
  await assert.rejects(d.startSession({ userId: 'u1', webSessionHash: HASH }), (e) => e.code === 'TRANSFER_UNAVAILABLE');
  const t = createCatalogDirect({ ...sqlFree, pool: { connect: never, query: never }, sessionSource: never, bindBuilder: never });
  await assert.rejects(t.startSession({ userId: 'u1', webSessionHash: HASH }), (e) => e.code === 'DRAWERS_NOT_READY' && e.status === 503);
  await assert.rejects(t.startSession({ userId: 'u1', webSessionHash: 'A'.repeat(64) }), (e) => e.code === 'INPUT_INVALID');
  await assert.rejects(t.startSession({ userId: 'u1', webSessionHash: HASH, tempAuthMetadata: { expiresAt: 1 } }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'SESSION_ID', 'vincular exige un arriendo');
  await assert.rejects(t.stopSession({ userId: 'u1', webSessionHash: HASH }), (e) => e.code === 'INPUT_INVALID');
  assert.throws(() => createCatalogDirect({}), /requires a pool/);
  assert.throws(() => createCatalogDirect({ ...sqlFree, pool: { connect: never }, operations: { markDispatched: never, putReceipt: never } }), /requires catalog operations/, 'el ticket necesita bindSenderInTx');
  assert.throws(() => createCatalogDirect({ ...sqlFree, pool: { connect: never }, drawers: {} }), /leaseForTicket/);
});

// Sesión con los cajones y la frontera de autorización temporal reales en lo que importa: transformSession quita las credenciales
// permanentes (con la autorización del bot y el bloque de vinculación simulados); drawers es un doble que registra las llamadas.
function sessionHarness({ eligible = true, handoverBot = 'Bot21' } = {}) {
  const { transformSession } = require('../../productive-temp-auth-boundary.js');
  const calls = []; const sourced = [];
  const lease = (over = {}) => ({ sessionId: SID, userId: 'u1', botId: 'Bot20', familyId: 'A', status: 'RESERVED', replaces: null, ...over });
  const drawers = {
    async reserveLease(a) { calls.push(['reserve', a]); return lease(); },
    async renewLease(a) { calls.push(['renew', a]); return eligible ? { lease: lease({ status: 'ACTIVE' }) } : { handover: lease({ sessionId: 'ds-00000000-0000-4000-8000-000000000002', botId: handoverBot, replaces: a.sessionId }) }; },
    async bindLease(a) { calls.push(['bind', a]); return lease({ status: 'ACTIVE' }); },
    async releaseLease(a) { calls.push(['release', a]); return { released: true }; },
    async leaseForTicket() { throw new Error('no es un ticket'); },
    async liveDrawers() { return [{ chatId: '-1009000000001', writable: true }, { chatId: '-1009000000002', writable: false }]; },
    async prewarmCandidates() { return []; },
  };
  const pool = { connect: never, query: async (sql, params) => { calls.push(['sql', sql, params]); return { rows: [{ sender_id: 'Bot22' }] }; } };
  const authority = { ...sqlFree.authority, async resolveContext({ userId }) { return { user_id: userId, migration_state: 'IDLE', authority_era: 'era-1', authority_epoch: '4', chat_id: '-100555' }; } };
  const d = createCatalogDirect({ pool, authority, operations: sqlFree.operations, drawers, now: () => new Date(1_800_000_000_000),
    sessionSource: async (a) => { sourced.push(a); return { ok: true, mode: 'catalog-v1-direct', session_id: a.sessionId, transport_id: a.botId, transport_user_id: '20', chat_id: '-1009999999999', resolver_chat_id: null,
      bot_token: '123456789:SECRET-TOKEN-SECRET-TOKEN-SECRET-TOKEN', telegram_api_id: 1, telegram_api_hash: 'SECRET-HASH', generation: 1, credential_version: 1, heartbeat_interval_ms: 1, heartbeat_timeout_ms: 2, token_rotation_enabled: false, lease_state: 'ACTIVE' }; },
    bindBuilder: (session, metadata) => transformSession(session, metadata, {
      authorizePermanent: async (s) => ({ dcId: s.transport_id === 'Bot20' ? 2 : 4, apiId: 1, authorizedBotId: s.transport_id === 'Bot20' ? '20' : '21' }),
      buildBindingEnvelope: async () => ({ perm_auth_key_id: { low: 1, high: 2, unsigned: false }, encrypted_message: 'AA==' }) }) });
  return { d, calls, sourced };
}
const noSecrets = (body) => { const blob = JSON.stringify(body); for (const s of ['SECRET-TOKEN', 'SECRET-HASH', 'bot_token', 'telegram_api_hash', 'api_hash', 'chat_id', 'resolver_chat_id', 'index_pointer']) assert.ok(!blob.includes(s), `la sesión no debe contener ${s}`); };

test('direct.js sesión: {} reserva (bot preferido de una parte pendiente), {sessionId} renueva o releva, {sessionId, tempAuthMetadata} vincula; cajones en lugar de chat y nunca bot_token', async () => {
  const { d, calls, sourced } = sessionHarness();
  const boot = await d.startSession({ userId: 'u1', webSessionHash: HASH });
  noSecrets(boot);
  assert.deepEqual([boot.session_id, boot.transport_id, boot.lease_state, boot.temp_auth_required, boot.temp_auth.expected_bot_id, boot.temp_auth.dc_id, boot.handover], [SID, 'Bot20', 'RESERVED', true, '20', 2, undefined]);
  assert.deepEqual(boot.drawers, [{ chatId: '-1009000000001', writable: true }, { chatId: '-1009000000002', writable: false }]);
  assert.deepEqual([boot.protocol, boot.catalog], ['catalog-v1-direct', { authority_era: 'era-1', authority_epoch: '4' }]);
  assert.match(calls[0][1], /PART_MAY_HAVE_SENT|dispatch_state IN \('PENDING', 'DISPATCHED'\)/);
  assert.deepEqual(calls[1], ['reserve', { userId: 'u1', webSessionHash: HASH, preferBotId: 'Bot22', warmBotIds: [] }], 'prefiere el bot de una parte que pudo enviarse');
  assert.deepEqual(sourced[0], { botId: 'Bot20', sessionId: SID }, 'la fuente recibe el bot y el arriendo, ningún chat (la sesión lista los cajones)');
  // renovación con el bot elegible: el mismo arriendo; el bot ya está precalentado en este proceso
  const same = await d.startSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID });
  noSecrets(same);
  assert.deepEqual([same.session_id, same.transport_id, same.lease_state, same.handover], [SID, 'Bot20', 'ACTIVE', undefined]);
  assert.deepEqual(calls.at(-1), ['renew', { userId: 'u1', webSessionHash: HASH, sessionId: SID }]);
  // vínculo: ventana de 30 s … 15 min sobre el reloj inyectado; fija la caducidad del arriendo
  const t = 1_800_000_000;
  const bound = await d.startSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID, tempAuthMetadata: { expiresAt: t + 600 } });
  noSecrets(bound);
  assert.deepEqual([bound.temp_auth_required, bound.temp_auth.expires_at, bound.lease_state, Boolean(bound.temp_auth.binding)], [false, t + 600, 'ACTIVE', true]);
  assert.deepEqual(calls.at(-1), ['bind', { userId: 'u1', webSessionHash: HASH, sessionId: SID, expiresAt: new Date((t + 600) * 1000), rebind: false }], 'primer vínculo');
  await d.startSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID, tempAuthMetadata: { expiresAt: t + 600 }, rebind: true });
  assert.equal(calls.at(-1)[1].rebind, true, 'renovación de la clave del arriendo propio');
  await d.startSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID, tempAuthMetadata: { expiresAt: t + 600 }, rebind: 'yes' });
  assert.equal(calls.at(-1)[1].rebind, false, 'solo true es una renovación');
  for (const exp of [t + 30, t + 901, 'x']) await assert.rejects(d.startSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID, tempAuthMetadata: { expiresAt: exp } }), (e) => e.code === 'INPUT_INVALID', String(exp));
  assert.equal(calls.filter((c) => c[0] === 'bind').length, 3, 'fuera de la ventana no se toca el arriendo');
  // segundo arriendo nuevo: prefiere un bot ya precalentado
  await d.startSession({ userId: 'u1', webSessionHash: HASH });
  assert.deepEqual(calls.at(-1)[1].warmBotIds, ['Bot20']);
  assert.deepEqual(await d.stopSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID }), { released: true });
  assert.deepEqual(calls.at(-1), ['release', { userId: 'u1', webSessionHash: HASH, sessionId: SID }]);
});

test('direct.js sesión: si el bot deja de ser elegible, la renovación devuelve el arriendo nuevo con handover {replaces, session_id, expected_bot_id, dc_id}', async () => {
  const { d, sourced } = sessionHarness({ eligible: false });
  const r = await d.startSession({ userId: 'u1', webSessionHash: HASH, sessionId: SID });
  noSecrets(r);
  assert.deepEqual([r.session_id, r.transport_id, r.lease_state], ['ds-00000000-0000-4000-8000-000000000002', 'Bot21', 'RESERVED']);
  assert.deepEqual(r.handover, { replaces: SID, session_id: 'ds-00000000-0000-4000-8000-000000000002', expected_bot_id: '21', dc_id: 4 });
  assert.deepEqual(sourced.at(-1), { botId: 'Bot21', sessionId: 'ds-00000000-0000-4000-8000-000000000002' });
  assert.equal(d.metrics.handovers, 1);
});

// E73 (C): precalentamiento acotado, secuencial y fail-soft de la autorización permanente de los próximos bots que tomaría un arriendo.
test('direct.js prewarm: los candidatos de drawers (límite), sin vinculación, secuencial con pausa, se detiene en el primer fallo y nunca lanza', async () => {
  const asked = []; const sourced = []; const bound = []; const sleeps = []; let active = 0; let maxActive = 0;
  const drawers = { leaseForTicket: never, async prewarmCandidates(n) { asked.push(n); return ['Bot20', 'Bot21', 'Bot22'].slice(0, n); }, async liveDrawers() { return [{ chatId: '-1002', writable: false }, { chatId: '-1001', writable: true }]; } };
  const mk = (over = {}) => createCatalogDirect({ ...sqlFree, pool: { connect: never, query: never }, drawers, sessionSource: async (a) => { sourced.push(a); return { ok: true, transport_id: a.botId }; },
    bindBuilder: async (session, metadata) => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 5)); active--; bound.push({ bot: session.transport_id, metadata }); return {}; }, ...over });
  let d = mk();
  let out = await d.prewarm({ maxBots: 2, gapMs: 7, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(out.map((x) => [x.botId, x.ok]), [['Bot20', true], ['Bot21', true]]);
  assert.deepEqual(asked, [2]);
  assert.deepEqual(bound, [{ bot: 'Bot20', metadata: null }, { bot: 'Bot21', metadata: null }]); // metadata null: sin clave temporal ni vinculación
  assert.deepEqual(sourced, [{ botId: 'Bot20', sessionId: null }, { botId: 'Bot21', sessionId: null }], 'sin arriendo ni chat');
  assert.deepEqual(sleeps, [7]); assert.equal(maxActive, 1); assert.equal(d.metrics.prewarmed, 2);
  // límite duro (8), 0 lo apaga, y un fallo detiene la tanda sin lanzar
  assert.deepEqual(await d.prewarm({ maxBots: 0 }), []);
  await d.prewarm({ maxBots: 99, gapMs: 0, sleep: async () => {} }); assert.equal(asked.at(-1), 8);
  bound.length = 0;
  d = mk({ bindBuilder: async (session) => { bound.push(session.transport_id); if (session.transport_id === 'Bot21') throw Object.assign(new Error('FLOOD_WAIT_30'), { code: 'FLOOD_WAIT' }); return {}; } });
  out = await d.prewarm({ maxBots: 3, gapMs: 0, sleep: async () => {} });
  assert.deepEqual(out.map((x) => [x.botId, x.ok, x.code || null]), [['Bot20', true, null], ['Bot21', false, 'FLOOD_WAIT']]); assert.deepEqual(bound, ['Bot20', 'Bot21']);
  // SQL caído, sin cajones o transporte sin configurar: lista vacía, sin excepción
  assert.deepEqual(await mk({ drawers: { ...drawers, prewarmCandidates: async () => { throw Object.assign(new Error('down'), { code: 'CATALOG_UNAVAILABLE' }); } } }).prewarm(), []);
  assert.deepEqual(await mk({ drawers: null }).prewarm(), []);
  assert.deepEqual(await createCatalogDirect({ ...sqlFree, pool: { connect: never, query: never }, drawers }).prewarm(), []);
});

// ---------- Ola 6 · S8: el colaborador usa su sesión Direct sobre la parte del dueño ----------
test('S8 colaborador: ticket, informe y recibo con su arriendo y su bot sobre la parte del dueño, con el tope de PROJECT del dueño; el dueño no avanza esa parte', async () => {
  const h = { userId: 'guest', grantId: 'g', webSessionHash: HASH, sessionId: SID, era: 'e', epoch: '1', operationId: 'top-1', partKey: 'm' };
  const part = { delegated: true, role: 'PROJECT', op_status: 'PREPARED', dispatch_state: 'PENDING', sender_id: 'UNBOUND', chat_id: '-1001', declared_size: '100', plain_size: '84' };
  const seen = { leases: [], project: [], jobs: [], receipts: [], sql: [] }; let cap = null;
  const client = { async query(sql, args = []) {
    seen.sql.push(sql);
    if (sql.includes('FROM catalog_operation_parts')) { assert.equal(args[0], 'owner'); return { rows: [part] }; }
    if (sql.startsWith('SELECT coalesce')) return { rows: [{ n: 1 }] };
    if (sql.startsWith('INSERT INTO catalog_transfer_capabilities')) { assert.equal(args[1], 'owner'); cap = { status: 'REDEEMED', capability_hash: args[0] }; }
    if (sql.startsWith('SELECT capability_hash')) return { rows: cap ? [cap] : [] };
    if (sql.startsWith('UPDATE') && sql.includes("outcome = 'UNCERTAIN'")) cap.status = 'UNCERTAIN';
    if (sql.startsWith('UPDATE') && sql.includes("outcome = 'SENT'")) { assert.equal(args[0], 'owner'); cap.status = 'SENT'; }
    return { rows: [] };
  }, release() {} };
  const tx = { uid: 'owner', actorId: 'guest', ctx: { authority_epoch: '1' }, client, enqueue: async (job) => { seen.jobs.push(job.kind); } };
  const operations = {
    markDispatched: async () => assert.fail('el despacho del colaborador va en su transacción'), putReceipt: async () => assert.fail('recibo del dueño'),
    async bindSenderInTx(_c, { uid, senderId }) { assert.equal(uid, 'owner'); part.sender_id = senderId; },
    cowork: {
      async asCollaborator(args, apply, before) { assert.deepEqual([args.userId, args.grantId], ['guest', 'g']); if (before) await before('owner'); return apply(tx); },
      async dispatchInTx(t) { assert.equal(t, tx); part.dispatch_state = 'DISPATCHED'; return { randomId: '123' }; },
      async putReceiptInTx(t, a) { assert.equal(t, tx); seen.receipts.push(a); return { operationId: a.operationId }; },
    },
  };
  let maxBytes = 99;
  const authority = { availability: async () => {}, requireLibraryForMutation: async () => ({ migration_state: 'IDLE', authority_epoch: '1' }) };
  const drawers = { async leaseForTicket(_c, a) { seen.leases.push(a.userId); return { botId: `${a.userId}-bot`, sessionId: a.sessionId }; } };
  const direct = createCatalogDirect({ pool: { connect: async () => client, query: client.query }, authority, operations, drawers, resolveProjectAccess: async (uid) => { seen.project.push(uid); return { maxBytes }; } });

  await assert.rejects(direct.cowork.issueSendTicket(h), { code: 'PROJECT_TOO_LARGE' });
  assert.deepEqual([seen.project, cap, seen.leases], [['owner'], null, []]);
  maxBytes = 1000;
  const ticket = await direct.cowork.issueSendTicket(h);
  assert.deepEqual([ticket.botId, ticket.randomId, ticket.attempt, part.sender_id, seen.leases], ['guest-bot', '123', 1, 'guest-bot', ['guest']]);
  assert.equal(JSON.stringify(ticket).includes('token'), false);
  const report = await direct.cowork.reportSend({ ...h, attempt: 1, outcome: 'UNCERTAIN' });
  assert.deepEqual([report.state, report.resend, cap.status, seen.jobs], ['UNCERTAIN', 'BLOCKED', 'UNCERTAIN', ['TRANSFER_RECONCILE']]);
  cap.status = 'REDEEMED';
  const done = await direct.cowork.submitReceipt({ ...h, attempt: 1, receipt: { messageId: 7, size: 100 } });
  assert.deepEqual([done.upload.state, cap.status, seen.receipts], ['RECEIPT', 'SENT', [{ operationId: 'top-1', partKey: 'm', receipt: { messageId: 7, size: 100 } }]]);
  assert.equal(seen.sql.some((s) => s.includes('INSERT INTO catalog_jobs')), false); // la reconciliación se encola dentro de la transacción autorizada
  // Las rutas del dueño no ven una parte delegada, ni las del colaborador una parte propia del dueño.
  await assert.rejects(direct.issueSendTicket({ ...h, userId: 'owner' }), { code: 'NOT_FOUND' });
  await assert.rejects(direct.reportSend({ ...h, userId: 'owner', attempt: 1, outcome: 'REJECTED' }), { code: 'NOT_FOUND' });
  part.delegated = false;
  await assert.rejects(direct.cowork.issueSendTicket(h), { code: 'NOT_FOUND' });
  await assert.rejects(direct.cowork.reportSend({ ...h, attempt: 1, outcome: 'REJECTED' }), { code: 'NOT_FOUND' });
  assert.deepEqual(seen.leases, ['guest']);

  // Cowork apagado: sin API de colaborador y el ticket del dueño no nombra Cowork en ninguna sentencia.
  seen.sql.length = 0; part.dispatch_state = 'PENDING'; delete part.delegated; part.role = 'MASTER';
  const off = createCatalogDirect({ pool: { connect: async () => client, query: client.query }, authority, drawers,
    operations: { ...operations, cowork: null, markDispatched: async () => ({ randomId: '9' }) } });
  assert.equal(off.cowork, null);
  assert.deepEqual([(await off.issueSendTicket({ ...h, userId: 'owner' })).botId, seen.leases.at(-1)], ['owner-bot', 'owner']);
  assert.ok(seen.sql.length > 5 && !seen.sql.some((s) => /cowork/i.test(s)));
});
