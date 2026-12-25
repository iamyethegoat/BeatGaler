'use strict';
// Ola 2 · operador de cajones (contrato §2.9). Un cajón es un canal de Telegram que guarda los bytes cifrados de muchas bibliotecas: MASTER
// lo crea y nombra admins a los bots. Cada cambio sigue el mismo orden: primero SQL (un miembro PENDING, MISSING o REPAIRING ya no es
// elegible) y después Telegram, siempre fuera de una transacción. Como mucho un EditAdmin cada 2 s por proceso.
// Lo usan la CLI de operador (operator/drawers-cli.js, simulación por defecto) y el monitor de membresía del Cloud (startMembershipMonitor).
// Ningún token sale de este módulo: MASTER encuentra al bot por su nombre público (createMasterPort/poolBotIdentity), y el alta de bots
// (syncBots) solo guarda el id del pool y la identidad pública que devuelve getMe.

const crypto = require('crypto');
const { Api } = require('telegram');
const { ELIGIBLE_BOT_SQL } = require('./catalog/drawers');
const { withMasterDeadline } = require('./master-storage-transport');
const {
  FAMILY_RE,
  DRAWER_RE,
  refuse,
  promoteInDrawer,
  rightsMatch,
  createPacer,
} = require('./drawer-rights');
const { poolBotIdentity, openMasterSession } = require('./drawer-master');
const { createDrawerMonitor, startMembershipMonitor } = require('./drawer-monitor');
const { createDrawerBots } = require('./drawer-bots');

const MASTER_RPC_TIMEOUT_MS = 30_000;

// Ids del pool del servidor (archivo TRANSPORT_BOTS_FILE, el mismo que lee el Cloud); nunca sus tokens.
const processPoolBotIds = () =>
  require('./direct-transport-control')
    .poolStatus()
    .bots.map((b) => b.id);

function createDrawerOperator({
  pool,
  master = null,
  log = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  botIdentity = poolBotIdentity,
  poolBotIds = processPoolBotIds,
  rpcTimeoutMs = MASTER_RPC_TIMEOUT_MS,
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function')
    throw new Error('the drawer operator needs a PostgreSQL pool');
  const paced = createPacer({ now, sleep });
  const needMaster = () => {
    if (!master || !master.client) throw refuse('MASTER_UNAVAILABLE', 'this step needs a MASTER Telegram session');
    return master;
  };
  const bounded = (fn) => withMasterDeadline('rpc', { rpc: rpcTimeoutMs }, fn);

  // Transacción corta; la simulación lee en una transacción READ ONLY que nunca confirma.
  async function tx(fn, { readOnly = false } = {}) {
    const client = await pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      const out = await fn(client);
      await client.query(readOnly ? 'ROLLBACK' : 'COMMIT');
      return out;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  const event = (q, { drawerId, botId = null, kind, messageId = null, at = null, detail = null }) =>
    q.query(
      `INSERT INTO drawer_membership_events(drawer_id, bot_id, kind, message_id, observed_at, detail)
        VALUES ($1, $2, $3, $4, coalesce($5::timestamptz, now()), $6)`,
      [drawerId, botId, kind, messageId, at, detail],
    );
  const checkDrawerId = (drawerId) => {
    if (!DRAWER_RE.test(String(drawerId || ''))) throw refuse('DRAWER_ID_INVALID', 'invalid drawer id');
  };
  async function drawerRow(q, drawerId, lock = false) {
    const row = (
      await q.query(
        `SELECT d.drawer_id, d.chat_id, d.family_id, d.state, f.state AS family_state, f.max_admins
          FROM transport_drawers d
          JOIN transport_drawer_families f ON f.family_id = d.family_id
          WHERE d.drawer_id = $1${lock ? ' FOR UPDATE OF d' : ''}`,
        [drawerId],
      )
    ).rows[0];
    if (!row) throw refuse('DRAWER_UNKNOWN', 'unknown drawer', { drawerId });
    return row;
  }

  // El bot ya es admin si Telegram lo dice con los derechos de su papel.
  async function promoteAndVerify(m, channel, entity, role) {
    await paced(() => bounded(() => promoteInDrawer(m.client, channel, entity, role)));
    const got = await bounded(() => m.client.invoke(new Api.channels.GetParticipant({ channel, participant: entity })));
    const p = got && got.participant;
    if (!p || p.className !== 'ChannelParticipantAdmin' || !rightsMatch(p.adminRights, role))
      throw refuse('DRAWER_RIGHTS_UNVERIFIED', 'the bot is not an admin with the rights of its role');
  }

  const deps = { pool, needMaster, bounded, tx, event, checkDrawerId, drawerRow, promoteAndVerify, botIdentity, poolBotIds, log };
  const { monitorOnce, readAdminLog } = createDrawerMonitor(deps);
  const { addBots, syncBots, addBotsToFamily, retireBot, setBotRole } = createDrawerBots(deps);

  async function createDrawer({ familyId, dryRun = false } = {}) {
    if (!FAMILY_RE.test(String(familyId || ''))) throw refuse('DRAWER_FAMILY_INVALID', 'invalid family id');
    const family = (await pool.query('SELECT state FROM transport_drawer_families WHERE family_id = $1', [familyId])).rows[0] || null;
    if (family && family.state !== 'ACTIVE')
      throw refuse('DRAWER_FAMILY_NOT_ACTIVE', 'drawers are only created in an ACTIVE family', { familyId, state: family.state });
    const drawerId = `dr-${familyId}-${crypto.randomBytes(5).toString('hex')}`;
    if (dryRun)
      return {
        dryRun: true,
        familyId,
        createsFamily: !family,
        steps: ['telegram: MASTER creates a private channel', 'sql: drawer PROVISIONING'],
      };
    const m = needMaster();
    // El chat_id solo existe después de crear el canal: aquí Telegram va primero. Un canal sin fila está vacío y no lo usa nadie.
    const created = await m.client.invoke(
      new Api.channels.CreateChannel({ title: `BeatGaler ${drawerId}`, about: '', broadcast: true, megagroup: false }),
    );
    const channel = (created && Array.isArray(created.chats) ? created.chats : []).find((chat) => chat && chat.className === 'Channel');
    if (!channel)
      throw refuse('DRAWER_CHANNEL_UNCONFIRMED', 'Telegram did not return the new channel; look for it by its title before trying again', {
        drawerId,
      });
    const chatId = `-100${channel.id.toString()}`;
    m.rememberChannel(chatId, channel);
    try {
      await tx(async (c) => {
        await c.query('INSERT INTO transport_drawer_families(family_id) VALUES ($1) ON CONFLICT (family_id) DO NOTHING', [familyId]);
        const state = (await c.query('SELECT state FROM transport_drawer_families WHERE family_id = $1 FOR SHARE', [familyId])).rows[0]
          .state;
        if (state !== 'ACTIVE') throw refuse('DRAWER_FAMILY_NOT_ACTIVE', 'the family stopped being ACTIVE', { familyId, state });
        await c.query(`INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id) VALUES ($1, $2, $3, $4)`, [
          drawerId,
          familyId,
          chatId,
          m.masterId,
        ]);
      });
    } catch (error) {
      log('drawer-register-failed', { drawerId, chatId, code: error && error.code });
      throw refuse(
        'DRAWER_REGISTER_FAILED',
        'the channel was created but its drawer row was not written; the channel is empty and unused',
        { drawerId, chatId, cause: (error && error.code) || null },
      );
    }
    log('drawer-created', { drawerId, chatId, familyId });
    return { drawerId, chatId, familyId, state: 'PROVISIONING' };
  }

  // PROVISIONING → OPEN: todos sus miembros ACTIVE, al menos un TRANSPORT, y ningún bot que sirva a la familia falta aquí (si faltara,
  // dejaría de ser elegible al abrirse este cajón).
  async function openDrawer({ drawerId, dryRun = false } = {}) {
    checkDrawerId(drawerId);
    return tx(
      async (c) => {
        const d = await drawerRow(c, drawerId, !dryRun);
        if (d.state === 'OPEN') return { drawerId, chatId: d.chat_id, state: 'OPEN', changed: false };
        if (d.state !== 'PROVISIONING')
          throw refuse('DRAWER_STATE_INVALID', 'only a PROVISIONING drawer opens', { drawerId, state: d.state });
        if (d.family_state !== 'ACTIVE')
          throw refuse('DRAWER_FAMILY_NOT_ACTIVE', 'the family is not ACTIVE', { familyId: d.family_id, state: d.family_state });
        const notActive = (
          await c.query(
            `SELECT bot_id, state FROM transport_drawer_members
              WHERE drawer_id = $1 AND state NOT IN ('ACTIVE', 'REMOVED') ORDER BY bot_id`,
            [drawerId],
          )
        ).rows;
        const transportBots = (
          await c.query(
            `SELECT count(*)::int AS n FROM transport_drawer_members
              WHERE drawer_id = $1 AND state = 'ACTIVE' AND rights = 'POST_ONLY'`,
            [drawerId],
          )
        ).rows[0].n;
        const missingFamilyBots = (
          await c.query(
            `SELECT DISTINCT m.bot_id FROM transport_drawer_members m
              JOIN transport_drawers o ON o.drawer_id = m.drawer_id
              WHERE o.family_id = $1 AND o.drawer_id <> $2 AND o.state IN ('OPEN', 'SEALED') AND m.state = 'ACTIVE'
                AND NOT EXISTS (SELECT 1 FROM transport_drawer_members x
                  WHERE x.drawer_id = $2 AND x.bot_id = m.bot_id AND x.state = 'ACTIVE')
              ORDER BY m.bot_id`,
            [d.family_id, drawerId],
          )
        ).rows.map((r) => r.bot_id);
        if (notActive.length || !transportBots || missingFamilyBots.length) {
          throw refuse(
            'DRAWER_MEMBERS_INCOMPLETE',
            'every member must be ACTIVE, with at least one TRANSPORT bot, and every bot serving the family must be ACTIVE here too',
            { notActive, transportBots, missingFamilyBots },
          );
        }
        if (dryRun) return { dryRun: true, drawerId, chatId: d.chat_id, from: 'PROVISIONING', to: 'OPEN', transportBots };
        await c.query("UPDATE transport_drawers SET state = 'OPEN', opened_at = now() WHERE drawer_id = $1", [drawerId]);
        log('drawer-opened', { drawerId, chatId: d.chat_id });
        return { drawerId, chatId: d.chat_id, state: 'OPEN', changed: true };
      },
      { readOnly: dryRun },
    );
  }

  // OPEN → SEALED: no recibe subidas nuevas; las lecturas siguen. Solo SQL.
  async function sealDrawer({ drawerId, reason, dryRun = false } = {}) {
    checkDrawerId(drawerId);
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500)
      throw refuse('DRAWER_SEAL_REASON_REQUIRED', 'a reason (1–500 characters) is required to seal a drawer');
    return tx(
      async (c) => {
        const d = await drawerRow(c, drawerId, !dryRun);
        if (d.state === 'SEALED') return { drawerId, chatId: d.chat_id, state: 'SEALED', changed: false };
        if (d.state !== 'OPEN') throw refuse('DRAWER_STATE_INVALID', 'only an OPEN drawer is sealed', { drawerId, state: d.state });
        const openLeft = (
          await c.query(`SELECT count(*)::int AS n FROM transport_drawers WHERE family_id = $1 AND state = 'OPEN' AND drawer_id <> $2`, [
            d.family_id,
            drawerId,
          ])
        ).rows[0].n;
        if (dryRun) return { dryRun: true, drawerId, chatId: d.chat_id, from: 'OPEN', to: 'SEALED', reason, openLeft };
        await c.query("UPDATE transport_drawers SET state = 'SEALED', sealed_at = now() WHERE drawer_id = $1", [drawerId]);
        log('drawer-sealed', { drawerId, reason, openLeft });
        return { drawerId, chatId: d.chat_id, state: 'SEALED', changed: true, reason, openLeft };
      },
      { readOnly: dryRun },
    );
  }

  // Informe de solo lectura: bots (papel, familia, identidad, permitido por la activación, elegible, arriendos vivos), familias y cajones con
  // sus miembros por estado y los bots de su familia que faltan (sin miembro ACTIVE).
  async function status() {
    return tx(
      async (c) => {
        const families = (await c.query('SELECT family_id, state, max_admins FROM transport_drawer_families ORDER BY family_id')).rows;
        const bots = (
          await c.query(`SELECT b.id, b.role, b.family_id, b.telegram_user_id, b.quarantined, b.rotation_pending, b.flood_until,
            (NOT EXISTS (SELECT 1 FROM catalog_native_activation)
              OR EXISTS (SELECT 1 FROM catalog_native_activation a
                WHERE a.transport_bot_ids::jsonb ? b.id)) AS allowed,
            ${ELIGIBLE_BOT_SQL} AS eligible,
            (SELECT count(*) FROM direct_session_leases l
              WHERE l.bot_id = b.id AND l.status IN ('RESERVED', 'ACTIVE')
                AND l.expires_at > now())::int AS live_leases
            FROM transport_bots b ORDER BY b.id`)
        ).rows;
        const drawers = (
          await c.query(`SELECT d.drawer_id, d.family_id, d.chat_id, d.state, d.objects_count::text AS objects,
            d.bytes_count::text AS bytes,
            coalesce((SELECT jsonb_object_agg(s.state, s.n)
              FROM (SELECT state, count(*)::int AS n FROM transport_drawer_members
                WHERE drawer_id = d.drawer_id
                GROUP BY state) s),
              '{}'::jsonb) AS members,
            coalesce((SELECT jsonb_agg(b.id ORDER BY b.id) FROM transport_bots b
              WHERE b.family_id = d.family_id AND NOT b.quarantined AND d.state <> 'RETIRED'
                AND NOT EXISTS (SELECT 1 FROM transport_drawer_members m
                  WHERE m.drawer_id = d.drawer_id AND m.bot_id = b.id AND m.state = 'ACTIVE')),
              '[]'::jsonb) AS missing
            FROM transport_drawers d ORDER BY d.family_id, d.drawer_id`)
        ).rows;
        return { families, bots, drawers };
      },
      { readOnly: true },
    );
  }

  return Object.freeze({
    createDrawer,
    addBots,
    addBotsToFamily,
    openDrawer,
    sealDrawer,
    monitorOnce,
    readAdminLog,
    syncBots,
    retireBot,
    setBotRole,
    status,
  });
}

module.exports = { createDrawerOperator, startMembershipMonitor, openMasterSession };
