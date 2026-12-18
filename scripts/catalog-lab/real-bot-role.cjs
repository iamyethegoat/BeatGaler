'use strict';
// B1 (Ola 3) · LAB REAL: el único bot de prueba (Bot20) cambia de papel en la base del LAB, TRANSPORT ↔ VISITOR. El LAB real tiene un solo bot y
// un arriendo de visitante exige un bot VISITOR (trigger BGN04), así que la prueba de punta a punta va en dos tiempos: el dueño sube con el bot
// TRANSPORT y, cerrado su navegador, el mismo bot pasa a VISITOR para los visitantes. Solo SQL: papel del bot, derechos de sus miembros
// (POST_ONLY ↔ READ_ONLY) y fin de sus arriendos vivos. Los derechos en Telegram los cambia después el monitor de siempre
// (`real-drawers.cjs monitor --apply`: ve la deriva y MASTER vuelve a nombrar al bot con los derechos de su papel).
// Producción no cambia papeles así: allí hay bots distintos para cada papel. Exige LAB_REAL=1, descriptor vigente y la base del LAB.
//   LAB_REAL=1 LAB_REAL_DESCRIPTOR=… BEATGALER_T11_SANDBOX_APPROVAL=… node scripts/catalog-lab/real-bot-role.cjs VISITOR|TRANSPORT
const fs = require('node:fs');
const path = require('node:path');
const L = require('./lab-env.cjs');
const R = path.join(L.ROOT, 'cloud-server') + '/';
const { loadDescriptor } = require(path.join(L.ROOT, 'scripts', 'catalog-transport-sandbox.cjs'));

const RIGHTS = { TRANSPORT: 'POST_ONLY', VISITOR: 'READ_ONLY' };
const role = process.argv[2];
if (!Object.hasOwn(RIGHTS, role)) { console.error('uso: real-bot-role.cjs VISITOR|TRANSPORT'); process.exit(2); }
if (process.env.LAB_REAL !== '1') throw new Error('real-bot-role: LAB_REAL=1 requerido');
const d = loadDescriptor(process.env.LAB_REAL_DESCRIPTOR, { env: process.env, execute: true });
const cfg = JSON.parse(fs.readFileSync(L.CFG_FILE, 'utf8'));
if (!new RegExp(`@127\\.0\\.0\\.1:${cfg.db.port}/lab_br_`).test(cfg.databaseUrl)) throw new Error('real-bot-role: la base no es la del LAB');

(async () => {
  const { Pool } = require(R + 'node_modules/pg');
  const pool = new Pool({ connectionString: cfg.databaseUrl, max: 1 });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const bots = (await c.query('SELECT id, role, telegram_user_id FROM transport_bots FOR UPDATE')).rows;
    if (bots.length !== 1 || bots[0].id !== d.bot.id || String(bots[0].telegram_user_id) !== String(d.bot.telegramUserId)) throw new Error('STOP-ISOLATION: la base no tiene exactamente el bot del descriptor');
    const ended = await c.query("UPDATE direct_session_leases SET status = 'RELEASED', released_at = now() WHERE bot_id = $1 AND status IN ('RESERVED', 'ACTIVE')", [d.bot.id]);
    await c.query('UPDATE transport_bots SET role = $2, updated_at = now() WHERE id = $1', [d.bot.id, role]);
    const members = await c.query("UPDATE transport_drawer_members SET rights = $2 WHERE bot_id = $1 AND state <> 'REMOVED'", [d.bot.id, RIGHTS[role]]);
    await c.query('COMMIT');
    console.log(JSON.stringify({ bot: d.bot.id, from: bots[0].role, role, rights: RIGHTS[role], members: members.rowCount, leasesEnded: ended.rowCount, next: 'real-drawers.cjs monitor --apply' }));
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); await pool.end().catch(() => {}); }
})().catch((e) => { console.error('real-bot-role ERROR', e.message); process.exit(1); });
