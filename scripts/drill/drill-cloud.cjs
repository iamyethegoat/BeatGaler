'use strict';
// Simulacro de predespliegue: UN proceso Cloud (versión anterior o nueva) sobre una base bgct_drill_* del laboratorio.
// Lo lanza scripts/drill/predeploy-drill.cjs con fork + IPC y las precargas de prueba del árbol nuevo
// (catalog-net-guard en loopback, pg-port-guard y no-dotenv). Nunca Telegram, AWS ni correo reales:
//  - Telegram: doble en memoria (tests/helpers/catalog-fake-mtproto.cjs) con el bot Bot20, como el LAB y la prueba manual;
//  - modo «seed» (versión anterior): prepara la base como producción (migraciones de ESA versión, corte JSON→PostgreSQL desde
//    accounts-data.json/cloud-data.json en formato antiguo, activación nativa, vaults y bibliotecas), siembra beats por el
//    flujo real (operación → ticket → envío al doble → recibo → verify → commit) y aplica ediciones, papelera y restauración;
//  - modo «serve»: solo arranca el server.js de esa versión sobre la base existente (restaurada o migrada), sin tocar datos.
// Configuración: variable DRILL (JSON) = { root, mode, beats, accounts, port }.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const C = JSON.parse(process.env.DRILL || 'null');
const tell = message => { if (process.send) process.send(message); };
function refuse(message) { console.error(`[drill] NEGADO: ${message}`); tell({ type: 'failed', reason: message }); process.exit(2); }
if (!C || !C.root || !['seed', 'serve'].includes(C.mode)) refuse('falta la configuración del orquestador.');
if (process.env.NODE_ENV !== 'development' || process.env.BEATGALER_DEPLOYMENT_ENV !== 'test') refuse('entorno no permitido.');
if (process.env.CATALOG_NET_POLICY !== 'loopback') refuse('falta el guard de red en loopback.');
const dbUrl = new URL(process.env.DATABASE_URL || 'x:');
if (dbUrl.hostname !== '127.0.0.1' || dbUrl.port !== '54329' || !/^\/bgct_drill_[a-z0-9_]+$/.test(dbUrl.pathname)) {
  refuse('la base no es una bgct_drill_* del laboratorio 127.0.0.1:54329.');
}

const CLOUD = path.join(C.root, 'cloud-server');
const cloud = createRequire(path.join(CLOUD, 'package.json'));
const HELPERS = path.join(__dirname, '..', '..', 'cloud-server', 'tests', 'helpers');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
// Ola 2 (cajones compartidos, claves de archivo y arriendos Direct), si el árbol que se ejecuta la trae.
const OLA2 = fs.existsSync(path.join(CLOUD, 'catalog', 'drawers.js'));
const DRAWER_CHAT = '-1009000000900';
process.on('message', message => { if (message === 'shutdown') process.emit('SIGTERM'); });
process.once('disconnect', () => process.exit(1));

// dotenv del árbol que se ejecuta (el de la versión anterior no lo cubre la precarga no-dotenv): nunca lee .env.
try {
  const dotenv = cloud('dotenv');
  dotenv.config = () => ({ parsed: {} });
  if (typeof dotenv.configDotenv === 'function') dotenv.configDotenv = () => ({ parsed: {} });
} catch { /* sin dotenv */ }

// La API del catálogo cambió de nombre entre versiones: configure*/current* (anterior) y build* (nueva).
function hook(mod, names, patch, made, key) {
  const name = names.find(n => typeof mod[n] === 'function');
  if (!name) throw new Error(`no existe ninguno de ${names.join('/')}`);
  const orig = mod[name];
  mod[name] = options => {
    const inst = orig(patch && options ? patch(options) : options);
    if (key && inst) made[key] = inst;
    return inst;
  };
  return name;
}

function installTelegram(pool, onDirect) {
  const { Api } = cloud('telegram');
  const bigInt = cloud('big-integer');
  const g = cloud('./catalog/transport-gateway.js');
  const telegramOp = cloud('./operator/telegram-file-io.js');
  const { createFakeTelegramServer } = require(path.join(HELPERS, 'catalog-fake-mtproto.cjs'));
  const server = createFakeTelegramServer();
  const peerOf = chatId => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
  const tgOptions = client => ({ client, sdk: { Api, bigInt }, senderId: '20', botId: 'Bot20', resolvePeer: async chatId => ({ peer: peerOf(chatId), channel: true }) });
  const gateway = g.createTelegramGateway(tgOptions(server.session({ selfId: '20' })));
  const browser = telegramOp.createOperatorTelegram(tgOptions(server.session({ selfId: '20' })));
  const made = {};
  const ops = cloud('./catalog/operations');
  hook(ops, ['buildCatalogOperations', 'configureCatalogOperations'], o => ({ ...o, resolveAccess: async () => ({ maxBeats: null }) }), made, 'operations');
  hook(cloud('./catalog/commands'), ['buildCatalogCommands', 'configureCatalogCommands'], null, made, 'commands');
  hook(cloud('./catalog/queries'), ['buildCatalogQueries', 'configureCatalogQueries'], null, made, 'queries');
  const purge = cloud('./catalog/purge');
  hook(purge, ['buildCatalogPurge', 'configureCatalogPurge'], o => ({ ...o, gateway }), made, 'purge');
  hook(cloud('./catalog/prefix-packs'), ['buildPrefixPacks', 'configurePrefixPacks'], o => ({ ...o, gateway }), made, 'prefix');
  const direct = cloud('./catalog/direct');
  const name = ['buildCatalogDirect', 'configureCatalogDirect'].find(n => typeof direct[n] === 'function');
  const orig = direct[name];
  // Ola 2: sin MASTER (el monitor de membresía falla sin tocar nada) y sesión del arriendo sin credenciales ni clave temporal.
  if (OLA2) cloud('./drawer-operator').openMasterSession = async () => { throw Object.assign(new Error('drill: sin MASTER'), { code: 'NO_MASTER' }); };
  const ola2Session = OLA2 ? { sessionSource: async () => ({ ok: true, mode: 'drill' }), bindBuilder: async session => session } : {};
  direct[name] = options => {
    const inst = orig(options && { ...options, resolveProjectAccess: async () => ({ maxBytes: 200 * 1024 * 1024 }), ...ola2Session });
    if (inst && onDirect) setTimeout(() => onDirect({ direct: inst, made, gateway, browser, server, current: {
      operations: () => made.operations || ops.currentCatalogOperations?.(),
      commands: () => made.commands || cloud('./catalog/commands').currentCatalogCommands?.(),
      queries: () => made.queries || cloud('./catalog/queries').currentCatalogQueries?.(),
      purge: () => made.purge || purge.currentCatalogPurge?.(),
    } }).catch(error => {
      console.error('[drill] siembra fallida', error?.stack || error?.message, JSON.stringify(error?.detail || null));
      tell({ type: 'failed', reason: 'siembra' });
    }), 50);
    return inst;
  };
}

// Dobles de la versión nueva que no deben salir a la red (correo, cobro). En la anterior no existen o no se llaman.
function installNewDoubles() {
  const maybe = (id, fn) => { try { fn(cloud(id)); } catch (error) { if (error?.code !== 'MODULE_NOT_FOUND') throw error; } };
  maybe('./account-email-ses', m => { m.createSesEmailNotifier = () => async () => ({ delivered: true, provider: 'drill-bandeja' }); });
  maybe('./billing-web-runtime', m => { if (typeof m.configure === 'function') m.configure = async () => ({ ready: false, failureCode: 'DRILL_SIN_COBRO' }); });
}

// ---------- Base «como producción» (solo modo seed, con los módulos de la versión ANTERIOR) ----------
async function prepareProductionLike(pool) {
  const { applyMigrations } = cloud('./postgres-migrations');
  const { stagePostgresCutover, commitStagedPostgresCutover } = cloud('./postgres-cutover-preparation');
  const { normalizeSecretKeyring } = cloud('./secret-keyring');
  const { developmentEnvelopeKeyConfig } = cloud('./secret-envelope-provider');
  const authority = cloud('./catalog/authority');
  const applied = await applyMigrations(pool);
  const stateDir = process.env.BEATGALER_STATE_DIR;
  const authRaw = fs.readFileSync(path.join(stateDir, 'accounts-data.json'), 'utf8');
  const persistentRaw = fs.readFileSync(path.join(stateDir, 'cloud-data.json'), 'utf8');
  const cryptoConfig = normalizeSecretKeyring(developmentEnvelopeKeyConfig(process.env));
  const staged = await stagePostgresCutover(pool, { authRaw, persistentRaw, cryptoConfig, externalBundleSha256: null });
  await commitStagedPostgresCutover(pool, { expectedSnapshotSha256: staged.snapshot.manifest_sha256, currentAuthRaw: authRaw, currentPersistentRaw: persistentRaw });
  process.env.BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256 = staged.snapshot.manifest_sha256;
  if (OLA2) {
    // Un cajón compartido OPEN con Bot20 como miembro ACTIVE de su familia (las bibliotecas nacen sin chat).
    await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
    await pool.query("INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id, state, opened_at) VALUES ('dr-drill-1', 'A', $1, 'drill-master', 'OPEN', now())", [DRAWER_CHAT]);
    await pool.query("INSERT INTO transport_bots(id, family_id, telegram_user_id) VALUES ('Bot20', 'A', '20')");
    await pool.query("INSERT INTO transport_drawer_members(drawer_id, bot_id, state, rights, verified_at) VALUES ('dr-drill-1', 'Bot20', 'ACTIVE', 'POST_ONLY', now())");
  } else {
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
  }
  await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
    VALUES ('drill-prod', 'drill-prod-1', '["Bot20"]', 'FRESH_BOTS', $1, '[{"id":"none","stopped":true}]')`, [sha('drill-prod-activation')]);
  const a = authority.createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' });
  for (const account of C.accounts.filter(acc => acc.chatId)) {
    // Vaults insertados tras la activación → elegibles; todas las bibliotecas provisionadas (como producción).
    if (OLA2) await pool.query('INSERT INTO vaults(id, user_id, index_bootstrap_pending) VALUES ($1, $2, true)', [`vlt_drill_${account.key}`, account.userId]);
    else await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id, index_bootstrap_pending) VALUES ($1, $2, $3, 'Bot20', true)",
      [`vlt_drill_${account.key}`, account.userId, account.chatId]);
    await a.provisionLibrary({ userId: account.userId });
  }
  return { migrations: applied, snapshotSha256: staged.snapshot.manifest_sha256, counts: staged.plan.counts };
}

function silentMp3(seconds) {
  const frame = Buffer.alloc(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90;
  return Buffer.concat(Array.from({ length: Math.max(1, Math.round(seconds / 0.026122)) }, () => frame));
}
// Ola 2: cada parte va cifrada (BGE1) con una clave nueva que se declara con la operación; antes, en claro y sin claves.
function partsFor(i, bytes) {
  const specs = [{ partKey: 'MASTER:0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, filename: `beat-${i}.mp3`, mime: 'audio/mpeg', plain: bytes }];
  if (i % 3 === 0) specs.push({ partKey: 'ARTWORK:0', slotKey: 'ARTWORK', role: 'ARTWORK', partIndex: 0, filename: 'cover.png', mime: 'image/png', plain: PNG });
  if (!OLA2) return { parts: specs.map(({ plain, ...p }) => ({ ...p, size: plain.length, sha256: sha(plain), payload: plain })), keys: undefined };
  const { bge1Encrypt } = require(path.join(HELPERS, 'catalog-file-keys.cjs'));
  const keys = [];
  const parts = specs.map(({ plain, ...p }) => {
    const keyId = crypto.randomUUID(); const raw = crypto.randomBytes(32); const payload = bge1Encrypt(raw, keyId, plain);
    keys.push({ slotKey: p.slotKey, keyId, key: raw.toString('base64url'), plainSha256: sha(plain) });
    return { ...p, plainSize: plain.length, size: payload.length, sha256: sha(payload), payload };
  });
  return { parts, keys };
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhQGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function seedLibrary(pool, { direct, browser, gateway, current }) {
  const { createCatalogWorker } = cloud('./catalog/worker');
  const ops = current.operations(); const cmd = current.commands();
  const worker = createCatalogWorker({ pool, operations: ops, queries: current.queries(), commands: cmd, transport: gateway, purge: current.purge(),
    owner: 'drill-inproc', log: (...a) => console.warn('[drill-worker]', ...a), options: { pollMs: 500, globalConcurrency: 2 } });
  const owner = C.accounts.find(acc => acc.library);
  const userId = owner.userId;
  const lib = (await pool.query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [userId])).rows[0];
  const hdr = { userId, era: lib.era, epoch: lib.epoch };
  const tags = ['trap', 'drill', 'lofi', 'boombap', 'house', 'ambient', 'rnb', 'afro'];
  const keys = ['Cm', 'Am', 'F#m', 'G', 'Dm', 'Bb', 'E', 'Abm'];
  const big = silentMp3(20); const small = silentMp3(3);
  // Ola 2: arriendo de la siembra con una «sesión web» sintética (reserva y vínculo); los tickets lo nombran.
  let lease = {};
  if (OLA2) {
    const webSessionHash = sha('drill-seed-session');
    const { session_id: sessionId } = await direct.startSession({ userId, webSessionHash });
    await direct.startSession({ userId, webSessionHash, sessionId, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
    lease = { webSessionHash, sessionId };
  }
  for (let i = 0; i < C.beats; i++) {
    const bytes = i < 3 ? big : small;
    const { parts, keys: fileKeys } = partsFor(i, bytes);
    const metadata = { name: `Drill Beat ${String(i).padStart(3, '0')}`, bpm: String(80 + (i * 7) % 90), key: keys[i % keys.length],
      tags: [tags[i % tags.length], ...(i % 5 === 0 ? [tags[(i + 3) % tags.length]] : [])], rating: i % 6, color: '#3a3a3a', color2: '#777777' };
    const op = await ops.createOperation({ ...hdr, idempotencyKey: `drill-seed-${i}`, intent: { kind: 'IMPORT', parts: parts.map(({ payload, ...spec }) => spec), ...(fileKeys ? { keys: fileKeys } : {}), metadata } });
    for (const p of parts) {
      const { payload } = p;
      const t = await direct.issueSendTicket({ ...hdr, ...lease, operationId: op.operationId, partKey: p.partKey });
      const sent = await browser.sendPart({ operationId: op.operationId, partKey: p.partKey, randomId: t.randomId, chatId: t.chatId, file: { name: t.filename, size: payload.length, buffer: payload }, mimeType: t.mime, fileName: t.filename });
      await direct.submitReceipt({ ...hdr, operationId: op.operationId, partKey: p.partKey, attempt: t.attempt, receipt: { messageId: sent.messageId, size: sent.size, senderId: sent.senderId, chatId: sent.chatId } });
    }
    for (let r = 0; r < 40; r++) {
      await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [userId]);
      await worker.runOnce({ kinds: ['TRANSFER_VERIFY', 'TRANSFER_RECONCILE'] });
      const st = (await pool.query('SELECT status FROM catalog_transfer_operations WHERE user_id = $1 AND operation_id = $2', [userId, op.operationId])).rows[0].status;
      if (st === 'READY') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const committed = await ops.commitOperation({ ...hdr, operationId: op.operationId });
    if (committed.operation.status !== 'COMMITTED') throw new Error(`beat ${i}: ${committed.operation.status}`);
  }
  // Historia de producción: ediciones (versión > 1), papelera y una restauración, por los comandos reales de esa versión.
  const beats = async () => (await pool.query("SELECT beat_id, version::text AS version, name FROM catalog_beats WHERE user_id = $1 AND state = 'ACTIVE' ORDER BY name", [userId])).rows;
  let rows = await beats();
  for (const [n, row] of rows.slice(0, 3).entries()) {
    await cmd.patchBeat({ ...hdr, beatId: row.beat_id, idempotencyKey: `drill-edit-${n}`, expectedVersion: row.version,
      patch: { name: `${row.name} (editado)`, tags: ['editado', `grupo-${n}`] } });
  }
  rows = await beats();
  const toTrash = rows.slice(-4);
  await cmd.trashBeats({ ...hdr, idempotencyKey: 'drill-trash-1', items: toTrash.map(row => ({ beatId: row.beat_id, expectedVersion: row.version })) });
  const back = (await pool.query('SELECT beat_id, version::text AS version FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [userId, toTrash[0].beat_id])).rows[0];
  await cmd.restoreBeats({ ...hdr, idempotencyKey: 'drill-restore-1', items: [{ beatId: back.beat_id, expectedVersion: back.version }] });
  const summary = (await pool.query("SELECT state, count(*)::int AS n FROM catalog_beats WHERE user_id = $1 GROUP BY state ORDER BY state", [userId])).rows;
  console.log(`[drill] siembra lista: ${JSON.stringify(summary)}`);
  tell({ type: 'seeded', summary });
}

async function main() {
  const { Pool } = cloud('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 3 });
  if (C.mode === 'seed') {
    const prepared = await prepareProductionLike(pool);
    tell({ type: 'prepared', ...prepared });
    installTelegram(pool, ctx => seedLibrary(pool, ctx));
  } else {
    installTelegram(pool, null);
  }
  installNewDoubles();
  // Express 5 llama al callback de listen también con error: se informa el resultado real del socket.
  const http = require('node:http');
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function drillListen(...args) {
    // Laboratorio: solo loopback (el guard de red bloquea 0.0.0.0, que la versión anterior fija en server-core).
    if (args[1] === '0.0.0.0' || args[1] === '::') args[1] = '127.0.0.1';
    if (args[0] && typeof args[0] === 'object' && ['0.0.0.0', '::', undefined].includes(args[0].host)) args[0] = { ...args[0], host: '127.0.0.1' };
    this.once('error', error => { console.error(`[drill] listen error ${error.code}`); tell({ type: 'failed', reason: `listen ${error.code}` }); });
    this.once('listening', () => { const a = this.address(); console.log(`[drill] listening ${a && a.port}`); tell({ type: 'listening', port: a && a.port }); });
    return listen.apply(this, args);
  };
  cloud('./server.js');
  // server.js (ambas versiones) informa un arranque fallido con process.exitCode o saliendo; el orquestador sondea /healthz.
  setInterval(() => { if (process.exitCode) { tell({ type: 'failed', reason: 'arranque del Cloud' }); process.exit(process.exitCode); } }, 500).unref();
}

main().catch(error => {
  console.error('[drill] el Cloud no arrancó:', error?.stack || error?.message);
  tell({ type: 'failed', reason: String(error?.code || error?.message || error).slice(0, 300) });
  process.exit(1);
});
