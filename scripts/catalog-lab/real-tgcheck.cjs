'use strict';
// B1 (Ola 3) · LAB REAL: comprobación de SOLO LECTURA con MASTER de lo que esta sesión del LAB dejó en el cajón. Lee los mensajes del canal
// posteriores a la línea base (state/baseline.json) y los que PostgreSQL referencia, y dice de cada documento su nombre, su tipo, si su id
// coincide con SQL y si sus bytes parecen audio en claro (cabecera ID3 o MPEG, o un trozo del MP3 original). No escribe nada en Telegram.
// Una sola sesión MASTER, con el cerrojo de siempre (acquireMasterLock); si está ocupado sale con MASTER_BUSY: repetir más tarde. No usa la
// sesión acotada del operador (openMasterSession): los documentos viven en otro centro de datos y esa sesión, de una sola conexión, no los lee.
//   LAB_REAL=1 LAB_REAL_DESCRIPTOR=… BEATGALER_T11_SANDBOX_APPROVAL=… LAB_REAL_CRED_DIR=… node scripts/catalog-lab/real-tgcheck.cjs [mp3 original]
const fs = require('node:fs');
const path = require('node:path');
const L = require('./lab-env.cjs');
const R = path.join(L.ROOT, 'cloud-server') + '/';
const { loadDescriptor, TOKEN_RE } = require(path.join(L.ROOT, 'scripts', 'catalog-transport-sandbox.cjs'));

if (process.env.LAB_REAL !== '1') throw new Error('real-tgcheck: LAB_REAL=1 requerido');
const d = loadDescriptor(process.env.LAB_REAL_DESCRIPTOR, { env: process.env, execute: true });
const cfg = JSON.parse(fs.readFileSync(L.CFG_FILE, 'utf8'));
if (!new RegExp(`@127\\.0\\.0\\.1:${cfg.db.port}/lab_br_`).test(cfg.databaseUrl)) throw new Error('real-tgcheck: la base no es la del LAB');
const CRED = path.resolve(process.env.LAB_REAL_CRED_DIR || path.join(L.ROOT, 'cloud-server'));
const readKv = (file) => { const out = {}; for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/); if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim(); } return out; };
const tg = readKv(path.join(CRED, '.env.telegram-test'));
if (String(tg.BEATGALER_TEST_MASTER_USERNAME || '').toLowerCase() !== d.master.username.toLowerCase()) throw new Error('STOP-ISOLATION: MASTER local distinto del descriptor');
Object.assign(process.env, { TELEGRAM_API_ID: String(tg.TELEGRAM_API_ID), TELEGRAM_API_HASH: tg.TELEGRAM_API_HASH, BEATGALER_MASTER_SESSION: fs.readFileSync(path.join(CRED, 'master-session.txt'), 'utf8').trim() });

const original = process.argv[2] ? fs.readFileSync(process.argv[2]) : null;
// Trozos de 16 bytes del audio original (lejos de la etiqueta ID3, que la importación reescribe): si alguno aparece, hay audio en claro.
const slices = original ? [0.3, 0.5, 0.7].map((f) => original.subarray(Math.floor(original.length * f), Math.floor(original.length * f) + 16)) : [];

const step = (name) => process.stderr.write(`step ${name}\n`);
const bounded = (name, promise, ms = 45000) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(Object.assign(new Error(`${name} sin respuesta en ${ms} ms`), { code: 'TGCHECK_TIMEOUT' })), ms).unref())]);

(async () => {
  const { Pool } = require(R + 'node_modules/pg');
  const { acquireMasterLock } = require(R + 'master-storage');
  const { TelegramClient } = require(R + 'node_modules/telegram');
  const { StringSession } = require(R + 'node_modules/telegram/sessions');
  const pool = new Pool({ connectionString: cfg.databaseUrl, max: 2 }); pool.on('error', () => {});
  let unlock = null; let client = null; let code = 0;
  try {
    const drawer = (await pool.query("SELECT drawer_id, chat_id, master_id FROM transport_drawers WHERE state IN ('OPEN', 'SEALED')")).rows[0];
    if (!drawer || !d.chats.map(String).includes(String(drawer.chat_id))) throw new Error('STOP-ISOLATION: sin cajón vivo dentro del descriptor');
    const sql = new Map((await pool.query('SELECT message_id, document_id, status FROM catalog_media_objects WHERE chat_id = $1', [drawer.chat_id])).rows.map((r) => [Number(r.message_id), r]));
    const baselineFile = path.join(L.STATE_DIR, 'baseline.json');
    const baseline = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : null;
    const minId = baseline && String(baseline.chatId) === String(drawer.chat_id) ? Number(baseline.lastMessageId) : null;
    unlock = await acquireMasterLock(pool);
    client = new TelegramClient(new StringSession(process.env.BEATGALER_MASTER_SESSION), Number(process.env.TELEGRAM_API_ID), process.env.TELEGRAM_API_HASH, { connectionRetries: 1, autoReconnect: false });
    client.setLogLevel?.('none'); await bounded('conexión', client.connect());
    const me = await bounded('identidad', client.getMe());
    if (String(me.id) !== String(d.master.telegramUserId)) throw Object.assign(new Error('MASTER distinto del descriptor'), { code: 'MASTER_MISMATCH' });
    step('master');
    const channel = await bounded('canal', client.getInputEntity(drawer.chat_id)); step('canal');
    const recent = minId === null ? [] : await bounded("mensajes", client.getMessages(channel, { limit: 100, minId })); step(`mensajes ${recent.length}`);
    const referenced = [...sql.keys()].filter((id) => !recent.some((m) => Number(m.id) === id));
    const extra = referenced.length ? await bounded("mensajes por id", client.getMessages(channel, { ids: referenced })) : [];
    step(`mensajes por id ${extra.length}`);
    const out = [];
    for (const m of [...recent, ...extra].filter(Boolean).sort((a, b) => a.id - b.id)) {
      const doc = m.media && m.media.document;
      if (!doc) { out.push({ msg: m.id, document: false, text: Boolean(m.message) }); continue; }
      const name = (doc.attributes || []).find((a) => a.className === 'DocumentAttributeFilename');
      step(`documento ${m.id} dc=${doc.dcId}`);
      const bytes = await bounded(`descarga ${m.id}`, (async () => { const parts = []; for await (const piece of client.iterDownload({ file: m.media, requestSize: 512 * 1024 })) parts.push(Buffer.from(piece)); return Buffer.concat(parts); })(), 90000);
      const row = sql.get(Number(m.id));
      const plainHeader = (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
      out.push({ msg: m.id, fileName: name ? name.fileName : null, mime: doc.mimeType, size: Number(doc.size), bytesRead: bytes.length, inSql: Boolean(row), documentIdSqlMatches: row ? String(row.document_id) === String(doc.id) : null,
        audioAttribute: (doc.attributes || []).some((a) => a.className === 'DocumentAttributeAudio'), plainHeader, originalSliceFound: slices.some((s) => bytes.includes(s)), caption: String(m.message || '').replace(/[0-9a-f-]{36}/g, '#') });
    }
    const docs = out.filter((x) => x.document !== false);
    const bad = docs.filter((x) => !/^[^\\/]+\.bin$/.test(String(x.fileName)) || x.mime !== 'application/octet-stream' || x.audioAttribute || x.plainHeader || x.originalSliceFound || x.documentIdSqlMatches === false);
    const missing = [...sql.keys()].filter((id) => !docs.some((x) => x.msg === id));
    console.log(JSON.stringify({ chat: String(drawer.chat_id), afterMessage: minId, messages: out.length, documents: docs.length, sqlObjects: sql.size, sqlMissingInTelegram: missing, notEncryptedBin: bad.length, verdict: docs.length > 0 && !bad.length && !missing.length ? 'PASS' : 'FAIL', items: out }, null, 1).replace(TOKEN_RE, '<redacted>'));
    if (bad.length || missing.length || !docs.length) code = 1;
  } catch (e) { console.error('real-tgcheck ERROR', String(e && (e.code || e.message)).replace(TOKEN_RE, '<redacted>')); code = 4; } finally {
    if (client) await bounded('cierre', client.disconnect(), 15000).catch(() => {});
    if (unlock) await unlock().catch(() => {});
    await pool.end().catch(() => {});
  }
  process.exit(code);
})();
