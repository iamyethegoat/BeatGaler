'use strict';
// Direct B (Web) sobre PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`), con Telegram FAKE:
//  - el «navegador» es OTRA sesión del mismo bot (otra clave de autorización) que envía con el random_id y el caption del ticket;
//  - el servidor (sesión del gateway) NO envía ni sube bytes: solo verifica (PROVIDER) y reconcilia.
// Prueba: camino feliz sin bytes en Cloud, reintento sin efecto con la MISMA identidad, incierto → reconciliación sin reenvío (un solo mensaje),
// ticket sin informe → bloqueado, recibo tardío contradictorio rechazado, aislamiento entre usuarios, sesión por arriendo de bot (cajones,
// sin credenciales) y el ticket que ata la parte al bot del arriendo (relevo, PART_SENDER_PINNED). Los arriendos son los de drawers.js.
// NO demuestra aislamiento entre usuarios que comparten un bot en Telegram real ni G2.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const { DRAWER_CHAT, seedDrawer, seedDrawerBots, testDrawers, testFileKeys, keyedOperations, withTestKeys } = require('../helpers/catalog-file-keys.cjs'); // Cajones y claves de prueba
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const operations = require('../../catalog/operations.js');
const queries = require('../../catalog/queries.js');
const commands = require('../../catalog/commands.js');
const { createCatalogWorker } = require('../../catalog/worker.js');
const g = require('../../catalog/transport-gateway.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const { createCatalogDirect } = require('../../catalog/direct.js');
const { createDrawers, USER_LEASES_MAX } = require('../../catalog/drawers.js');
const { transformSession } = require('../../productive-temp-auth-boundary.js');
const { createFakeTelegramServer } = require('../helpers/catalog-fake-mtproto.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 10 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]).catch(() => {});
    await seedDrawer(pool);
    await seedDrawerBots(pool, ['Bot20']);
    return await fn(pool, h);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool });
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
const resolvePeer = async (chatId) => ({ peer: peerOf(chatId), channel: true });
function modules(pool, serverOpts = {}) {
  const server = createFakeTelegramServer(serverOpts); const a = auth(pool);
  const serverClient = server.session({ selfId: '20' }); // sesión del gateway del SERVIDOR (solo verifica/reconcilia)
  const gateway = { ...telegramOp.createOperatorTelegram({ client: serverClient, sdk, senderId: '20', botId: 'Bot20', resolvePeer }), client: serverClient };
  const browserClient = server.session({ selfId: '20' }); // «navegador»: misma identidad de bot, otra clave
  const ops = keyedOperations(operations, { pool, authority: a, resolveAccess: async () => ({ maxBeats: null }) });
  const q = queries.createCatalogQueries({ pool, authority: a, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const cmd = commands.createCatalogCommands({ pool, authority: a });
  const calls = [];
  const drawers = createDrawers({ pool });
  const direct = createCatalogDirect({ pool, authority: a, operations: ops, drawers,
    // La fuente devuelve a propósito un chat suelto: la sesión pública lo quita y solo lista los cajones.
    sessionSource: async (source) => { calls.push(source); const { botId, sessionId } = source; return { ok: true, mode: 'catalog-v1-direct', session_id: sessionId, transport_id: botId, transport_user_id: botId.replace('Bot', ''), chat_id: '-1009999999999', resolver_chat_id: null,
      bot_token: '123456789:SECRET-TOKEN-SECRET-TOKEN-SECRET-TOKEN', telegram_api_id: 1, telegram_api_hash: 'SECRET-HASH', generation: 1, credential_version: 1, heartbeat_interval_ms: 1000, heartbeat_timeout_ms: 2000, token_rotation_enabled: false, lease_state: 'ACTIVE' }; },
    bindBuilder: (session, metadata) => transformSession(session, metadata, {
      authorizePermanent: async (s) => ({ dcId: s.transport_id === 'Bot20' ? 2 : 4, apiId: 1, authorizedBotId: s.transport_id.replace('Bot', '') }),
      buildBindingEnvelope: async () => ({ perm_auth_key_id: { low: 1, high: 2, unsigned: false }, encrypted_message: 'AA==' }) }) });
  const worker = createCatalogWorker({ pool, operations: ops, queries: q, commands: cmd, transport: gateway, purge: null, owner: 'w', options: { globalConcurrency: 2, renewEveryMs: 100_000, stepsPerClaim: 4 } });
  return { pool, a, ops, q, cmd, gateway, drawers, direct, worker, server, browserClient, calls };
}
// «Navegador»: envía como lo haría mtcute con el ticket (random_id + caption del servidor) y devuelve el recibo candidato.
async function browserSend(m, ticket, bytes, { client = m.browserClient } = {}) {
  const gw = telegramOp.createOperatorTelegram({ client, sdk, senderId: '20', botId: 'Bot20', resolvePeer });
  return gw.sendPart({ operationId: ticket.operationId, partKey: ticket.partKey, randomId: ticket.randomId, chatId: ticket.chatId, file: { name: ticket.filename, size: bytes.length, buffer: bytes }, mimeType: ticket.mime, fileName: ticket.filename });
}
const receiptOf = (sent, bytes) => ({ messageId: sent.messageId, documentId: sent.documentId, size: sent.size ?? bytes.length, senderId: sent.senderId, chatId: sent.chatId });
async function nativeLibrary(pool) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch, chatId: `-100${seq}` };
}
const hdrOf = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
const webOf = (label) => sha(`web|${label}`);
// Sesión Direct del navegador: {} reserva el arriendo y {sessionId, tempAuthMetadata} lo vincula (ACTIVE).
async function openSession(m, userId, webSessionHash) {
  const boot = await m.direct.startSession({ userId, webSessionHash });
  await m.direct.startSession({ userId, webSessionHash, sessionId: boot.session_id, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
  return { webSessionHash, sessionId: boot.session_id };
}
// Cabeceras de un ticket: las de la biblioteca más el arriendo vivo de su sesión (abierto la primera vez).
async function tk(m, lib) {
  if (!lib.session) lib.session = await openSession(m, lib.userId, webOf(lib.userId));
  return { ...hdrOf(lib), ...lib.session };
}
const noSecrets = (body) => { const blob = JSON.stringify(body); for (const s of ['SECRET-TOKEN', 'SECRET-HASH', 'bot_token', 'telegram_api_hash', 'api_hash', '"chat_id"', 'resolver_chat_id', 'index_pointer']) assert.ok(!blob.includes(s), `la respuesta no debe contener ${s}`); };
const part = (k, bytes, slot, role) => ({ partKey: k, slotKey: slot, role, partIndex: 0, size: bytes.length, sha256: sha(bytes), filename: `${k}.bin`, mime: role === 'ARTWORK' ? 'image/png' : 'audio/mpeg' });
async function drain(worker, pool, lib, { kinds = null, rounds = 60 } = {}) {
  for (let i = 0; i < rounds; i++) {
    await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [lib.userId]);
    await worker.runOnce({ kinds });
    const pending = (await pool.query(`SELECT count(*)::int AS n FROM catalog_jobs WHERE user_id = $1 AND state IN ('QUEUED', 'LEASED')${kinds ? ' AND kind = ANY($2::text[])' : ''}`, kinds ? [lib.userId, kinds] : [lib.userId])).rows[0].n;
    if (pending === 0) return i + 1;
  }
  return rounds;
}
const rejects = (p, code) => assert.rejects(p, (e) => { assert.equal(e.code, code, `esperado ${code}, recibido ${e.code}: ${e.message}`); return true; });
const capRows = async (pool, lib, op, partKey) => (await pool.query('SELECT attempt, status, outcome FROM catalog_transfer_capabilities WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 ORDER BY attempt', [lib.userId, op, partKey])).rows;
const partRow = async (pool, lib, op, partKey) => (await pool.query('SELECT dispatch_state, random_id, provider_message_id::text AS msg, verified_sha256 FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2 AND part_key = $3', [lib.userId, op, partKey])).rows[0];

async function sendPartDirect(m, lib, op, partKey, bytes) {
  const t = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op, partKey });
  const sent = await browserSend(m, t, bytes);
  const dto = await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op, partKey, attempt: t.attempt, receipt: receiptOf(sent, bytes) });
  return { t, sent, dto };
}

test('camino feliz: ticket → envío del «navegador» → recibo → verificación PROVIDER → commit, sin un solo byte por el gateway del servidor', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool);
    const master = Buffer.alloc(4096, 7); const art = Buffer.from(crypto.randomBytes(900));
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER'), part('a0', art, 'ARTWORK', 'ARTWORK')], metadata: { name: 'Direct A' } } });
    const before = await pool.query('SELECT random_id FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2 ORDER BY part_key', [lib.userId, op.operationId]);
    const a = await sendPartDirect(m, lib, op.operationId, 'm0', master); const b = await sendPartDirect(m, lib, op.operationId, 'a0', art);
    // identidad persistida ANTES del efecto: el ticket entrega exactamente el random_id guardado en createOperation
    assert.deepEqual([a.t.randomId, b.t.randomId].sort(), before.rows.map((r) => r.random_id).sort());
    assert.equal(a.t.caption, `catalog:v1 op=${op.operationId} part=m0`); assert.equal(a.t.chatId, DRAWER_CHAT, 'el ticket va al cajón'); assert.equal(a.t.botId, 'Bot20');
    assert.deepEqual([a.t.filename, a.t.mime], [`${op.operationId}.m0.bin`, 'application/octet-stream'], 'ADR-0005: en Telegram, nombre y mime neutros (no el del beat)');
    assert.ok(!('bot_token' in a.t) && !('token' in a.t));
    assert.equal((await partRow(pool, lib, op.operationId, 'm0')).dispatch_state, 'RECEIPT');
    // el servidor no subió ni envió nada: solo hay envíos del «navegador»; las lecturas del servidor son verificaciones
    const c0 = m.server.counters(); assert.equal(c0.sends, 2); assert.equal(c0.uploads, 2); assert.equal(c0.downloadBytes, 0);
    await drain(m.worker, pool, lib, { kinds: ['TRANSFER_VERIFY'] });
    assert.equal((await partRow(pool, lib, op.operationId, 'm0')).dispatch_state, 'VERIFIED');
    const r = await m.ops.commitOperation({ ...hdrOf(lib), operationId: op.operationId }); assert.equal(r.status, 200);
    const loc = (await pool.query("SELECT verification_level FROM catalog_part_locations WHERE user_id = $1", [lib.userId])).rows; assert.ok(loc.length >= 2); assert.ok(loc.every((x) => x.verification_level === 'PROVIDER'));
    assert.deepEqual((await capRows(pool, lib, op.operationId, 'm0')).map((x) => `${x.status}/${x.outcome}`), ['CONSUMED/SENT']);
    assert.equal(m.server.messages().length, 2, 'un solo mensaje por parte');
  });
});

test('ticket sin informe tras un fallo de envío: otro ticket queda bloqueado (PART_UNCERTAIN, sin reenvío)', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1500, 5);
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Flood' } } });
    const t1 = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    m.browserClient.script({ type: 'flood', seconds: 2 });
    await assert.rejects(browserSend(m, t1, master), (e) => /SEND_REJECTED/.test(e.code)); // sin efecto: nada en el proveedor
    assert.equal(m.server.messages().length, 0);
    // sin informe, otro ticket está bloqueado (no se sabe si hubo efecto)
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' }), 'PART_UNCERTAIN');
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' }), 'PART_UNCERTAIN');
    assert.deepEqual((await pool.query(`SELECT job_id, user_id, kind, payload_json::jsonb AS payload FROM catalog_jobs
      WHERE operation_id = $1`, [op.operationId])).rows, [
      { job_id: `job-reconcile-${op.operationId}-m0`, user_id: lib.userId, kind: 'TRANSFER_RECONCILE', payload: { partKey: 'm0' } },
    ]);
  });
});

test('informe REJECTED → nuevo ticket con el mismo random_id → recibo → commit (un mensaje)', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1500, 6);
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Retry' } } });
    const t1 = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    m.browserClient.script({ type: 'flood', seconds: 3 });
    await assert.rejects(browserSend(m, t1, master));
    const rep = await m.direct.reportSend({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, outcome: 'REJECTED', code: 'FLOOD_WAIT_3', retryAfterMs: 3000 });
    assert.equal(rep.retry, 'SAME_IDENTITY'); assert.equal(rep.retryAfterMs, 3000);
    const replay = await m.direct.reportSend({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, outcome: 'REJECTED' }); assert.equal(replay.replay, true);
    const t2 = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    assert.equal(t2.randomId, t1.randomId, 'misma identidad'); assert.equal(t2.attempt, t1.attempt + 1);
    const sent = await browserSend(m, t2, master);
    await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t2.attempt, receipt: receiptOf(sent, master) });
    await drain(m.worker, pool, lib, { kinds: ['TRANSFER_VERIFY'] });
    assert.equal((await m.ops.commitOperation({ ...hdrOf(lib), operationId: op.operationId })).status, 200);
    assert.equal(m.server.messages().length, 1);
    assert.deepEqual((await capRows(pool, lib, op.operationId, 'm0')).map((x) => `${x.status}/${x.outcome}`), ['FAILED/REJECTED', 'CONSUMED/SENT']);
  });
});

test('subida abandonada: con cada intento informado sin efecto se puede descartar (CANCELED, plaza devuelta); con un ticket sin informe no (RECONCILE, C7.8) y el barrido no la toca', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1500, 7);
    const mk = (name) => m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name } } });
    const pending = async () => (await pool.query('SELECT pending_count::int AS n FROM catalog_libraries WHERE user_id = $1', [lib.userId])).rows[0].n;
    const get = async (op) => m.ops.getOperation({ userId: lib.userId, operationId: op.operationId });
    const rejected = await mk('Rejected'); const open = await mk('Open');
    for (let i = 0; i < 2; i++) {
      const t = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: rejected.operationId, partKey: 'm0' });
      await m.direct.reportSend({ ...hdrOf(lib), operationId: rejected.operationId, partKey: 'm0', attempt: t.attempt, outcome: 'REJECTED', code: 'FLOOD_WAIT_3', retryAfterMs: 3000 });
    }
    await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: open.operationId, partKey: 'm0' });
    assert.deepEqual([(await get(rejected)).discardable, (await get(open)).discardable, await pending()], [true, false, 2]);
    await pool.query("UPDATE catalog_reservations SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND operation_id = $2", [lib.userId, open.operationId]);
    assert.deepEqual(await m.ops.expireAbandoned({ limit: 10 }), { expired: 0, skipped: 0, failed: 0 });
    const c1 = await m.ops.cancelOperation({ ...hdrOf(lib), operationId: rejected.operationId });
    assert.deepEqual([c1.status, c1.reservation.state, await pending()], ['CANCELED', 'RELEASED', 1]);
    const c2 = await m.ops.cancelOperation({ ...hdrOf(lib), operationId: open.operationId });
    assert.deepEqual([c2.status, c2.reservation.state, await pending()], ['RECONCILE', 'HELD', 1]);
    assert.equal(m.server.messages().length, 0);
  });
});

test('subida larga: con la reserva vencida, la parte que se está enviando (ticket vivo) no se barre y el commit confirma (cuota re-comprobada); la que solo tuvo fallos informados sí se barre', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1500, 8);
    const mk = (name) => m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name } } });
    const long = await mk('Long'); const gaveUp = await mk('Gave up');
    const t = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: long.operationId, partKey: 'm0' }); // bytes en camino
    const f = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: gaveUp.operationId, partKey: 'm0' });
    await m.direct.reportSend({ ...hdrOf(lib), operationId: gaveUp.operationId, partKey: 'm0', attempt: f.attempt, outcome: 'UPLOAD_FAILED', code: 'DIRECT_UNAVAILABLE', retryAfterMs: 5000 });
    await pool.query("UPDATE catalog_reservations SET expires_at = now() - interval '1 second' WHERE user_id = $1", [lib.userId]);
    assert.deepEqual(await m.ops.expireAbandoned({ limit: 10 }), { expired: 1, skipped: 0, failed: 0 });
    assert.deepEqual([(await m.ops.getOperation({ userId: lib.userId, operationId: gaveUp.operationId })).status, (await m.ops.getOperation({ userId: lib.userId, operationId: long.operationId })).status], ['CANCELED', 'TRANSFERRING']);
    const sent = await browserSend(m, t, master);
    await m.direct.submitReceipt({ ...hdrOf(lib), operationId: long.operationId, partKey: 'm0', attempt: t.attempt, receipt: receiptOf(sent, master) });
    await drain(m.worker, pool, lib, { kinds: ['TRANSFER_VERIFY'] });
    const c = await m.ops.commitOperation({ ...hdrOf(lib), operationId: long.operationId });
    assert.deepEqual([c.status, c.operation.reservation.state], [200, 'CONSUMED']);
    assert.equal(m.server.messages().length, 1, 'un solo envío');
  });
});

// Envejece una operación y las sesiones de su dueño, como si todo hubiera pasado `hours` horas antes.
async function age(pool, lib, operationId, hours) {
  await pool.query('ALTER TABLE catalog_transfer_operations DISABLE TRIGGER catalog_transfer_operations_transition');
  const back = `- interval '${hours} hours'`;
  await pool.query(`UPDATE catalog_transfer_operations SET updated_at = updated_at ${back} WHERE operation_id = $1`, [operationId]);
  await pool.query('ALTER TABLE catalog_transfer_operations ENABLE TRIGGER catalog_transfer_operations_transition');
  await pool.query(`UPDATE catalog_operation_parts SET dispatched_at = dispatched_at ${back} WHERE operation_id = $1`, [operationId]);
  await pool.query(`UPDATE catalog_transfer_capabilities SET redeemed_at = redeemed_at ${back}, resolved_at = resolved_at ${back} WHERE operation_id = $1`, [operationId]);
  await pool.query(`UPDATE direct_session_leases SET created_at = created_at ${back}, bound_at = bound_at ${back}, expires_at = expires_at ${back} WHERE user_id = $1`, [lib.userId]);
  await pool.query(`UPDATE catalog_reservations SET expires_at = now() - interval '1 second' WHERE operation_id = $1`, [operationId]);
}
const sweeps = async (m, expired) => assert.deepEqual(await m.ops.expireAbandoned({ limit: 10 }), { expired, skipped: 0, failed: 0 });
// El proveedor de producción no permite buscar: el worker cierra lo cancelado sin saber si llegó.
const blindWorker = (m) => createCatalogWorker({ pool: m.pool, operations: m.ops, owner: 'blind', options: { renewEveryMs: 100_000 },
  transport: { ...m.gateway, async searchByRandomId() { throw Object.assign(new Error('no search'), { code: 'SEARCH_UNSUPPORTED', transient: false }); } } });

test('pestaña cerrada durante el envío: pasado el plazo sin señal de vida termina, devuelve plaza y nombre, no reenvía y anota el recibo que llegue tarde', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1500, 7);
    const mk = (intent) => m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { parts: [part('m0', master, 'MASTER', 'MASTER')], ...intent } });
    const get = async (op) => m.ops.getOperation({ userId: lib.userId, operationId: op.operationId });
    const op = await mk({ kind: 'IMPORT', metadata: { name: 'Closed' } });
    const t = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    const sent = await browserSend(m, t, master); // llegó, pero la pestaña se cerró antes de contarlo
    await age(pool, lib, op.operationId, 1);
    await sweeps(m, 0);
    await age(pool, lib, op.operationId, 2);
    lib.session = await openSession(m, lib.userId, webOf('later')); // volver a abrir la aplicación no la da por viva
    await sweeps(m, 1);
    assert.equal((await get(op)).status, 'RECONCILE');
    await sweeps(m, 0);
    await drain(blindWorker(m), pool, lib);
    const ended = await get(op);
    assert.deepEqual([ended.status, ended.reservation.state, ended.parts[0].dispatchState], ['CANCELED', 'RELEASED', 'DISPATCHED']);
    assert.equal((await pool.query('SELECT pending_count::int AS n FROM catalog_libraries WHERE user_id = $1', [lib.userId])).rows[0].n, 0);
    // el recibo llega cuando ya terminó: no la reabre, pero el mensaje queda anotado y comprobado
    await rejects(m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, receipt: receiptOf(sent, master) }), 'OPERATION_TRANSITION_INVALID');
    await drain(blindWorker(m), pool, lib);
    const noted = await partRow(pool, lib, op.operationId, 'm0');
    assert.deepEqual([(await get(op)).status, noted.dispatch_state, noted.msg], ['CANCELED', 'VERIFIED', String(sent.messageId)]);
    assert.equal(m.server.messages().length, 1, 'un solo envío');

    // un reemplazo así impedía purgar su beat
    const again = await mk({ kind: 'IMPORT', metadata: { name: 'Closed' } });
    await sendPartDirect(m, lib, again.operationId, 'm0', master);
    await drain(m.worker, pool, lib);
    const { beatId } = await get(again);
    const replace = await mk({ kind: 'REPLACE', beatId, expectedVersion: '1' });
    await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: replace.operationId, partKey: 'm0' });
    const neverSent = await mk({ kind: 'REPLACE', beatId, expectedVersion: '1' });
    await age(pool, lib, replace.operationId, 3); await age(pool, lib, neverSent.operationId, 0);
    await sweeps(m, 1);
    await age(pool, lib, neverSent.operationId, 3);
    await sweeps(m, 1);
    await drain(blindWorker(m), pool, lib);
    assert.deepEqual([(await get(replace)).status, (await get(neverSent)).status], ['CANCELED', 'CANCELED']);
  });
});

test('una subida larga y viva no se toca: mientras su sesión renueve la clave, también tras un relevo de bot; un envío que su pestaña ya dio por incierto no espera a que se cierre', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1500, 8);
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Long' } } });
    const session = await tk(m, lib);
    const t = await m.direct.issueSendTicket({ ...session, operationId: op.operationId, partKey: 'm0' });
    await age(pool, lib, op.operationId, 9);
    const alive = (sessionId) => pool.query("UPDATE direct_session_leases SET expires_at = now() + interval '9 minutes' WHERE session_id = $1", [sessionId]);
    await alive(session.sessionId); // la renovación alarga el mismo arriendo
    await sweeps(m, 0);
    // relevo: el arriendo viejo ya no se renueva; sigue el que lo sustituye
    await pool.query("UPDATE direct_session_leases SET status = 'REPLACED', expires_at = now() - interval '5 hours' WHERE session_id = $1", [session.sessionId]);
    const next = await openSession(m, lib.userId, webOf(lib.userId));
    await pool.query('UPDATE direct_session_leases SET replaces = $2 WHERE session_id = $1', [next.sessionId, session.sessionId]);
    await sweeps(m, 0);
    const sent = await browserSend(m, t, master);
    await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, receipt: receiptOf(sent, master) });
    await age(pool, lib, op.operationId, 9);
    await sweeps(m, 0); // con el recibo ya depende del worker, no de la pestaña
    await drain(m.worker, pool, lib);
    assert.equal((await m.ops.getOperation({ userId: lib.userId, operationId: op.operationId })).status, 'COMMITTED');

    // Un recibo que costó guardar deja su ticket UNCERTAIN, pero su parte ya no lo está: la otra puede seguir enviándose durante horas.
    lib.session = await openSession(m, lib.userId, webOf('two'));
    const two = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', metadata: { name: 'Two' },
      parts: [part('m0', master, 'MASTER', 'MASTER'), part('p0', Buffer.alloc(900, 6), 'PROJECT', 'PROJECT')] } });
    await sendPartDirect(m, lib, two.operationId, 'm0', master);
    await pool.query("UPDATE catalog_transfer_capabilities SET outcome = 'UNCERTAIN', last_error = 'RECEIPT_PERSIST_FAILED' WHERE operation_id = $1", [two.operationId]);
    await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: two.operationId, partKey: 'p0' });
    await age(pool, lib, two.operationId, 3);
    await alive(lib.session.sessionId);
    await sweeps(m, 0);
    await m.ops.cancelOperation({ ...hdrOf(lib), operationId: two.operationId });

    lib.session = await openSession(m, lib.userId, webOf('uncertain'));
    const lost = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Lost' } } });
    const u = await m.direct.issueSendTicket({ ...lib.session, ...hdrOf(lib), operationId: lost.operationId, partKey: 'm0' });
    await m.direct.reportSend({ ...hdrOf(lib), operationId: lost.operationId, partKey: 'm0', attempt: u.attempt, outcome: 'UNCERTAIN', code: 'ETIMEDOUT' });
    await sweeps(m, 0);
    await age(pool, lib, lost.operationId, 3);
    await alive(lib.session.sessionId);
    await sweeps(m, 1);
  });
});

test('respuesta perdida (el mensaje SÍ existe): UNCERTAIN → sin reenvío → la reconciliación NO adopta sola y queda para revisión', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(2200, 9);
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Lost' } } });
    const t1 = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    m.browserClient.script({ type: 'loseResponse' });
    await assert.rejects(browserSend(m, t1, master)); // el efecto ocurrió en Telegram, el navegador no lo sabe
    assert.equal(m.server.messages().length, 1);
    const rep = await m.direct.reportSend({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, outcome: 'UNCERTAIN', code: 'ETIMEDOUT' });
    assert.equal(rep.state, 'UNCERTAIN'); assert.equal(rep.resend, 'BLOCKED'); assert.equal(rep.reconcile, true);
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' }), 'PART_UNCERTAIN');
    await drain(m.worker, pool, lib);
    // contrato vigente: una sola coincidencia por búsqueda no prueba unicidad → revisión; nada adoptado, reenviado ni borrado
    const p = await partRow(pool, lib, op.operationId, 'm0'); assert.equal(p.dispatch_state, 'DISPATCHED'); assert.equal(p.msg, null);
    const job = (await pool.query("SELECT state, last_error FROM catalog_jobs WHERE user_id = $1 AND kind = 'TRANSFER_RECONCILE'", [lib.userId])).rows[0];
    assert.match(String(job.last_error || job.state), /RECONCILE_REVIEW_REQUIRED|BLOCKED|FAILED|DEAD/i);
    assert.equal(m.server.messages().length, 1, 'ni reenvío ni borrado');
    assert.equal(m.server.counters().deletes, 0);
  });
});

test('confirmaciones tardías contradictorias: la primera recibida se verifica y gana; un duplicado posterior se rechaza y queda huérfano sin referencia', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(2200, 8);
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Late' } } });
    const t1 = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    const first = await browserSend(m, t1, master);
    // un segundo envío duplicado (otra identidad: p. ej. un cliente que reintentó fuera de la ventana de deduplicación de Telegram)
    const dup = await browserSend(m, { ...t1, randomId: g.newRandomId() }, master, { client: m.server.session({ selfId: '20' }) });
    assert.notEqual(first.messageId, dup.messageId);
    await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, receipt: receiptOf(first, master) });
    await rejects(m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, receipt: receiptOf(dup, master) }), 'RECEIPT_CONFLICT');
    const adopted = (await partRow(pool, lib, op.operationId, 'm0')).msg; assert.equal(adopted, String(first.messageId));
    // el mismo recibo repetido es idempotente
    const again = await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, receipt: receiptOf(first, master) }); assert.equal(again.replay, true);
    await drain(m.worker, pool, lib, { kinds: ['TRANSFER_VERIFY'] });
    assert.equal((await m.ops.commitOperation({ ...hdrOf(lib), operationId: op.operationId })).status, 200);
    const refs = (await pool.query("SELECT o.message_id::text AS msg FROM catalog_part_locations l JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id WHERE l.user_id = $1 AND l.location = 'PRIMARY'", [lib.userId])).rows;
    assert.deepEqual(refs.map((r) => r.msg), [String(first.messageId)], 'PostgreSQL conserva UNA referencia activa');
    assert.equal(m.server.messages().length, 2, 'el duplicado queda huérfano en Telegram (aceptado por el propietario), nunca referenciado');
    // el recibo tardío tras el commit tampoco puede cambiar nada
    await rejects(m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t1.attempt, receipt: receiptOf(dup, master) }), 'RECEIPT_CONFLICT');
  });
});

test('recibo que apunta a OTRO mensaje del mismo bot, chat y tamaño (sin el marcador de esta parte): la verificación del proveedor lo rechaza', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1800, 3);
    const op1 = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'One' } } });
    const op2 = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Two' } } });
    const a = await sendPartDirect(m, lib, op1.operationId, 'm0', master);
    const t2 = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op2.operationId, partKey: 'm0' });
    // la segunda operación presenta el mensaje de la primera (mismo tamaño, mismo remitente, mismo chat)
    await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op2.operationId, partKey: 'm0', attempt: t2.attempt, receipt: receiptOf(a.sent, master) });
    await drain(m.worker, pool, lib, { kinds: ['TRANSFER_VERIFY'] });
    assert.equal((await partRow(pool, lib, op1.operationId, 'm0')).dispatch_state, 'VERIFIED');
    assert.notEqual((await partRow(pool, lib, op2.operationId, 'm0')).dispatch_state, 'VERIFIED', 'no se confirma con un mensaje ajeno a la parte');
    await rejects(m.ops.commitOperation({ ...hdrOf(lib), operationId: op2.operationId }).then((r) => { if (r.status === 200) return r; throw Object.assign(new Error('not committed'), { code: 'NOT_COMMITTED' }); }), 'NOT_COMMITTED');
  });
});

test('recibo cuyo tamaño no coincide / operación cerrada: rechazado; el ticket queda abierto y bloquea otro envío (RECONCILE)', async () => {
  await withDb(async (pool) => {
    const lib = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(1300, 4);
    const op = await m.ops.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Bad' } } });
    const t = await m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' });
    const sent = await browserSend(m, t, master);
    await rejects(m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, receipt: { ...receiptOf(sent, master), size: 7 } }), 'RECEIPT_CONFLICT');
    await rejects(m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, receipt: { ...receiptOf(sent, master), chatId: '-100999' } }), 'RECEIPT_CONFLICT');
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' }), 'PART_UNCERTAIN');
    // el recibo correcto sigue siendo posible y el ticket se cierra
    await m.direct.submitReceipt({ ...hdrOf(lib), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, receipt: receiptOf(sent, master) });
    assert.equal((await partRow(pool, lib, op.operationId, 'm0')).dispatch_state, 'RECEIPT');
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, lib)), operationId: op.operationId, partKey: 'm0' }), 'PART_STATE_CONFLICT');
  });
});

test('aislamiento: otro usuario no obtiene ticket, informe ni recibo; PROJECT exige Access (plan) antes del ticket; informes inválidos se rechazan', async () => {
  await withDb(async (pool) => {
    const A = await nativeLibrary(pool); const B = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.alloc(900, 2);
    const op = await m.ops.createOperation({ ...hdrOf(A), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER'), { ...part('p0', Buffer.alloc(300, 1), 'PROJECT', 'PROJECT') }], metadata: { name: 'Mine' } } });
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, B)), operationId: op.operationId, partKey: 'm0' }), 'NOT_FOUND');
    const t = await m.direct.issueSendTicket({ ...(await tk(m, A)), operationId: op.operationId, partKey: 'm0' });
    await rejects(m.direct.reportSend({ ...hdrOf(B), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, outcome: 'REJECTED' }), 'NOT_FOUND');
    const sent = await browserSend(m, t, master);
    await rejects(m.direct.submitReceipt({ ...hdrOf(B), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, receipt: receiptOf(sent, master) }), 'NOT_FOUND');
    await rejects(m.direct.reportSend({ ...hdrOf(A), operationId: op.operationId, partKey: 'm0', attempt: t.attempt, outcome: 'SENT' }), 'INPUT_INVALID');
    await rejects(m.direct.reportSend({ ...hdrOf(A), operationId: op.operationId, partKey: 'm0', attempt: 0, outcome: 'REJECTED' }), 'INPUT_INVALID');
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, A)), operationId: op.operationId, partKey: 'p0' }), 'PROJECT_ACCESS_UNAVAILABLE'); // PROJECT va por Direct B, pero sin resolver de Access (plan) no se emite ticket
    await rejects(m.direct.issueSendTicket({ ...(await tk(m, A)), epoch: '999', operationId: op.operationId, partKey: 'm0' }), 'CATALOG_EPOCH_STALE');
  });
});

test('sesión: un arriendo por sesión en el bot menos ocupado, cajones en lugar del chat de la biblioteca, sin credenciales permanentes, ventana acotada; sin cajones → DRAWERS_NOT_READY', async () => {
  await withDb(async (pool) => {
    await seedDrawerBots(pool, ['Bot21']);
    const A = await nativeLibrary(pool); const B = await nativeLibrary(pool); const m = modules(pool);
    const webA = webOf('A'); const webB = webOf('B');
    const boot = await m.direct.startSession({ userId: A.userId, webSessionHash: webA });
    noSecrets(boot);
    assert.match(boot.session_id, /^ds-[0-9a-f-]{36}$/);
    assert.deepEqual([boot.temp_auth_required, boot.lease_state, boot.transport_id, boot.temp_auth.expected_bot_id, boot.protocol, boot.handover], [true, 'RESERVED', 'Bot20', '20', 'catalog-v1-direct', undefined]);
    assert.deepEqual(boot.drawers, [{ chatId: DRAWER_CHAT, writable: true }]);
    assert.deepEqual(boot.catalog, { authority_era: A.era, authority_epoch: A.epoch });
    // otra sesión (otro usuario) toma el bot menos ocupado; los cajones no separan usuarios
    const other = await m.direct.startSession({ userId: B.userId, webSessionHash: webB });
    noSecrets(other);
    assert.deepEqual([other.transport_id, other.temp_auth.expected_bot_id, other.temp_auth.dc_id, other.drawers], ['Bot21', '21', 4, boot.drawers]);
    // vínculo: el mismo arriendo pasa a ACTIVE con la caducidad de la clave temporal
    const exp = Math.floor(Date.now() / 1000) + 600;
    const bound = await m.direct.startSession({ userId: A.userId, webSessionHash: webA, sessionId: boot.session_id, tempAuthMetadata: { expiresAt: exp, msgId: {}, nonce: {}, tempAuthKeyId: {}, tempSessionId: {} } });
    noSecrets(bound);
    assert.deepEqual([bound.session_id, bound.transport_id, bound.lease_state, bound.temp_auth_required, bound.temp_auth.expires_at, Boolean(bound.temp_auth.binding)], [boot.session_id, 'Bot20', 'ACTIVE', false, exp, true]);
    const row = (await pool.query('SELECT status, bot_id, user_id, expires_at FROM direct_session_leases WHERE session_id = $1', [boot.session_id])).rows[0];
    assert.deepEqual([row.status, row.bot_id, row.user_id, row.expires_at.getTime()], ['ACTIVE', 'Bot20', A.userId, exp * 1000]);
    for (const e of [Math.floor(Date.now() / 1000) + 5, Math.floor(Date.now() / 1000) + 3600]) await rejects(m.direct.startSession({ userId: A.userId, webSessionHash: webA, sessionId: boot.session_id, tempAuthMetadata: { expiresAt: e } }), 'INPUT_INVALID');
    // el arriendo es de (usuario, sesión web): ni otro usuario ni otra sesión del mismo usuario lo vinculan, renuevan o sueltan
    await rejects(m.direct.startSession({ userId: B.userId, webSessionHash: webB, sessionId: boot.session_id, tempAuthMetadata: { expiresAt: exp } }), 'SESSION_LEASE_INVALID');
    await rejects(m.direct.startSession({ userId: A.userId, webSessionHash: webOf('A2'), sessionId: boot.session_id }), 'SESSION_LEASE_INVALID');
    assert.deepEqual(await m.direct.stopSession({ userId: B.userId, webSessionHash: webB, sessionId: boot.session_id }), { released: false });
    // renovación con el bot elegible: el mismo arriendo y el mismo bot, sin relevo
    const renewed = await m.direct.startSession({ userId: A.userId, webSessionHash: webA, sessionId: boot.session_id });
    noSecrets(renewed);
    assert.deepEqual([renewed.session_id, renewed.transport_id, renewed.lease_state, renewed.handover], [boot.session_id, 'Bot20', 'ACTIVE', undefined]);
    assert.ok(m.calls.every((c) => !('chatId' in c)), 'la fuente de sesión no recibe ningún chat: solo el bot y el arriendo');
    assert.deepEqual(m.calls.map((c) => c.sessionId), [boot.session_id, other.session_id, boot.session_id, boot.session_id]);
    // cerrar la sesión suelta el arriendo: ya no admite tickets ni renovación
    assert.deepEqual(await m.direct.stopSession({ userId: A.userId, webSessionHash: webA, sessionId: boot.session_id }), { released: true });
    await rejects(m.direct.startSession({ userId: A.userId, webSessionHash: webA, sessionId: boot.session_id }), 'SESSION_LEASE_INVALID');
    // usuario sin biblioteca nativa: fail-closed
    await pool.query("INSERT INTO users(id, email) VALUES ('nolib', 'n@fake.invalid')");
    await assert.rejects(m.direct.startSession({ userId: 'nolib', webSessionHash: webOf('nolib') }));
    // sin familia de cajones no hay sesión ni operación nueva (503, sin un chat de respaldo)
    await pool.query("UPDATE transport_drawer_families SET state = 'RETIRED'");
    await assert.rejects(m.direct.startSession({ userId: A.userId, webSessionHash: webA }), (e) => e.code === 'DRAWERS_NOT_READY' && e.status === 503 && e.detail.reason === 'NO_FAMILY');
    await assert.rejects(m.ops.createOperation({ ...hdrOf(A), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', Buffer.alloc(100, 1), 'MASTER', 'MASTER')], metadata: { name: 'Closed' } } }),
      (e) => e.code === 'DRAWERS_NOT_READY' && e.status === 503);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM direct_session_leases')).rows[0].n, 2, 'ningún arriendo nuevo');
  });
});

// Cada carga de la Gallery reserva y vincula un arriendo que vive lo que su clave temporal (10 min).
// La Web lo suelta al salir de la página (pagehide → /direct/session/stop); si no llegara ese aviso, el tope por usuario es lo que se ve.
test('recargas: ocho cargas que no sueltan su arriendo agotan el tope del usuario (429); soltándolo al salir, cada recarga abre sesión y sigue enviando', async () => {
  await withDb(async (pool) => {
    const A = await nativeLibrary(pool); const B = await nativeLibrary(pool); const m = modules(pool);
    const web = webOf('A');
    const load = async () => (await openSession(m, A.userId, web)).sessionId;
    const live = async (userId) => (await pool.query("SELECT count(*)::int AS n FROM direct_session_leases WHERE user_id = $1 AND status IN ('RESERVED', 'ACTIVE') AND expires_at > now()", [userId])).rows[0].n;
    // el fallo: la misma pestaña recargada ocho veces sin avisar deja ocho arriendos ACTIVE; la novena carga no abre sesión
    const leaked = [];
    for (let i = 0; i < USER_LEASES_MAX; i++) leaked.push(await load());
    assert.equal(new Set(leaked).size, USER_LEASES_MAX, 'un arriendo vinculado nunca se reutiliza en la carga siguiente');
    await assert.rejects(m.direct.startSession({ userId: A.userId, webSessionHash: web }), (e) => e.code === 'SESSION_LEASE_LIMIT' && e.status === 429 && e.detail.reason === 'USER_CAP');
    assert.equal(await live(A.userId), USER_LEASES_MAX);
    await openSession(m, B.userId, webOf('B')); // otra cuenta no se ve afectada
    // el arreglo: al salir, cada página suelta el suyo (también una reserva aún sin vincular); el tope vuelve a medir pestañas abiertas
    for (const sessionId of leaked) assert.deepEqual(await m.direct.stopSession({ userId: A.userId, webSessionHash: web, sessionId }), { released: true });
    assert.equal(await live(A.userId), 0);
    for (let i = 0; i < USER_LEASES_MAX + 4; i++) {
      const sessionId = i % 2 ? await load() : (await m.direct.startSession({ userId: A.userId, webSessionHash: web })).session_id;
      assert.equal(await live(A.userId), 1);
      assert.deepEqual(await m.direct.stopSession({ userId: A.userId, webSessionHash: web, sessionId }), { released: true });
    }
    assert.equal(await live(A.userId), 0);
    // un aviso repetido o tardío no toca nada, y la sesión abierta después sirve para enviar
    assert.deepEqual(await m.direct.stopSession({ userId: A.userId, webSessionHash: web, sessionId: leaked[0] }), { released: false });
    A.session = await openSession(m, A.userId, web);
    const master = Buffer.alloc(2048, 5);
    const op = await m.ops.createOperation({ ...hdrOf(A), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Tras recargar' } } });
    assert.equal((await sendPartDirect(m, A, op.operationId, 'm0', master)).t.botId, 'Bot20');
  });
});

test('ticket (C7.8): ata la parte al bot del arriendo ACTIVE de la sesión; tras un fallo sin efecto, el relevo de bot da remitente y random_id nuevos; una parte que pudo enviarse queda fijada (PART_SENDER_PINNED)', async () => {
  await withDb(async (pool) => {
    await seedDrawerBots(pool, ['Bot21']);
    const lib = await nativeLibrary(pool); const B = await nativeLibrary(pool); const m = modules(pool);
    // operaciones sin atar: el remitente lo fija el ticket
    const raw = withTestKeys(operations.createCatalogOperations({ pool, authority: m.a, resolveAccess: async () => ({ maxBeats: null }), drawers: testDrawers(), fileKeys: testFileKeys() }), { bindTo: null });
    const mk = (name) => raw.createOperation({ ...hdrOf(lib), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', Buffer.alloc(1500, name.length), 'MASTER', 'MASTER')], metadata: { name } } });
    const op1 = await mk('Bind'); const op2 = await mk('Pinned');
    const senderOf = async (op) => (await pool.query("SELECT sender_id, random_id FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2 AND part_key = 'm0'", [lib.userId, op.operationId])).rows[0];
    assert.equal((await senderOf(op1)).sender_id, 'UNBOUND');
    const w1 = webOf('w1');
    const s1 = await m.direct.startSession({ userId: lib.userId, webSessionHash: w1 });
    assert.equal(s1.transport_id, 'Bot20');
    const ticket = (session, op) => m.direct.issueSendTicket({ ...hdrOf(lib), ...session, operationId: op.operationId, partKey: 'm0' });
    // un arriendo RESERVED (sin clave vinculada) no emite tickets y no deja rastro
    await rejects(ticket({ webSessionHash: w1, sessionId: s1.session_id }, op1), 'SESSION_LEASE_INVALID');
    assert.deepEqual([(await senderOf(op1)).sender_id, (await capRows(pool, lib, op1.operationId, 'm0')).length], ['UNBOUND', 0]);
    await m.direct.startSession({ userId: lib.userId, webSessionHash: w1, sessionId: s1.session_id, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
    const S1 = { webSessionHash: w1, sessionId: s1.session_id };
    const t1 = await ticket(S1, op1);
    noSecrets(t1);
    assert.deepEqual([t1.botId, t1.sessionId, t1.chatId, t1.size, t1.plainSize, t1.level], ['Bot20', s1.session_id, DRAWER_CHAT, 1500, 1484, 'CLIENT']);
    assert.deepEqual(await senderOf(op1), { sender_id: 'Bot20', random_id: t1.randomId }, 'identidad persistida antes de devolver el ticket');
    await m.direct.reportSend({ ...hdrOf(lib), operationId: op1.operationId, partKey: 'm0', attempt: t1.attempt, outcome: 'UPLOAD_FAILED', code: 'DIRECT_UNAVAILABLE' });
    // cerrado el intento sin efecto, otra sesión web del mismo usuario no usa este arriendo (PART_UNCERTAIN se comprueba antes que el arriendo)
    await rejects(ticket({ webSessionHash: webOf('w2'), sessionId: s1.session_id }, op1), 'SESSION_LEASE_INVALID');
    // op2: despachada por Bot21 sin ticket (como el gateway): pudo llegar al proveedor
    await raw.bindSender({ ...hdrOf(lib), operationId: op2.operationId, partKey: 'm0', senderId: 'Bot21' });
    await raw.markDispatched({ ...hdrOf(lib), operationId: op2.operationId, partKey: 'm0' });
    const pinned = await senderOf(op2);
    // Bot21 más ocupado que Bot20; aun así el arriendo nuevo prefiere el bot de la parte que pudo enviarse
    for (let i = 0; i < 2; i++) await m.drawers.reserveLease({ userId: B.userId, webSessionHash: webOf(`B${i}`), preferBotId: 'Bot21' });
    const w3 = webOf('w3');
    const s3 = await m.direct.startSession({ userId: lib.userId, webSessionHash: w3 });
    assert.equal(s3.transport_id, 'Bot21', 'preferBotId de la parte pendiente');
    // con el arriendo de Bot20, esa parte no cambia de bot: 409 sin capacidad nueva ni cambio de identidad
    await assert.rejects(ticket(S1, op2), (e) => e.code === 'PART_SENDER_PINNED' && e.status === 409 && e.detail.botId === 'Bot21');
    assert.deepEqual([await senderOf(op2), (await capRows(pool, lib, op2.operationId, 'm0')).length], [pinned, 0]);
    await m.direct.startSession({ userId: lib.userId, webSessionHash: w3, sessionId: s3.session_id, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
    const t3 = await ticket({ webSessionHash: w3, sessionId: s3.session_id }, op2);
    assert.deepEqual([t3.botId, t3.randomId], ['Bot21', pinned.random_id], 'el mismo bot conserva la identidad');
    // relevo: Bot20 deja de ser miembro del cajón → su arriendo no emite tickets; la renovación da otro bot y la parte (sin efecto) cambia de remitente
    await pool.query("UPDATE transport_drawer_members SET state = 'MISSING', missing_since = now() WHERE bot_id = 'Bot20'");
    await rejects(ticket(S1, op1), 'SESSION_LEASE_INVALID');
    const h = await m.direct.startSession({ userId: lib.userId, webSessionHash: w1, sessionId: s1.session_id });
    noSecrets(h);
    assert.deepEqual([h.transport_id, h.lease_state, h.handover], ['Bot21', 'RESERVED', { replaces: s1.session_id, session_id: h.session_id, expected_bot_id: '21', dc_id: 4 }]);
    await m.direct.startSession({ userId: lib.userId, webSessionHash: w1, sessionId: h.session_id, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
    const t2 = await ticket({ webSessionHash: w1, sessionId: h.session_id }, op1);
    assert.equal(t2.botId, 'Bot21'); assert.notEqual(t2.randomId, t1.randomId, 'otro bot, otra identidad: la parte nunca llegó al proveedor');
    assert.deepEqual(await senderOf(op1), { sender_id: 'Bot21', random_id: t2.randomId });
    assert.deepEqual((await capRows(pool, lib, op1.operationId, 'm0')).map((x) => `${x.status}/${x.outcome}`), ['FAILED/UPLOAD_FAILED', 'REDEEMED/null']);
    assert.equal(m.server.messages().length, 0, 'ningún envío');
  });
});

test('lectura directa: el acceso entrega la referencia chat/message_id (sin concesiones de bytes ni URLs); el hash de los bytes recibidos sube la ubicación a BYTES', async () => {
  const { createCatalogMedia } = require('../../catalog/media.js');
  await withDb(async (pool) => {
    const A = await nativeLibrary(pool); const B = await nativeLibrary(pool); const m = modules(pool); const master = Buffer.from(crypto.randomBytes(3000));
    const op = await m.ops.createOperation({ ...hdrOf(A), idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', master, 'MASTER', 'MASTER')], metadata: { name: 'Read' } } });
    const s = await sendPartDirect(m, A, op.operationId, 'm0', master);
    await drain(m.worker, pool, A, { kinds: ['TRANSFER_VERIFY'] });
    assert.equal((await m.ops.commitOperation({ ...hdrOf(A), operationId: op.operationId })).status, 200);
    const beat = (await m.q.listBeats({ userId: A.userId, limit: 5 })).items[0];
    const fileId = (await pool.query("SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND slot_key = 'MASTER'", [A.userId])).rows[0].file_id; assert.ok(beat && fileId);
    const a = auth(pool);
    const mediaOn = createCatalogMedia({ pool, authority: a, fileKeys: testFileKeys() });
    const acc = await mediaOn.issueAccess({ userId: A.userId, fileId });
    assert.equal(JSON.stringify(acc).includes('/media/'), false, 'sin URL de medios'); assert.equal(acc.encryption.parts[0].token, undefined, 'sin token de bytes');
    const p0 = acc.encryption.parts[0]; assert.deepEqual([p0.chatId, p0.messageId], [DRAWER_CHAT, s.sent.messageId]); assert.equal(p0.bytesVerified, false); assert.equal(p0.cipherSha256, sha(master));
    // el «navegador» descarga de Telegram con su propia sesión y calcula el hash de lo recibido
    const dl = []; const msg = (await m.browserClient.invoke(g.buildGetMessages(sdk, { peer: peerOf(p0.chatId), messageId: p0.messageId, channel: true }))).messages[0];
    for await (const c of m.browserClient.iterDownload({ file: msg.media, offset: 0, limit: null, requestSize: 1024 })) dl.push(Buffer.from(c));
    const got = Buffer.concat(dl); assert.equal(sha(got), p0.cipherSha256);
    assert.equal(m.server.counters().downloadBytes, master.length, 'solo el «navegador» leyó los bytes; el servidor no descargó nada');
    // discrepancia: 409 y ningún cambio de nivel
    await rejects(mediaOn.confirmBytes({ userId: A.userId, fileId, partIndex: 0, sha256: sha(Buffer.from('otro')), size: master.length }), 'BYTES_MISMATCH');
    await rejects(mediaOn.confirmBytes({ userId: A.userId, fileId, partIndex: 0, sha256: sha(master), size: master.length + 1 }), 'BYTES_MISMATCH');
    assert.equal((await mediaOn.issueAccess({ userId: A.userId, fileId })).encryption.parts[0].bytesVerified, false);
    // otro usuario no puede atestiguar ni leer la parte
    await rejects(mediaOn.confirmBytes({ userId: B.userId, fileId, partIndex: 0, sha256: sha(master), size: master.length }), 'LIBRARY_NOT_PROVISIONED').catch(async () => rejects(mediaOn.confirmBytes({ userId: B.userId, fileId, partIndex: 0, sha256: sha(master), size: master.length }), 'NOT_FOUND'));
    const ok = await mediaOn.confirmBytes({ userId: A.userId, fileId, partIndex: 0, sha256: sha(got), size: got.length }); assert.equal(ok.level, 'BYTES');
    assert.equal((await mediaOn.confirmBytes({ userId: A.userId, fileId, partIndex: 0, sha256: sha(got), size: got.length })).replay, true);
    const after = await mediaOn.issueAccess({ userId: A.userId, fileId }); assert.equal(after.encryption.parts[0].bytesVerified, true);
    // el gateway del servidor sigue sirviendo (respaldo)
    assert.equal(mediaOn.stream, undefined, 'el Cloud no transmite bytes: no existe stream de medios');
  });
});
