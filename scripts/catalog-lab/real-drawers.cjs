'use strict';
// M1 (Ola 2) · LAB REAL: drawers-cli (cloud-server/operator/drawers-cli.js) sobre la base del LAB y la sesión MASTER de pruebas.
// Es la misma CLI (createDrawersCli + openMasterSession, con su cerrojo MASTER); solo cambian la confirmación de --apply y de dónde salen las
// credenciales: sin terminal, --apply se confirma con LAB_CONFIRM=<destino exacto> (si no coincide, NOT_CONFIRMED y nada cambia).
// Credenciales: LAB_REAL_CRED_DIR (archivos ignorados por Git), leídas por ruta y solo en la memoria de este proceso. Exige LAB_REAL=1, un
// descriptor T11-SANDBOX vigente con su aprobación y que todo cajón esté en un chat del descriptor.
//   LAB_REAL=1 LAB_REAL_DESCRIPTOR=… BEATGALER_T11_SANDBOX_APPROVAL=… LAB_REAL_CRED_DIR=… node scripts/catalog-lab/real-drawers.cjs <comando> [opciones] [--apply]
const fs = require('node:fs');
const path = require('node:path');
const L = require('./lab-env.cjs');
const R = path.join(L.ROOT, 'cloud-server') + '/';
const { loadDescriptor, TOKEN_RE } = require(path.join(L.ROOT, 'scripts', 'catalog-transport-sandbox.cjs'));

if (process.env.LAB_REAL !== '1') throw new Error('real-drawers: LAB_REAL=1 requerido');
const d = loadDescriptor(process.env.LAB_REAL_DESCRIPTOR, { env: process.env, execute: true });
const cfg = JSON.parse(fs.readFileSync(L.CFG_FILE, 'utf8'));
if (!new RegExp(`@127\\.0\\.0\\.1:${cfg.db.port}/lab_br_`).test(cfg.databaseUrl)) throw new Error('real-drawers: la base no es la del LAB');

const CRED = path.resolve(process.env.LAB_REAL_CRED_DIR || path.join(L.ROOT, 'cloud-server'));
const readKv = (file) => { const out = {}; for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/); if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim(); } return out; };
const tg = readKv(path.join(CRED, '.env.telegram-test'));
if (String(tg.BEATGALER_TEST_MASTER_USERNAME || '').toLowerCase() !== d.master.username.toLowerCase()) throw new Error('STOP-ISOLATION: MASTER local distinto del descriptor');
const poolFile = path.join(CRED, 'transport-bots.local.json');
const bots = JSON.parse(fs.readFileSync(poolFile, 'utf8')).bots;
if (bots.length !== 1 || bots[0].id !== d.bot.id || String(bots[0].telegram_user_id) !== String(d.bot.telegramUserId)) throw new Error('STOP-ISOLATION: el pool local no contiene exactamente el bot del descriptor');
Object.assign(process.env, { TELEGRAM_API_ID: String(tg.TELEGRAM_API_ID), TELEGRAM_API_HASH: tg.TELEGRAM_API_HASH, BEATGALER_MASTER_SESSION: fs.readFileSync(path.join(CRED, 'master-session.txt'), 'utf8').trim(), TRANSPORT_BOTS_FILE: poolFile });

const { Pool } = require(R + 'node_modules/pg');
const { createDrawersCli } = require(R + 'operator/drawers-cli');
const { openMasterSession } = require(R + 'drawer-operator');

(async () => {
  const pool = new Pool({ connectionString: cfg.databaseUrl, max: 3, application_name: 'beatgaler-drawers-cli-lab' });
  pool.on('error', () => {});
  // Ningún cajón fuera de los chats del descriptor: el LAB real no opera otros chats. create-drawer (crea un canal) solo con
  // LAB_ALLOW_CREATE_DRAWER=1, sin cajones previos: el propietario autorizó UN canal para el LAB.
  const drawersNow = (await pool.query('SELECT drawer_id, chat_id FROM transport_drawers')).rows;
  const foreign = drawersNow.filter((x) => !d.chats.map(String).includes(String(x.chat_id)));
  if (foreign.length) { await pool.end(); throw new Error(`STOP-ISOLATION: cajones con un chat fuera del descriptor: ${foreign.map((x) => x.drawer_id).join(',')}`); }
  if (process.argv.includes('create-drawer') && process.argv.includes('--apply') && (process.env.LAB_ALLOW_CREATE_DRAWER !== '1' || drawersNow.length)) { await pool.end(); throw new Error('STOP-APPROVAL: create-drawer --apply requiere LAB_ALLOW_CREATE_DRAWER=1 y ningún cajón previo'); }
  const log = (event, fields) => process.stderr.write(`${JSON.stringify({ event, ...fields }).replace(TOKEN_RE, '<redacted>')}\n`);
  const cli = createDrawersCli({ pool, openMaster: openMasterSession, confirm: async ({ target }) => process.env.LAB_CONFIRM === target, log });
  let code = 0;
  try {
    const t0 = Date.now();
    const out = await cli.run(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify({ ms: Date.now() - t0, ...out.result }, null, 2).replace(TOKEN_RE, '<redacted>')}\n`);
    code = out.exitCode;
  } catch (error) {
    const described = cli.describeError(error);
    process.stderr.write(`${JSON.stringify(described).replace(TOKEN_RE, '<redacted>')}\n`);
    code = described.exit_code;
  } finally { await pool.end().catch(() => {}); }
  process.exit(code);
})().catch((e) => { console.error('real-drawers ERROR', String(e && e.message).replace(TOKEN_RE, '<redacted>')); process.exit(4); });
