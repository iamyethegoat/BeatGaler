'use strict';
// Prueba manual del propietario: proceso Cloud. Lo lanza scripts/prueba-manual.cjs con las precargas de prueba
// (catalog-net-guard en loopback, no-dotenv y pg-port-guard), así que ningún socket sale de 127.0.0.1 y ningún .env se lee.
// Prepara la base desechable, instala los DOBLES y carga el server.js real sin cambios:
//  - correo: bandeja local (página /correo y archivo correo.txt) en lugar de Amazon SES;
//  - Google y X: proveedor falso que pide el correo o el usuario y vuelve al callback real con un código propio;
//  - Telegram: doble en memoria (catalog-fake-mtproto) con un cajón compartido OPEN y el bot Bot20 como miembro; bytes cifrados (BGE1),
//    sesiones Direct por arriendo real del Cloud con la clave temporal simulada; sin MASTER (el monitor de membresía falla sin tocar nada);
//  - worker del catálogo en este mismo proceso (el Telegram falso vive en su memoria) y siembra de la cuenta de ejemplo.
// No es un proveedor real: solo sirve para probar a mano.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

const { accountPage, proxyAccount } = require('./cuenta.cjs');
const { solidPng } = require('./png.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const CLOUD = path.join(ROOT, 'cloud-server');
const HELPERS = path.join(CLOUD, 'tests', 'helpers');
const cloud = createRequire(path.join(CLOUD, 'package.json'));
const C = JSON.parse(process.env.PRUEBA_MANUAL || 'null');

function refuse(message) {
  console.error(`[prueba-manual] NEGADO: ${message}`);
  process.exit(2);
}
if (!C || !Number.isInteger(C.ports?.cloud) || !C.dir) refuse('falta la configuración del orquestador.');
if (process.env.NODE_ENV !== 'development' || process.env.BEATGALER_DEPLOYMENT_ENV !== 'test') refuse('entorno no permitido.');
if (process.env.CATALOG_NET_POLICY !== 'loopback' || !require.cache[path.join(HELPERS, 'catalog-net-guard.cjs')]) {
  refuse('falta el guard de red en loopback.');
}
const dbUrl = new URL(process.env.DATABASE_URL || 'x:');
if (!['127.0.0.1', '[::1]'].includes(dbUrl.hostname) || !/^\/bgpm_[0-9a-f]{24}$/.test(dbUrl.pathname)) refuse('la base no es la desechable de la prueba.');

const P = C.ports;
const loop = port => `http://127.0.0.1:${port}`;
const fakeAuthHttps = `https://127.0.0.1:${P.aux}/`;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const tell = message => { if (process.send) process.send(message); };
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

process.on('message', message => { if (message === 'shutdown') process.emit('SIGTERM'); });
process.once('disconnect', () => process.exit(1));

// ---------- Bandeja de correo ----------
const mailbox = [];
const mailFile = path.join(C.dir, 'correo.txt');
const KIND_ES = {
  email_verification: 'Código de verificación del correo',
  password_reset: 'Código para restablecer la contraseña (6 cifras, un solo uso, caduca en 15 min; escríbelo con este correo)',
  email_change_confirmation: 'Código para confirmar el correo nuevo (6 cifras, un solo uso, caduca en 15 min)',
  email_changed_notice: 'Aviso: el correo de la cuenta cambió',
  app_link: 'Enlace para abrir la app en la computadora',
};
function deliver({ kind, to, token }) {
  const item = { n: mailbox.length + 1, at: new Date().toISOString(), kind: String(kind), to: String(to || ''), code: token ? String(token) : '' };
  mailbox.push(item);
  fs.appendFileSync(mailFile, `#${item.n} ${item.at}\nPara: ${item.to}\n${KIND_ES[item.kind] || item.kind}${item.code ? `: ${item.code}` : ''}\n\n`);
  console.log(`[prueba-manual] correo #${item.n} ${item.kind} -> ${item.to}`);
  return { delivered: true, provider: 'bandeja-local', template: item.kind };
}

function mailboxPage() {
  const rows = mailbox.slice().reverse().map(m => `<article><p class="meta">#${m.n} · ${esc(m.at.replace('T', ' ').slice(0, 19))} UTC · para <b>${esc(m.to)}</b></p>
<h2>${esc(KIND_ES[m.kind] || m.kind)}</h2>${m.code ? `<p class="code">${esc(m.code)}</p>` : ''}</article>`).join('\n');
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Bandeja de prueba</title>
<style>body{font-family:system-ui,Arial;margin:2rem;max-width:44rem;background:#111;color:#eee}article{border:1px solid #444;border-radius:8px;padding:.5rem 1rem;margin:.75rem 0}
.meta{color:#aaa;font-size:.85rem}.code{font-size:2rem;font-weight:700;letter-spacing:.2rem;user-select:all}h2{font-size:1.05rem;margin:.25rem 0}</style></head>
<body><h1>Bandeja de correo de prueba</h1><p>Aquí llegan los correos de la app (nada sale de este PC). Se actualiza sola cada 3 segundos. Lo que la Web no tiene (nuevos códigos de recuperación, sesiones, exportar y borrar la cuenta) está en <a href="/cuenta" style="color:#9cf">Acciones de cuenta</a>.</p>
${rows || '<p><i>Todavía no hay correos.</i></p>'}</body></html>`;
}

// ---------- Proveedor OAuth falso (Google y X) ----------
const decodeCode = code => { try { return JSON.parse(Buffer.from(String(code), 'base64url').toString('utf8')); } catch { return null; } };
const numericId = value => BigInt(`0x${sha(value).slice(0, 15)}`).toString();

function providerPage(provider, query) {
  const google = provider === 'google';
  const known = [...new Set(mailbox.map(m => m.to).filter(Boolean))].slice(-5);
  const hidden = ['state', 'redirect_uri'].map(k => `<input type="hidden" name="${k}" value="${esc(query.get(k))}">`).join('');
  const picks = google ? known.map(email => `<button name="email" value="${esc(email)}">${esc(email)}</button>`).join(' ') : '';
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${google ? 'Google' : 'X'} (falso)</title>
<style>body{font-family:system-ui,Arial;margin:3rem auto;max-width:28rem;background:#fff;color:#111}input[type=text],input[type=email]{width:100%;padding:.5rem;font-size:1rem}
button{margin:.25rem 0;padding:.5rem 1rem;font-size:1rem}.warn{background:#fff3cd;padding:.5rem;border-radius:6px}</style></head><body>
<p class="warn">Proveedor <b>FALSO</b> de la prueba manual: no es ${google ? 'Google' : 'X'}. Nada sale de este PC.</p>
<h1>${google ? 'Elige una cuenta de Google' : 'Inicia sesión en X'}</h1>
<form method="get" action="/oauth/${provider}/continuar">${hidden}
${google ? `${picks ? `<p>Cuentas usadas en esta prueba:</p><p>${picks}</p><p>O escribe otro correo:</p>` : '<p>Escribe el correo de la cuenta de Google:</p>'}
<input type="email" name="email" placeholder="tu@correo.com">` : '<p>Escribe el usuario de X (letras, números o _):</p><input type="text" name="usuario" placeholder="mi_usuario" pattern="[A-Za-z0-9_]{1,15}">'}
<p><button type="submit">Continuar</button> <button type="submit" name="cancelar" value="1" formnovalidate>Cancelar</button></p></form></body></html>`;
}

function providerContinue(provider, query, res) {
  const target = new URL(`${loop(P.web)}/beatgaler-api/auth/oauth/${provider}/callback`);
  target.searchParams.set('state', query.get('state') || '');
  const email = String(query.get('email') || '').trim().toLowerCase();
  const user = String(query.get('usuario') || '').trim();
  if (query.get('cancelar') || (provider === 'google' ? !email.includes('@') : !/^[A-Za-z0-9_]{1,15}$/.test(user))) {
    target.searchParams.set('error', 'access_denied');
  } else {
    target.searchParams.set('code', Buffer.from(JSON.stringify(provider === 'google' ? { provider, email } : { provider, user })).toString('base64url'));
  }
  res.writeHead(302, { Location: target.href, 'Cache-Control': 'no-store' });
  res.end();
}

// La salida del proveedor falso: misma forma que el userinfo de Google y el /2/users/me de X.
async function exchangeProvider({ provider, code }) {
  const claim = decodeCode(code);
  if (!claim || claim.provider !== provider) throw Object.assign(new Error('OAUTH_EXCHANGE_FAILED'), { code: 'OAUTH_EXCHANGE_FAILED' });
  if (provider === 'google') {
    return { raw: { sub: numericId(`google:${claim.email}`), email: claim.email, email_verified: true, name: claim.email.split('@')[0] },
      tokenExpiresAt: new Date(Date.now() + 3600_000) };
  }
  return { raw: { data: { id: numericId(`x:${claim.user.toLowerCase()}`), username: claim.user, name: claim.user } },
    tokenExpiresAt: new Date(Date.now() + 3600_000) };
}

function installDoubles(pool) {
  // Correo: el notificador SES se sustituye por la bandeja (misma firma).
  cloud('./account-email-ses').createSesEmailNotifier = () => async message => deliver(message);
  // OAuth: configuración y canje del proveedor falso. La ruta real exige HTTPS en la URL de autorización; la respuesta
  // de /auth/oauth/start se reescribe a http solo para la página falsa de este proceso.
  const oauthRoutes = cloud('./account-oauth-routes');
  const createOAuth = oauthRoutes.createAccountOAuthRoutes;
  oauthRoutes.createAccountOAuthRoutes = deps => {
    const inner = createOAuth({
      ...deps, exchangeProvider,
      getProviderConfig: provider => ({ clientId: `prueba-manual-${provider}`, authUrl: `${fakeAuthHttps}oauth/${provider}/autorizar`,
        callbackUrl: `${process.env.BEATGALER_OAUTH_PUBLIC_BASE}/auth/oauth/${provider}/callback` }),
    });
    const outer = deps.express.Router();
    outer.use('/auth/oauth/start', (_req, res, next) => {
      const json = res.json.bind(res);
      res.json = body => json(typeof body?.authorization_url === 'string'
        ? { ...body, authorization_url: body.authorization_url.replace(fakeAuthHttps, `${loop(P.aux)}/`) } : body);
      next();
    });
    outer.use(inner);
    return outer;
  };
  // Cobro: sin proveedor (Polar) en la prueba manual.
  cloud('./billing-web-runtime').configure = async () => ({ ready: false, failureCode: 'PRUEBA_MANUAL_SIN_COBRO' });
}

// ---------- Telegram falso, worker y siembra ----------
function installTelegram(pool) {
  const { Api } = cloud('telegram');
  const bigInt = cloud('big-integer');
  const g = cloud('./catalog/transport-gateway.js');
  const telegramOp = cloud('./operator/telegram-file-io.js');
  const { createFakeTelegramServer } = require(path.join(HELPERS, 'catalog-fake-mtproto.cjs'));
  const catalogPurge = cloud('./catalog/purge');
  const catalogDirect = cloud('./catalog/direct');
  const catalogPrefixPacks = cloud('./catalog/prefix-packs');
  const catalogOperations = cloud('./catalog/operations');
  const catalogQueries = cloud('./catalog/queries');
  const catalogCommands = cloud('./catalog/commands');
  const { createCatalogWorker } = cloud('./catalog/worker');
  const { bge1Encrypt } = require(path.join(HELPERS, 'catalog-file-keys.cjs'));
  // Sin MASTER: la pasada del monitor de membresía termina en drawer-monitor-failed sin abrir ninguna sesión.
  cloud('./drawer-operator').openMasterSession = async () => { throw Object.assign(new Error('prueba manual: sin MASTER'), { code: 'NO_MASTER' }); };

  const server = createFakeTelegramServer();
  const peerOf = chatId => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
  const tgOptions = client => ({ client, sdk: { Api, bigInt }, senderId: '20', botId: 'Bot20', resolvePeer: async chatId => ({ peer: peerOf(chatId), channel: true }) });
  const gateway = g.createTelegramGateway(tgOptions(server.session({ selfId: '20' })));
  const browser = telegramOp.createOperatorTelegram(tgOptions(server.session({ selfId: '20' })));

  const made = {};
  const wrap = (mod, name, patch, key) => {
    const orig = mod[name];
    mod[name] = options => { const inst = orig(patch && options ? patch(options) : options); if (key) made[key] = inst; return inst; };
  };
  // Sin cuota de plan: la prueba manual no tiene proveedor de cobro.
  wrap(catalogOperations, 'buildCatalogOperations', o => ({ ...o, resolveAccess: async () => ({ maxBeats: null }) }), 'operations');
  wrap(catalogCommands, 'buildCatalogCommands', null, 'commands');
  wrap(catalogQueries, 'buildCatalogQueries', null, 'queries');
  wrap(catalogPurge, 'buildCatalogPurge', o => ({ ...o, gateway }), 'purge');
  wrap(catalogPrefixPacks, 'buildPrefixPacks', o => ({ ...o, gateway }));
  const buildDirect = catalogDirect.buildCatalogDirect;
  catalogDirect.buildCatalogDirect = options => {
    // La sesión del arriendo no lleva credenciales ni clave temporal: el navegador va por el doble HTTP del Telegram.
    const direct = buildDirect(options && { ...options, resolveProjectAccess: async () => ({ maxBytes: 200 * 1024 * 1024 }),
      sessionSource: async () => ({ ok: true, mode: 'prueba-manual' }), bindBuilder: async session => session });
    if (direct) setTimeout(() => startWorkerAndSeed(direct).catch(error => {
      console.error('[prueba-manual] siembra fallida', error?.stack || error?.message);
      tell({ type: 'failed', reason: 'siembra' });
    }), 50);
    return direct;
  };

  // Doble HTTP del Telegram para el navegador (sustituye a MTProto en `vite dev` con VITE_CATALOG_LAB_DIRECT).
  http.createServer(async (req, res) => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
    const json = (status, body) => { res.writeHead(status, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const u = new URL(req.url, 'http://127.0.0.1');
      const q = Object.fromEntries(u.searchParams);
      if (req.method === 'GET' && u.pathname === '/lab-telegram/read') {
        const chunks = [];
        for await (const c of await browser.downloadPart({ chatId: q.chatId, messageId: Number(q.messageId), offset: Number(q.offset || 0), limit: q.length ? Number(q.length) : null })) chunks.push(Buffer.from(c));
        const body = Buffer.concat(chunks);
        res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) });
        return res.end(body);
      }
      if (req.method === 'POST' && u.pathname === '/lab-telegram/send') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const buffer = Buffer.concat(chunks);
        try {
          return json(200, await browser.sendDocument({ caption: q.caption, randomId: q.randomId, chatId: q.chatId, file: { name: q.filename || 'file.bin', size: buffer.length, buffer }, mimeType: q.mime, fileName: q.filename || 'file.bin' }));
        } catch (e) {
          const c = e?.classification || {};
          return json(409, { failure: { kind: ['REJECTED', 'PERMANENT', 'REVOKED'].includes(c.kind) ? c.kind : e?.code === 'UPLOAD_FAILED' ? 'UPLOAD_FAILED' : 'UNCERTAIN', code: String(e?.code || 'PRUEBA').slice(0, 60), retryAfterMs: Number(e?.retryAfterMs) || 0 } });
        }
      }
      return json(404, { error: 'not found' });
    } catch (e) { return json(502, { error: String(e?.code || e?.message || e).slice(0, 200) }); }
  }).listen(P.telegram, '127.0.0.1');

  const PNG = solidPng(64, 64, [18, 110, 90]);
  function silentMp3(seconds) {
    const frame = Buffer.alloc(417);
    frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90;
    return Buffer.concat(Array.from({ length: Math.max(1, Math.round(seconds / 0.026122)) }, () => frame));
  }
  function sampleAudio() {
    const dir = path.join(ROOT, 'tmp', 'gallery-test');
    const big = path.join(dir, 'Galer E2E Beat.mp3');
    const small = path.join(dir, 'beat-de-prueba.mp3');
    if (fs.existsSync(big) && fs.existsSync(small)) return { big: fs.readFileSync(big), small: fs.readFileSync(small), source: 'tmp/gallery-test' };
    return { big: silentMp3(40), small: silentMp3(8), source: 'mp3-silencioso' };
  }

  async function startWorkerAndSeed(direct) {
    const ops = made.operations;
    const worker = createCatalogWorker({ pool, operations: ops, queries: made.queries, commands: made.commands, transport: gateway, purge: made.purge,
      owner: 'prueba-manual', log: (...a) => console.warn('[prueba-manual-worker]', ...a), options: { pollMs: 500, globalConcurrency: 2 } });
    worker.start?.();
    const userId = C.demo.userId;
    const lib = (await pool.query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [userId])).rows[0];
    const audio = sampleAudio();
    const tags = ['trap', 'drill', 'lofi', 'boombap', 'house', 'ambient'];
    const keys = ['Cm', 'Am', 'F#m', 'G', 'Dm', 'Bb'];
    const hdr = { userId, era: lib.era, epoch: lib.epoch };
    const run = crypto.randomBytes(3).toString('hex');
    // Cada parte va cifrada (BGE1) con una clave nueva que se declara con la operación.
    const seal = (slotKey, plain) => {
      const keyId = crypto.randomUUID(); const raw = crypto.randomBytes(32);
      return { sealed: bge1Encrypt(raw, keyId, plain), key: { slotKey, keyId, key: raw.toString('base64url'), plainSha256: sha(plain) } };
    };
    // Arriendo de la siembra con una «sesión web» sintética: reserva y vínculo (la siembra dura mucho menos que su vida).
    const webSessionHash = sha(`prueba-siembra-${run}`);
    const { session_id: sessionId } = await direct.startSession({ userId, webSessionHash });
    await direct.startSession({ userId, webSessionHash, sessionId, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
    for (let i = 0; i < C.beats; i++) {
      const bytes = i < 3 ? audio.big : audio.small;
      const master = seal('MASTER', bytes);
      const parts = [{ partKey: 'MASTER:0', slotKey: 'MASTER', role: 'MASTER', partIndex: 0, plainSize: bytes.length, size: master.sealed.length, sha256: sha(master.sealed), filename: `beat-${i + 1}.mp3`, mime: 'audio/mpeg', payload: master.sealed }];
      const fileKeys = [master.key];
      if (i % 3 === 0) {
        const cover = seal('ARTWORK', PNG);
        parts.push({ partKey: 'ARTWORK:0', slotKey: 'ARTWORK', role: 'ARTWORK', partIndex: 0, plainSize: PNG.length, size: cover.sealed.length, sha256: sha(cover.sealed), filename: 'cover.png', mime: 'image/png', payload: cover.sealed });
        fileKeys.push(cover.key);
      }
      const metadata = { name: `Beat de ejemplo ${String(i + 1).padStart(2, '0')}`, bpm: String(80 + (i * 7) % 90), key: keys[i % keys.length],
        tags: [tags[i % tags.length]], rating: i % 6, color: '#3a3a3a', color2: '#777777' };
      const op = await ops.createOperation({ ...hdr, idempotencyKey: `prueba-${run}-${i}`, intent: { kind: 'IMPORT', parts: parts.map(({ payload, ...spec }) => spec), keys: fileKeys, metadata } });
      for (const p of parts) {
        const { payload } = p;
        const t = await direct.issueSendTicket({ ...hdr, webSessionHash, sessionId, operationId: op.operationId, partKey: p.partKey });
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
      if (committed.operation.status !== 'COMMITTED') throw new Error(`beat ${i + 1}: ${committed.operation.status}`);
    }
    await direct.stopSession({ userId, webSessionHash, sessionId });
    console.log(`[prueba-manual] siembra lista: ${C.beats} beats (audio ${audio.source})`);
    tell({ type: 'seeded', beats: C.beats, audio: audio.source });
  }
}

// ---------- Base desechable ----------
async function prepareDatabase(pool) {
  await cloud('./postgres-migrations').applyMigrations(pool);
  await pool.query("INSERT INTO control_plane_cutovers(id, snapshot_sha256, state) VALUES ('legacy-json-v1', $1, 'READY')",
    [process.env.BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256]);
  // Las piezas de la foto de perfil, como las carga el operador (looks-cli sync).
  await cloud('./operator/looks-cli').createLooksCli({ pool, confirm: async () => true }).run(['sync', '--apply']);
  // Un cajón compartido OPEN (chat del Telegram falso) con Bot20 como miembro ACTIVE de su familia.
  await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
  await pool.query("INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id, state, opened_at) VALUES ('dr-prueba-1', 'A', '-1009000000001', 'prueba-master', 'OPEN', now())");
  await pool.query("INSERT INTO transport_bots(id, family_id, telegram_user_id) VALUES ('Bot20', 'A', '20')");
  await pool.query("INSERT INTO transport_drawer_members(drawer_id, bot_id, state, rights, verified_at) VALUES ('dr-prueba-1', 'Bot20', 'ACTIVE', 'POST_ONLY', now())");
  await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
    VALUES ('prueba-manual', 'prueba-manual-1', '["Bot20"]', 'FRESH_BOTS', $1, '[{"id":"none","stopped":true}]')`, [sha('prueba-manual-activation')]);
  const { hashPassword, PASSWORD_HASH_ALGORITHM } = cloud('./password-kdf');
  const salt = crypto.randomBytes(16).toString('hex');
  const { userId, email, password } = C.demo;
  await pool.query(`INSERT INTO users(id, username, username_source, email, password_hash, password_hash_algorithm, password_salt)
    VALUES ($1, 'demo#0001', 'beatgaler', $2, $3, $4, $5)`, [userId, email, await hashPassword(password, salt), PASSWORD_HASH_ALGORITHM, salt]);
  // Correo verificado, como tras un alta real: sin él la contraseña no cuenta como método de entrada utilizable
  // y no se podría desconectar un proveedor recién vinculado (p. ej. X).
  await pool.query('INSERT INTO user_email_verifications(user_id, email_hash, verified_at) VALUES ($1, $2, now())',
    [userId, sha(email.trim().toLowerCase())]);
  await pool.query("INSERT INTO vaults(id, user_id, title, index_bootstrap_pending) VALUES ($1, $2, 'Vault de ejemplo', true)", [`vault_${userId}`, userId]);
  const authority = cloud('./catalog/authority').createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' });
  await authority.provisionLibrary({ userId });
}

async function main() {
  const { Pool } = cloud('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 3 });
  await prepareDatabase(pool);
  installDoubles(pool);
  installTelegram(pool);
  fs.writeFileSync(mailFile, '');
  http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/oauth\/(google|x)\/(autorizar|continuar)$/.exec(u.pathname);
    if (m && m[2] === 'autorizar') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(providerPage(m[1], u.searchParams)); }
    if (m) return providerContinue(m[1], u.searchParams, res);
    if (u.pathname === '/cuenta') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(accountPage()); }
    if (u.pathname.startsWith('/api/')) return proxyAccount(req, res, u.pathname.slice(4), P.cloud);
    if (u.pathname === '/correo.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(mailbox)); }
    if (u.pathname === '/' || u.pathname === '/correo') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(mailboxPage()); }
    res.writeHead(404); return res.end();
  }).listen(P.aux, '127.0.0.1');

  const runtime = cloud('./runtime-operability');
  const listen = runtime.listenWithRuntime;
  runtime.listenWithRuntime = (app, ctx, port, _host, callback) => {
    const server = listen(app, ctx, Number(port), '127.0.0.1', callback);
    server.once('error', () => process.exit(1));
    server.once('listening', () => tell({ type: 'listening', port: server.address().port }));
    return server;
  };
  cloud('./server.js');
  // server.js informa un arranque fallido con process.exitCode; los servidores de los dobles mantendrían vivo el proceso.
  setInterval(() => {
    if (process.exitCode) { tell({ type: 'failed', reason: 'arranque del Cloud' }); process.exit(process.exitCode); }
  }, 500).unref();
}

main().catch(error => {
  console.error('[prueba-manual] el Cloud no arrancó:', error?.stack || error?.message);
  process.exit(1);
});
