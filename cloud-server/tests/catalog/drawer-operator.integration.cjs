'use strict';
// Ola 2 · S5 — operador de cajones contra PostgreSQL real aislado (`node scripts/catalog-check.cjs T17`) y un MASTER doble (sin Telegram):
// SQL antes que Telegram (el miembro ya está PENDING/MISSING cuando llega el EditAdmin y no hay transacción abierta), simulación sin
// efectos, un EditAdmin cada 2 s, derechos por papel, abrir y sellar un cajón, el monitor marca MISSING y repara, el registro de admins
// se atribuye por arriendo y la CLI. FAKE: no es evidencia de Telegram real (eso es M1).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const op = require('../../drawer-operator.js');
const { createDrawersCli } = require('../../operator/drawers-cli.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();

const TG = Object.freeze({ Bot20: '1020', Bot21: '1021', Bot22: '1022', Bot23: '1023' });
const MASTER_TG = '999';
const ACTION = ['changeInfo', 'postMessages', 'editMessages', 'deleteMessages', 'banUsers', 'inviteUsers', 'pinMessages', 'addAdmins',
  'anonymous', 'manageCall', 'manageTopics', 'postStories', 'editStories', 'deleteStories'];
const granted = (rights) => ACTION.filter((r) => rights && rights[r] === true);
const rpcError = (message) => Object.assign(new Error(message), { errorMessage: message });

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 4 });
  try {
    await mig.applyMigrations(pool);
    for (const id of Object.keys(TG)) await pool.query('INSERT INTO transport_bots(id) VALUES ($1)', [id]);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}

// MASTER doble: canales con sus admins y un registro de cada RPC con el estado SQL del miembro en ese momento.
function fakeMaster(pool, clock) {
  const channels = new Map(); let next = 7_000_000_001n;
  const timeline = []; const failEdit = new Map(); let adminLog = [];
  const byUsername = new Map(Object.entries(TG).map(([botId, id]) => [`${botId.toLowerCase()}_bot`, id]));
  const botOf = (tg) => Object.keys(TG).find((b) => TG[b] === String(tg));
  const chOf = (entity) => { const c = channels.get(String(entity.id)); if (!c) throw rpcError('CHANNEL_INVALID'); return c; };
  const client = {
    async *iterDialogs() { for (const id of channels.keys()) yield { entity: { className: 'Channel', id: bigInt(id) } }; },
    async getEntity(name) { const id = byUsername.get(String(name).replace(/^@/, '')); if (!id) throw rpcError('USERNAME_NOT_OCCUPIED'); return { className: 'User', id: bigInt(id) }; },
    async invoke(req) {
      const entry = { rpc: req.className, at: clock.now(), busy: pool.totalCount - pool.idleCount };
      timeline.push(entry);
      if (req.className === 'channels.CreateChannel') {
        const id = String(next++); channels.set(id, { title: req.title, broadcast: req.broadcast, admins: new Map() });
        return { chats: [{ className: 'Channel', id: bigInt(id), accessHash: bigInt(5) }] };
      }
      const ch = chOf(req.channel);
      if (req.className === 'channels.EditAdmin') {
        const tg = String(req.userId.id); entry.botId = botOf(tg); entry.rights = granted(req.adminRights); entry.other = req.adminRights.other === true;
        entry.sqlState = (await pool.query("SELECT m.state FROM transport_drawer_members m JOIN transport_drawers d ON d.drawer_id = m.drawer_id WHERE d.chat_id = $1 AND m.bot_id = $2", [`-100${req.channel.id}`, entry.botId])).rows[0]?.state ?? null;
        if (failEdit.has(entry.botId)) throw rpcError(failEdit.get(entry.botId));
        // Como Telegram real (M1): todo admin de canal vuelve también con banUsers y other.
        if (!entry.rights.length && !entry.other) ch.admins.delete(tg); else ch.admins.set(tg, { ...req.adminRights, banUsers: true, other: true });
        return {};
      }
      if (req.className === 'channels.GetParticipant') {
        const tg = String(req.participant.id); const rights = ch.admins.get(tg);
        if (!rights) throw rpcError('USER_NOT_PARTICIPANT');
        return { participant: { className: 'ChannelParticipantAdmin', userId: bigInt(tg), adminRights: rights } };
      }
      if (req.className === 'channels.GetParticipants') {
        return { participants: [{ className: 'ChannelParticipantCreator', userId: bigInt(MASTER_TG), adminRights: {} },
          ...[...ch.admins].map(([tg, rights]) => ({ className: 'ChannelParticipantAdmin', userId: bigInt(tg), adminRights: rights }))] };
      }
      if (req.className === 'channels.GetAdminLog') return { events: adminLog, chats: [], users: [] };
      throw rpcError(`UNEXPECTED_${req.className}`);
    },
  };
  const port = op.createMasterPort({ client, masterId: 'Master01', botIdentity: async (botId) => ({ username: `${botId.toLowerCase()}_bot`, telegramUserId: TG[botId] }) });
  return { client, port, channels, timeline, failEdit, setAdminLog: (events) => { adminLog = events; }, channelOf: (chatId) => channels.get(String(chatId).replace(/^-100/, '')) };
}
function fakeClock() { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; }, advance: (ms) => { t += ms; } }; }
const rpcs = (m, name) => m.timeline.filter((e) => e.rpc === name);
const rejects = (p, code) => assert.rejects(p, (e) => { assert.equal(e.code, code, `código esperado ${code}, recibido ${e.code}: ${e.message}`); return true; });
const tableHash = async (pool) => {
  const out = {};
  for (const t of ['transport_drawer_families', 'transport_drawers', 'transport_drawer_members', 'transport_bots', 'drawer_membership_events']) {
    out[t] = (await pool.query(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`)).rows[0].h;
  }
  return JSON.stringify(out);
};
const member = async (pool, drawerId, botId) => (await pool.query('SELECT state, rights, repair_attempts, verified_at IS NOT NULL AS verified FROM transport_drawer_members WHERE drawer_id = $1 AND bot_id = $2', [drawerId, botId])).rows[0];

// Familia A con un cajón OPEN: Bot20 y Bot21 TRANSPORT, Bot22 VISITOR.
async function openFamily(pool) {
  const clock = fakeClock(); const m = fakeMaster(pool, clock);
  const o = op.createDrawerOperator({ pool, master: m.port, now: clock.now, sleep: clock.sleep });
  const d = await o.createDrawer({ familyId: 'A' });
  await o.addBots({ drawerId: d.drawerId, botIds: ['Bot20', 'Bot21'], role: 'TRANSPORT' });
  await o.addBots({ drawerId: d.drawerId, botIds: ['Bot22'], role: 'VISITOR' });
  await o.openDrawer({ drawerId: d.drawerId });
  return { clock, m, o, d };
}

test('crear, añadir bots y abrir: simulación sin efectos, SQL antes que Telegram, un EditAdmin cada 2 s y derechos por papel', () => withDb(async (pool) => {
  const clock = fakeClock(); const m = fakeMaster(pool, clock);
  const o = op.createDrawerOperator({ pool, master: m.port, now: clock.now, sleep: clock.sleep });
  const before = await tableHash(pool);
  const dry = await o.createDrawer({ familyId: 'A', dryRun: true });
  assert.equal(dry.createsFamily, true);
  assert.equal(await tableHash(pool), before); assert.equal(m.timeline.length, 0, 'la simulación no toca Telegram');

  const d = await o.createDrawer({ familyId: 'A' });
  assert.match(d.drawerId, /^dr-A-[0-9a-f]{10}$/); assert.match(d.chatId, /^-1007000000001$/);
  assert.deepEqual((await pool.query('SELECT family_id, state, master_id FROM transport_drawers WHERE drawer_id = $1', [d.drawerId])).rows[0], { family_id: 'A', state: 'PROVISIONING', master_id: 'Master01' });
  assert.equal((await pool.query("SELECT state FROM transport_drawer_families WHERE family_id = 'A'")).rows[0].state, 'ACTIVE');
  assert.equal(m.channelOf(d.chatId).broadcast, true);

  const snap = await tableHash(pool); const calls = m.timeline.length;
  const plan = await o.addBots({ drawerId: d.drawerId, botIds: ['Bot20', 'Bot21'], role: 'TRANSPORT', dryRun: true });
  assert.deepEqual([plan.add, plan.editAdminCalls, plan.minSeconds], [['Bot20', 'Bot21'], 2, 2]);
  assert.equal(await tableHash(pool), snap); assert.equal(m.timeline.length, calls);

  const added = await o.addBots({ drawerId: d.drawerId, botIds: ['Bot20', 'Bot21'], role: 'TRANSPORT' });
  assert.deepEqual([added.active, added.failed], [['Bot20', 'Bot21'], []]);
  const visitor = await o.addBots({ drawerId: d.drawerId, botIds: ['Bot22'], role: 'VISITOR' });
  assert.deepEqual(visitor.active, ['Bot22']);
  const edits = rpcs(m, 'channels.EditAdmin');
  assert.deepEqual(edits.map((e) => e.botId), ['Bot20', 'Bot21', 'Bot22']);
  for (const e of edits) {
    assert.equal(e.sqlState, 'PENDING', `${e.botId}: el miembro ya estaba en SQL (no elegible) antes del EditAdmin`);
    assert.equal(e.busy, 0, 'ninguna transacción abierta durante la llamada a Telegram');
  }
  for (let i = 1; i < edits.length; i++) assert.ok(edits[i].at - edits[i - 1].at >= 2_000, `EditAdmin ${i}: ${edits[i].at - edits[i - 1].at} ms`);
  assert.deepEqual(edits.map((e) => [e.rights, e.other]), [[['postMessages'], false], [['postMessages'], false], [[], true]]);
  assert.deepEqual((await pool.query('SELECT bot_id, state, rights FROM transport_drawer_members WHERE drawer_id = $1 ORDER BY bot_id', [d.drawerId])).rows,
    [{ bot_id: 'Bot20', state: 'ACTIVE', rights: 'POST_ONLY' }, { bot_id: 'Bot21', state: 'ACTIVE', rights: 'POST_ONLY' }, { bot_id: 'Bot22', state: 'ACTIVE', rights: 'READ_ONLY' }]);
  assert.deepEqual((await pool.query("SELECT id, role, family_id, telegram_user_id FROM transport_bots WHERE id IN ('Bot20', 'Bot22') ORDER BY id")).rows,
    [{ id: 'Bot20', role: 'TRANSPORT', family_id: 'A', telegram_user_id: '1020' }, { id: 'Bot22', role: 'VISITOR', family_id: 'A', telegram_user_id: '1022' }]);
  assert.deepEqual((await o.addBots({ drawerId: d.drawerId, botIds: ['Bot20'], role: 'TRANSPORT' })).alreadyActive, ['Bot20'], 'repetir no vuelve a llamar a Telegram');
  assert.equal(rpcs(m, 'channels.EditAdmin').length, 3);
  await rejects(o.addBots({ drawerId: d.drawerId, botIds: ['Bot22'], role: 'TRANSPORT' }), 'BOT_ROLE_MISMATCH');
  await rejects(o.addBots({ drawerId: d.drawerId, botIds: ['Nope'], role: 'TRANSPORT' }), 'BOT_UNKNOWN');
  await rejects(o.addBots({ drawerId: d.drawerId, botIds: ['Bot23'], role: 'FORWARDER' }), 'DRAWER_ROLE_INVALID');

  const openSnap = await tableHash(pool);
  assert.deepEqual(await o.openDrawer({ drawerId: d.drawerId, dryRun: true }), { dryRun: true, drawerId: d.drawerId, chatId: d.chatId, from: 'PROVISIONING', to: 'OPEN', transportBots: 2 });
  assert.equal(await tableHash(pool), openSnap);
  assert.equal((await o.openDrawer({ drawerId: d.drawerId })).changed, true);
  assert.equal((await o.openDrawer({ drawerId: d.drawerId })).changed, false);
  assert.equal((await pool.query('SELECT state, opened_at IS NOT NULL AS opened FROM transport_drawers WHERE drawer_id = $1', [d.drawerId])).rows[0].opened, true);

  // Un segundo cajón con menos bots dejaría a Bot21 y Bot22 fuera de la familia: no se abre.
  const d2 = await o.createDrawer({ familyId: 'A' });
  await o.addBots({ drawerId: d2.drawerId, botIds: ['Bot20'], role: 'TRANSPORT' });
  await assert.rejects(o.openDrawer({ drawerId: d2.drawerId }), (e) => { assert.equal(e.code, 'DRAWER_MEMBERS_INCOMPLETE'); assert.deepEqual(e.detail.missingFamilyBots, ['Bot21', 'Bot22']); return true; });
  const d3 = await o.createDrawer({ familyId: 'A' });
  await rejects(o.openDrawer({ drawerId: d3.drawerId }), 'DRAWER_MEMBERS_INCOMPLETE');
}));

test('sellar: OPEN → SEALED solo en SQL, idempotente, con motivo; la simulación no cambia nada', () => withDb(async (pool) => {
  const { m, o, d } = await openFamily(pool);
  const calls = m.timeline.length; const snap = await tableHash(pool);
  await rejects(o.sealDrawer({ drawerId: d.drawerId, reason: ' ' }), 'DRAWER_SEAL_REASON_REQUIRED');
  assert.deepEqual(await o.sealDrawer({ drawerId: d.drawerId, reason: 'lleno', dryRun: true }), { dryRun: true, drawerId: d.drawerId, chatId: d.chatId, from: 'OPEN', to: 'SEALED', reason: 'lleno', openLeft: 0 });
  assert.equal(await tableHash(pool), snap);
  const sealed = await o.sealDrawer({ drawerId: d.drawerId, reason: 'lleno' });
  assert.deepEqual([sealed.state, sealed.changed, sealed.openLeft], ['SEALED', true, 0]);
  assert.equal((await pool.query('SELECT sealed_at IS NOT NULL AS s FROM transport_drawers WHERE drawer_id = $1', [d.drawerId])).rows[0].s, true);
  assert.equal((await o.sealDrawer({ drawerId: d.drawerId, reason: 'otra vez' })).changed, false);
  await rejects(o.openDrawer({ drawerId: d.drawerId }), 'DRAWER_STATE_INVALID');
  const fresh = await o.createDrawer({ familyId: 'A' });
  await rejects(o.sealDrawer({ drawerId: fresh.drawerId, reason: 'x' }), 'DRAWER_STATE_INVALID');
  assert.equal(m.timeline.length, calls + 1, 'sellar no llama a Telegram (la única llamada es crear el cajón nuevo)');
}));

test('monitor: un bot ausente pasa a MISSING en SQL antes de repararlo; los derechos cambiados se corrigen; un fallo deja MISSING', () => withDb(async (pool) => {
  const { m, o, d, clock } = await openFamily(pool);
  m.channelOf(d.chatId).admins.delete(TG.Bot21);
  const snap = await tableHash(pool); const calls = rpcs(m, 'channels.EditAdmin').length;
  const dry = await o.monitorOnce({ dryRun: true });
  assert.deepEqual(dry.missing, [{ drawerId: d.drawerId, botId: 'Bot21' }]);
  assert.equal(await tableHash(pool), snap); assert.equal(rpcs(m, 'channels.EditAdmin').length, calls, 'la simulación no repara');

  clock.advance(60_000);
  const r = await o.monitorOnce();
  assert.deepEqual([r.missing, r.repaired, r.failed], [[{ drawerId: d.drawerId, botId: 'Bot21' }], [{ drawerId: d.drawerId, botId: 'Bot21' }], []]);
  const repair = rpcs(m, 'channels.EditAdmin').at(-1);
  assert.deepEqual([repair.botId, repair.sqlState, repair.busy], ['Bot21', 'MISSING', 0], 'MISSING en SQL (fuera de la selección) antes de tocar Telegram');
  assert.deepEqual(await member(pool, d.drawerId, 'Bot21'), { state: 'ACTIVE', rights: 'POST_ONLY', repair_attempts: 1, verified: true });
  assert.deepEqual((await pool.query('SELECT kind FROM drawer_membership_events WHERE drawer_id = $1 AND bot_id = $2 ORDER BY event_id', [d.drawerId, 'Bot21'])).rows.map((x) => x.kind), ['MISSING', 'READDED']);

  // Derechos de más (puede borrar): REPAIRING y RIGHTS_DRIFT; MASTER lo deja en solo publicar.
  const wide = op.drawerAdminRights('TRANSPORT'); wide.deleteMessages = true;
  m.channelOf(d.chatId).admins.set(TG.Bot20, wide);
  clock.advance(60_000);
  const drift = await o.monitorOnce();
  assert.deepEqual(drift.drift, [{ drawerId: d.drawerId, botId: 'Bot20' }]);
  const fix = rpcs(m, 'channels.EditAdmin').at(-1);
  assert.deepEqual([fix.botId, fix.sqlState, fix.rights], ['Bot20', 'REPAIRING', ['postMessages']]);
  assert.equal(m.channelOf(d.chatId).admins.get(TG.Bot20).deleteMessages, false);
  assert.equal((await member(pool, d.drawerId, 'Bot20')).state, 'ACTIVE');

  // MASTER no puede reparar: el bot sigue MISSING (no elegible) y lo cuenta.
  m.channelOf(d.chatId).admins.delete(TG.Bot22); m.failEdit.set('Bot22', 'CHAT_ADMIN_REQUIRED');
  clock.advance(60_000);
  const bad = await o.monitorOnce();
  assert.deepEqual(bad.failed, [{ drawerId: d.drawerId, botId: 'Bot22', code: 'CHAT_ADMIN_REQUIRED' }]);
  assert.deepEqual(await member(pool, d.drawerId, 'Bot22'), { state: 'MISSING', rights: 'READ_ONLY', repair_attempts: 1, verified: true });
  m.failEdit.clear(); clock.advance(60_000);
  assert.deepEqual((await o.monitorOnce()).repaired, [{ drawerId: d.drawerId, botId: 'Bot22' }]);
  assert.deepEqual(await member(pool, d.drawerId, 'Bot22'), { state: 'ACTIVE', rights: 'READ_ONLY', repair_attempts: 2, verified: true });

  // FLOOD_WAIT de MASTER: se para la pasada y lo dice.
  m.channelOf(d.chatId).admins.delete(TG.Bot20); m.channelOf(d.chatId).admins.delete(TG.Bot21); m.failEdit.set('Bot20', 'FLOOD_WAIT_30');
  clock.advance(60_000);
  const flood = await o.monitorOnce();
  assert.deepEqual(flood.stoppedBy, { code: 'FLOOD_WAIT', retryAfterMs: 30_000 });
  assert.equal(rpcs(m, 'channels.EditAdmin').at(-1).botId, 'Bot20', 'tras el FLOOD_WAIT no hay más EditAdmin');
  assert.deepEqual([(await member(pool, d.drawerId, 'Bot20')).state, (await member(pool, d.drawerId, 'Bot21')).state], ['MISSING', 'MISSING']);
  const all = rpcs(m, 'channels.EditAdmin');
  for (let i = 1; i < all.length; i++) assert.ok(all[i].at - all[i - 1].at >= 2_000);
}));

test('registro de admins: borrados de un bot atribuidos a los arriendos de ese momento; repetirlo no duplica', () => withDb(async (pool) => {
  const { m, o, d } = await openFamily(pool);
  const at = new Date('2026-12-16T10:00:00Z');
  const lease = async (userId, botId, from, to, status = 'RELEASED') => pool.query(`INSERT INTO direct_session_leases(session_id, user_id, web_session_hash, bot_id, family_id, status, created_at, expires_at, released_at)
    VALUES ($1, $2, $3, $4, 'A', $5, $6, $7, $7)`, [`ds-${crypto.randomUUID()}`, userId, crypto.createHash('sha256').update(userId).digest('hex'), botId, status, from, to]);
  await lease('u-evil', 'Bot21', new Date(at - 60_000), new Date(+at + 60_000));
  await lease('u-before', 'Bot21', new Date(at - 3_600_000), new Date(at - 1_800_000));
  await lease('u-other-bot', 'Bot20', new Date(at - 60_000), new Date(+at + 60_000));
  // Liberado antes del borrado, pero con la clave temporal aún viva (expires_at posterior): también es sospechoso.
  await pool.query(`INSERT INTO direct_session_leases(session_id, user_id, web_session_hash, bot_id, family_id, status, created_at, expires_at, released_at)
    VALUES ($1, 'u-released', $2, 'Bot21', 'A', 'RELEASED', $3, $4, $5)`, [`ds-${crypto.randomUUID()}`, crypto.createHash('sha256').update('u-released').digest('hex'), new Date(at - 120_000), new Date(+at + 60_000), new Date(at - 30_000)]);
  const ev = (id, tg, className, extra = {}) => ({ id: bigInt(id), date: Math.floor(at / 1000), userId: bigInt(tg), action: { className, ...extra } });
  m.setAdminLog([
    ev(12, TG.Bot21, 'ChannelAdminLogEventActionDeleteMessage', { message: { id: 77 } }),
    ev(11, TG.Bot21, 'ChannelAdminLogEventActionParticipantLeave'),
    ev(10, MASTER_TG, 'ChannelAdminLogEventActionDeleteMessage', { message: { id: 78 } }),
  ]);
  const dry = await o.readAdminLog({ drawerId: d.drawerId, dryRun: true });
  assert.deepEqual(dry.events.map((e) => [e.kind, e.botId, e.messageId, e.suspects]), [['ADMIN_LOG_DELETE', 'Bot21', 77, ['u-evil', 'u-released']], ['ADMIN_LOG_LEAVE', 'Bot21', null, ['u-evil', 'u-released']]]);
  assert.deepEqual([dry.recorded, dry.ignored], [0, 1], 'lo que hace MASTER no se atribuye');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM drawer_membership_events')).rows[0].n, 0);
  assert.equal((await o.readAdminLog({ drawerId: d.drawerId })).recorded, 2);
  assert.equal((await o.readAdminLog({ drawerId: d.drawerId })).recorded, 0, 'mismo evento de Telegram, sin duplicar');
  const rows = (await pool.query("SELECT kind, bot_id, message_id::int AS message_id, observed_at, detail FROM drawer_membership_events WHERE kind LIKE 'ADMIN_LOG_%' ORDER BY event_id")).rows;
  assert.deepEqual(rows.map((r) => [r.kind, r.bot_id, r.message_id, r.observed_at.toISOString(), JSON.parse(r.detail).suspects]),
    [['ADMIN_LOG_DELETE', 'Bot21', 77, at.toISOString(), ['u-evil', 'u-released']], ['ADMIN_LOG_LEAVE', 'Bot21', null, at.toISOString(), ['u-evil', 'u-released']]]);
}));

test('CLI contra SQL real: simulación sin efectos; --apply sin confirmar no cambia nada; confirmado abre el cajón', () => withDb(async (pool) => {
  const clock = fakeClock(); const m = fakeMaster(pool, clock);
  const o = op.createDrawerOperator({ pool, master: m.port, now: clock.now, sleep: clock.sleep });
  const d = await o.createDrawer({ familyId: 'A' });
  await o.addBots({ drawerId: d.drawerId, botIds: ['Bot20'], role: 'TRANSPORT' });
  let answer = false; let opened = 0;
  const cli = createDrawersCli({ pool, openMaster: async () => { opened++; return { port: m.port, close: async () => {} }; }, confirm: async () => answer, now: clock.now, sleep: clock.sleep });
  const snap = await tableHash(pool);
  const dry = await cli.run(['open-drawer', '--drawer', d.drawerId]);
  assert.deepEqual([dry.exitCode, dry.result.mode, dry.result.plan.to], [0, 'dry-run', 'OPEN']);
  await assert.rejects(cli.run(['open-drawer', '--drawer', d.drawerId, '--apply']), (e) => cli.describeError(e).code === 'NOT_CONFIRMED');
  assert.equal(await tableHash(pool), snap);
  answer = true;
  assert.equal((await cli.run(['open-drawer', '--drawer', d.drawerId, '--apply'])).result.result.state, 'OPEN');
  assert.equal(opened, 0, 'abrir un cajón no necesita MASTER');
  const status = (await cli.run(['status'])).result;
  assert.deepEqual(status.drawers.map((x) => [x.drawer_id, x.state, x.members]), [[d.drawerId, 'OPEN', { ACTIVE: 1 }]]);
  await assert.rejects(cli.run(['seal-drawer', '--drawer', 'dr-nope', '--reason', 'x']), (e) => { const x = cli.describeError(e); return x.code === 'DRAWER_UNKNOWN' && x.exit_code === 3; });
}));
