'use strict';
// M1 (Ola 2) · LAB REAL: T1 move-to-drawers (cloud-server/operator/move-to-drawers.js) sobre la base del LAB, con la MISMA CLI, su sesión
// MASTER sin acotar y su cerrojo MASTER. Solo cambian la confirmación de --apply (sin terminal: LAB_CONFIRM=<objetivo exacto>) y de dónde
// salen las credenciales (LAB_REAL_CRED_DIR, por ruta y solo en memoria) y el anillo de claves (el del LAB, lab.env.json).
// Exige LAB_REAL=1, descriptor vigente y que todo chat de biblioteca y de cajón sea del descriptor.
//   LAB_REAL=1 LAB_REAL_DESCRIPTOR=… BEATGALER_T11_SANDBOX_APPROVAL=… LAB_REAL_CRED_DIR=… node scripts/catalog-lab/real-move.cjs [--user <id>] [--apply]
const fs = require('node:fs');
const path = require('node:path');
const L = require('./lab-env.cjs');
const R = path.join(L.ROOT, 'cloud-server') + '/';
const { loadDescriptor, TOKEN_RE } = require(path.join(L.ROOT, 'scripts', 'catalog-transport-sandbox.cjs'));

if (process.env.LAB_REAL !== '1') throw new Error('real-move: LAB_REAL=1 requerido');
const d = loadDescriptor(process.env.LAB_REAL_DESCRIPTOR, { env: process.env, execute: true });
const cfg = JSON.parse(fs.readFileSync(L.CFG_FILE, 'utf8'));
if (!new RegExp(`@127\\.0\\.0\\.1:${cfg.db.port}/lab_br_`).test(cfg.databaseUrl)) throw new Error('real-move: la base no es la del LAB');
const CRED = path.resolve(process.env.LAB_REAL_CRED_DIR || path.join(L.ROOT, 'cloud-server'));
const readKv = (file) => { const out = {}; for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/); if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim(); } return out; };
const tg = readKv(path.join(CRED, '.env.telegram-test'));
if (String(tg.BEATGALER_TEST_MASTER_USERNAME || '').toLowerCase() !== d.master.username.toLowerCase()) throw new Error('STOP-ISOLATION: MASTER local distinto del descriptor');
Object.assign(process.env, cfg.env, { TELEGRAM_API_ID: String(tg.TELEGRAM_API_ID), TELEGRAM_API_HASH: tg.TELEGRAM_API_HASH, BEATGALER_MASTER_SESSION: fs.readFileSync(path.join(CRED, 'master-session.txt'), 'utf8').trim() });

const { Pool } = require(R + 'node_modules/pg');
const { createMoveToDrawersCli, openMasterSession } = require(R + 'operator/move-to-drawers');
const { resolveSecretEnvelopeKeyring } = require(R + 'secret-envelope-provider');
const { getRuntimeEnv } = require(R + 'runtime-env');

(async () => {
  const pool = new Pool({ connectionString: cfg.databaseUrl, max: 3, application_name: 'beatgaler-move-to-drawers-lab' });
  pool.on('error', () => {});
  const chats = (await pool.query("SELECT chat_id FROM catalog_library_chats UNION SELECT chat_id FROM transport_drawers")).rows.map((r) => String(r.chat_id));
  const foreign = chats.filter((c) => !d.chats.map(String).includes(c));
  if (foreign.length) { await pool.end(); throw new Error(`STOP-ISOLATION: chats fuera del descriptor: ${foreign.join(',')}`); }
  const log = (event, fields) => process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields }).replace(TOKEN_RE, '<redacted>')}\n`);
  const cli = createMoveToDrawersCli({ pool, openMaster: () => openMasterSession({ pool }), loadKeyring: () => resolveSecretEnvelopeKeyring(getRuntimeEnv()), confirm: async ({ target }) => process.env.LAB_CONFIRM === target, log });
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
})().catch((e) => { console.error('real-move ERROR', String(e && e.message).replace(TOKEN_RE, '<redacted>')); process.exit(4); });
