'use strict';
// Ola 2 · operador de cajones (contrato §2.9). Un cajón es un canal de Telegram que guarda los bytes cifrados de muchas bibliotecas: MASTER
// lo crea y nombra admins a los bots. Cada cambio sigue el mismo orden: primero SQL (un miembro PENDING, MISSING o REPAIRING ya no es
// elegible) y después Telegram, siempre fuera de una transacción. Como mucho un EditAdmin cada 2 s por proceso.
// Lo usan la CLI de operador (operator/drawers-cli.js, simulación por defecto) y el monitor de membresía del Cloud (startMembershipMonitor).
// Ningún token sale de este módulo: MASTER encuentra al bot por su nombre público (createMasterPort/poolBotIdentity), y el alta de bots
// (syncBots) solo guarda el id del pool y la identidad pública que devuelve getMe.
const crypto = require('crypto');
const { Api } = require('telegram');
const bigInt = require('big-integer');
const { CatalogQueryError } = require('./catalog/cursor');
const { classifyError } = require('./catalog/transport-gateway');
const { startPeriodicPass } = require('./periodic-pass');
const { ELIGIBLE_BOT_SQL } = require('./catalog/drawers');
const { withMasterDeadline } = require('./master-storage-transport');

const EDIT_ADMIN_SPACING_MS = 2_000;
// Plazos: getMe de un bot del pool y cada llamada de MASTER (un EditAdmin sin respuesta deja el miembro PENDING; repetir es idempotente).
const BOT_IDENTITY_TIMEOUT_MS = 10_000;
const MASTER_RPC_TIMEOUT_MS = 30_000;
const FAMILY_RE = /^[A-Z][A-Z0-9_-]{0,15}$/;
const DRAWER_RE = /^dr-[A-Za-z0-9_-]{1,40}$/;
const BOT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MEMBER_RIGHTS = Object.freeze({ TRANSPORT: 'POST_ONLY', VISITOR: 'READ_ONLY' });
const ROLE_OF_RIGHTS = Object.freeze({ POST_ONLY: 'TRANSPORT', READ_ONLY: 'VISITOR' });
// Derechos de acción de un admin de canal (chatAdminRights, capa de gramjs 2.26). `other` no es un derecho de acción: Telegram retira el
// cargo de admin a quien recibe todos los derechos en falso, así que VISITOR (ninguno) lo lleva para seguir siendo admin de solo lectura.
const ACTION_RIGHTS = Object.freeze([
  'changeInfo',
  'postMessages',
  'editMessages',
  'deleteMessages',
  'banUsers',
  'inviteUsers',
  'pinMessages',
  'addAdmins',
  'anonymous',
  'manageCall',
  'manageTopics',
  'postStories',
  'editStories',
  'deleteStories',
]);
const ADMIN_LOG_KINDS = Object.freeze({
  ChannelAdminLogEventActionDeleteMessage: 'ADMIN_LOG_DELETE',
  ChannelAdminLogEventActionEditMessage: 'ADMIN_LOG_EDIT',
  ChannelAdminLogEventActionParticipantLeave: 'ADMIN_LOG_LEAVE',
});
const ADMIN_LOG_PAGE = 100;
const ADMIN_LOG_MAX_PAGES = 20;

const refuse = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);

/** Derechos de un bot en un cajón: TRANSPORT solo publica; VISITOR ninguno. */
function drawerAdminRights(role) {
  if (!Object.hasOwn(MEMBER_RIGHTS, role))
    throw refuse('DRAWER_ROLE_INVALID', 'a drawer member is TRANSPORT or VISITOR', { role: String(role) });
  const rights = Object.fromEntries(ACTION_RIGHTS.map((right) => [right, false]));
  if (role === 'TRANSPORT') rights.postMessages = true;
  else rights.other = true;
  return new Api.ChatAdminRights(rights);
}

/** MASTER nombra (o vuelve a nombrar) admin del canal al bot con los derechos de su papel. Un bot entra en un canal solo como admin. */
async function promoteInDrawer(master, channel, bot, role) {
  return master.invoke(new Api.channels.EditAdmin({ channel, userId: bot, adminRights: drawerAdminRights(role), rank: 'BeatGaler' }));
}

// Derechos que Telegram pone por su cuenta a todo admin de un canal aunque EditAdmin los pida en falso (M1, Telegram real 2026-12-16: un
// TRANSPORT pedido «solo publicar» vuelve con postMessages + banUsers + other). No se pueden quitar, así que no cuentan como deriva; en un
// cajón privado sin suscriptores banUsers no toca mensajes.
const TELEGRAM_IMPOSED_RIGHTS = Object.freeze(['banUsers']);

/** ¿Los derechos que Telegram devuelve son los del papel? Ignora los que Telegram impone (TELEGRAM_IMPOSED_RIGHTS). */
function rightsMatch(actual, role) {
  const want = drawerAdminRights(role);
  return ACTION_RIGHTS.every(
    (right) => TELEGRAM_IMPOSED_RIGHTS.includes(right) || Boolean(actual && actual[right]) === Boolean(want[right]),
  );
}

// Turnos de EditAdmin: entre dos llamadas pasan al menos `spacingMs`, también si llegan a la vez.
function createPacer({ now, sleep, spacingMs = EDIT_ADMIN_SPACING_MS }) {
  let last = -Infinity;
  let queue = Promise.resolve();
  return (fn) => {
    const slot = queue.then(async () => {
      const wait = last + spacingMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
    });
    queue = slot;
    return slot.then(fn);
  };
}

// Identidad pública de un bot del pool: su credencial vigente (la misma vía que usa el Cloud: archivo del pool y token gestionado por
// MANAGER) solo sirve para preguntar a la Bot API su nombre, con plazo. El token no sale de aquí ni entra en errores ni registros.
const processCredential = (botId) => require('./catalog-telegram-transport').getCatalogTelegramTransport().catalogBotCredential(botId);
async function poolBotIdentity(
  botId,
  { fetchImpl = (...args) => fetch(...args), credential = processCredential, timeoutMs = BOT_IDENTITY_TIMEOUT_MS } = {},
) {
  let cred;
  try {
    cred = await credential(botId);
  } catch (error) {
    throw refuse('BOT_CREDENTIAL_UNAVAILABLE', 'the server pool has no usable credential for this bot', {
      botId: String(botId),
      cause: error && typeof error.code === 'string' ? error.code : null,
    });
  }
  let body = null;
  try {
    const response = await fetchImpl(`https://api.telegram.org/bot${cred.token}/getMe`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.json();
  } catch (_) {
    body = null;
  }
  const me = body && body.ok ? body.result : null;
  if (!me || !me.username || !me.id || me.is_bot !== true)
    throw refuse('BOT_IDENTITY_UNAVAILABLE', 'the bot identity could not be read', { botId: String(botId) });
  if (cred.telegramUserId && String(cred.telegramUserId) !== String(me.id))
    throw refuse('BOT_IDENTITY_MISMATCH', 'the pool and Telegram disagree on the bot identity', { botId: String(botId) });
  return { username: String(me.username), telegramUserId: String(me.id) };
}

/**
 * Puerto MASTER del operador: el cliente gramjs con la sesión MASTER, el id de MASTER (transport_drawers.master_id) y cómo encontrar
 * canales y bots. Los canales se buscan en los diálogos de MASTER (como los vaults) y se guardan en memoria.
 */
function createMasterPort({ client, masterId = 'Master01', botIdentity = poolBotIdentity, dialogLimit = 1000 } = {}) {
  if (!client || typeof client.invoke !== 'function') throw new Error('the MASTER port needs a connected client');
  const channels = new Map();
  async function resolveChannel(chatId) {
    const key = String(chatId);
    if (!channels.has(key)) {
      for await (const dialog of client.iterDialogs({ limit: dialogLimit })) {
        const entity = dialog && dialog.entity;
        if (entity && entity.className === 'Channel') channels.set(`-100${entity.id.toString()}`, entity);
      }
    }
    if (!channels.has(key)) throw refuse('DRAWER_CHANNEL_NOT_FOUND', 'MASTER cannot see this drawer channel', { chatId: key });
    return channels.get(key);
  }
  // Una vez por sesión y bot: resolver un nombre de usuario tiene un límite estricto en Telegram y un alta recorre varios cajones.
  const bots = new Map();
  async function resolveBot(botId) {
    const key = String(botId);
    if (bots.has(key)) return bots.get(key);
    const who = await botIdentity(botId);
    const entity = await client.getEntity(`@${who.username}`);
    const seen = String(entity && entity.id);
    if (who.telegramUserId && seen !== String(who.telegramUserId))
      throw refuse('BOT_IDENTITY_MISMATCH', 'the bot username resolves to another account', { botId: key });
    const found = { entity, telegramUserId: seen };
    bots.set(key, found);
    return found;
  }
  return Object.freeze({
    client,
    masterId,
    resolveChannel,
    resolveBot,
    rememberChannel: (chatId, entity) => {
      channels.set(String(chatId), entity);
    },
  });
}

/**
 * Sesión MASTER acotada (master-storage.js: una conexión, sin reconexión ni espera automática por FLOOD_WAIT, conexión con plazo) → { port,
 * close() }. Antes de conectar toma el cerrojo MASTER en `pool` (si otro proceso tiene MASTER: MASTER_BUSY) y close() lo suelta; close() es
 * idempotente. La usan la CLI de operador y cada pasada del monitor de membresía del Cloud.
 */
async function openMasterSession({ pool, masterId = 'Master01' } = {}) {
  const { makeMasterClient, connectBoundedMasterClient, closeMasterClient, acquireMasterLock } = require('./master-storage');
  const { MASTER_TIMEOUTS, withMasterDeadline } = require('./master-storage-transport');
  const unlock = await acquireMasterLock(pool);
  let master = null;
  try {
    master = makeMasterClient(true);
    await withMasterDeadline('connect', MASTER_TIMEOUTS, () => connectBoundedMasterClient(master));
  } catch (error) {
    if (master) await closeMasterClient(master, MASTER_TIMEOUTS, true, null);
    await unlock();
    throw error;
  }
  let closed = null;
  return {
    port: createMasterPort({ client: master.client, masterId }),
    close: () => (closed ??= closeMasterClient(master, MASTER_TIMEOUTS, false, true).finally(unlock)),
  };
}

function failure(error) {
  const c = classifyError(error);
  return {
    code: (error && error.code && typeof error.code === 'string' ? error.code : null) || c.code,
    floodMs: /^FLOOD_WAIT_/.test(c.code) ? c.retryAfterMs : 0,
  };
}
// Un FLOOD_WAIT de MASTER o una llamada sin respuesta en plazo paran la tanda: seguir solo empeoraría la espera o la conexión.
const stopFor = (f) =>
  f.floodMs ? { code: 'FLOOD_WAIT', retryAfterMs: f.floodMs } : f.code === 'MASTER_DEADLINE_EXCEEDED' ? { code: f.code } : null;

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

  async function planAddBots(c, { drawerId, ids, role, lock = false }) {
    const drawer = await drawerRow(c, drawerId, lock);
    if (drawer.state === 'RETIRED')
      throw refuse('DRAWER_STATE_INVALID', 'a RETIRED drawer gets no new members', { drawerId, state: drawer.state });
    const bots = new Map(
      (
        await c.query(
          `SELECT id, role, family_id, telegram_user_id, quarantined, rotation_pending
            FROM transport_bots
            WHERE id = ANY($1::text[])`,
          [ids],
        )
      ).rows.map((b) => [b.id, b]),
    );
    const members = new Map(
      (await c.query('SELECT bot_id, state FROM transport_drawer_members WHERE drawer_id = $1', [drawerId])).rows.map((r) => [
        r.bot_id,
        r.state,
      ]),
    );
    for (const id of ids) {
      const bot = bots.get(id);
      if (!bot) throw refuse('BOT_UNKNOWN', 'the bot is not registered in transport_bots', { botId: id });
      if (bot.quarantined || bot.rotation_pending)
        throw refuse('BOT_NOT_READY', 'the bot is quarantined or has a rotation pending', { botId: id });
      if (bot.family_id && bot.family_id !== drawer.family_id)
        throw refuse('BOT_FAMILY_MISMATCH', 'the bot belongs to another family', { botId: id, family: bot.family_id });
      if (bot.family_id && bot.role !== role)
        throw refuse('BOT_ROLE_MISMATCH', 'the bot already has another role in this family', { botId: id, role: bot.role });
    }
    const add = ids.filter((id) => members.get(id) !== 'ACTIVE');
    const live = new Set(
      [...members]
        .filter(([, state]) => state !== 'REMOVED')
        .map(([id]) => id)
        .concat(add),
    );
    if (live.size + 1 > drawer.max_admins)
      throw refuse('DRAWER_FULL', 'MASTER plus the members would exceed the channel admin limit', {
        admins: live.size + 1,
        maxAdmins: drawer.max_admins,
      });
    return { drawer, bots, add, alreadyActive: ids.filter((id) => members.get(id) === 'ACTIVE') };
  }

  async function addBots({ drawerId, botIds, role, dryRun = false } = {}) {
    checkDrawerId(drawerId);
    if (!Object.hasOwn(MEMBER_RIGHTS, role))
      throw refuse('DRAWER_ROLE_INVALID', 'a drawer member is TRANSPORT or VISITOR', { role: String(role) });
    const ids = Array.isArray(botIds) ? botIds.map(String) : [];
    if (!ids.length || ids.some((id) => !BOT_RE.test(id)) || new Set(ids).size !== ids.length)
      throw refuse('DRAWER_BOTS_INVALID', 'a non-empty list of distinct bot ids is required');
    const plan = await tx((c) => planAddBots(c, { drawerId, ids, role }), { readOnly: true });
    const summary = {
      drawerId,
      chatId: plan.drawer.chat_id,
      role,
      rights: MEMBER_RIGHTS[role],
      add: plan.add,
      alreadyActive: plan.alreadyActive,
    };
    if (dryRun)
      return {
        dryRun: true,
        ...summary,
        editAdminCalls: plan.add.length,
        minSeconds: Math.max(0, plan.add.length - 1) * (EDIT_ADMIN_SPACING_MS / 1000),
      };
    const out = { ...summary, active: [], failed: [], skipped: [], stoppedBy: null };
    if (!plan.add.length) return out;
    const m = needMaster();
    // Lecturas de Telegram antes de escribir nada: quién es cada bot.
    const who = new Map();
    for (const id of plan.add) {
      const found = await bounded(() => m.resolveBot(id));
      const known = plan.bots.get(id).telegram_user_id;
      if (known && String(known) !== found.telegramUserId)
        throw refuse('BOT_IDENTITY_MISMATCH', 'SQL and Telegram disagree on the bot identity', { botId: id });
      who.set(id, found);
    }
    // SQL primero: el miembro queda PENDING, que no es elegible, antes de tocar el canal.
    const pending = await tx(async (c) => {
      const again = await planAddBots(c, { drawerId, ids, role, lock: true });
      const rows = again.add.filter((id) => who.has(id));
      for (const id of rows) {
        await c.query(
          `UPDATE transport_bots
            SET role = CASE WHEN family_id IS NULL THEN $2 ELSE role END, family_id = coalesce(family_id, $3),
              telegram_user_id = coalesce(telegram_user_id, $4), updated_at = now()
            WHERE id = $1`,
          [id, role, again.drawer.family_id, who.get(id).telegramUserId],
        );
        await c.query(
          `INSERT INTO transport_drawer_members(drawer_id, bot_id, state, rights)
            VALUES ($1, $2, 'PENDING', $3)
            ON CONFLICT (drawer_id, bot_id) DO UPDATE SET state = 'PENDING', rights = EXCLUDED.rights, missing_since = NULL
            WHERE transport_drawer_members.state <> 'ACTIVE'`,
          [drawerId, id, MEMBER_RIGHTS[role]],
        );
      }
      return rows;
    });
    const channel = await bounded(() => m.resolveChannel(plan.drawer.chat_id));
    for (const id of pending) {
      if (out.stoppedBy) {
        out.skipped.push(id);
        continue;
      }
      try {
        await promoteAndVerify(m, channel, who.get(id).entity, role);
        await pool.query(
          `UPDATE transport_drawer_members
            SET state = 'ACTIVE', verified_at = now(), missing_since = NULL
            WHERE drawer_id = $1 AND bot_id = $2 AND state = 'PENDING'`,
          [drawerId, id],
        );
        out.active.push(id);
      } catch (error) {
        const f = failure(error);
        out.failed.push({ botId: id, code: f.code });
        out.stoppedBy = stopFor(f);
        log('drawer-add-bot-failed', { drawerId, botId: id, code: f.code });
      }
    }
    log('drawer-bots-added', { drawerId, active: out.active.length, failed: out.failed.length, skipped: out.skipped.length });
    return out;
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

  async function listAdmins(client, channel) {
    const res = await client.invoke(
      new Api.channels.GetParticipants({ channel, filter: new Api.ChannelParticipantsAdmins(), offset: 0, limit: 200, hash: bigInt(0) }),
    );
    return new Map(
      (res && Array.isArray(res.participants) ? res.participants : [])
        .filter((p) => p && p.userId != null)
        .map((p) => [String(p.userId), p]),
    );
  }

  // Compara los admins de cada cajón vivo con SQL. Un bot ausente pasa a MISSING y uno con otros derechos a REPAIRING (los dos dejan de
  // ser elegibles en esa misma transacción); después MASTER lo vuelve a nombrar, lo comprueba y SQL lo devuelve a ACTIVE.
  async function monitorOnce({ dryRun = false } = {}) {
    const m = needMaster();
    const drawers = (
      await pool.query("SELECT drawer_id, chat_id FROM transport_drawers WHERE state IN ('OPEN', 'SEALED') ORDER BY drawer_id")
    ).rows;
    const report = {
      dryRun,
      drawers: drawers.length,
      checked: 0,
      missing: [],
      drift: [],
      readded: [],
      repaired: [],
      failed: [],
      unidentified: [],
      unknownAdmins: [],
      stoppedBy: null,
    };
    for (const d of drawers) {
      const drawerId = d.drawer_id;
      let channel;
      let admins;
      try {
        channel = await bounded(() => m.resolveChannel(d.chat_id));
        admins = await bounded(() => listAdmins(m.client, channel));
      } catch (error) {
        const f = failure(error);
        report.failed.push({ drawerId, code: f.code });
        log('drawer-monitor-read-failed', { drawerId, code: f.code });
        report.stoppedBy = stopFor(f);
        if (report.stoppedBy) break;
        continue;
      }
      const members = (
        await pool.query(
          `SELECT m.bot_id, m.state, m.rights, b.telegram_user_id FROM transport_drawer_members m
            JOIN transport_bots b ON b.id = m.bot_id
            WHERE m.drawer_id = $1 AND m.state <> 'REMOVED' ORDER BY m.bot_id`,
          [drawerId],
        )
      ).rows;
      const known = new Set(members.filter((x) => x.telegram_user_id).map((x) => String(x.telegram_user_id)));
      for (const [tg, p] of admins)
        if (!known.has(tg) && p.className !== 'ChannelParticipantCreator') report.unknownAdmins.push({ drawerId, telegramUserId: tg });
      const verdicts = [];
      for (const x of members.filter((y) => y.state !== 'PENDING')) {
        report.checked++;
        if (!x.telegram_user_id) {
          report.unidentified.push({ drawerId, botId: x.bot_id });
          continue;
        }
        const p = admins.get(String(x.telegram_user_id));
        const role = ROLE_OF_RIGHTS[x.rights];
        const verdict = !p ? 'MISSING' : rightsMatch(p.adminRights, role) ? 'OK' : 'DRIFT';
        if (verdict !== 'OK') report[verdict === 'MISSING' ? 'missing' : 'drift'].push({ drawerId, botId: x.bot_id });
        verdicts.push({ botId: x.bot_id, state: x.state, role, verdict });
      }
      if (dryRun) continue;
      // SQL primero.
      await tx(async (c) => {
        for (const v of verdicts) {
          if (v.verdict !== 'OK' && v.state === 'ACTIVE') {
            const marked = await c.query(
              `UPDATE transport_drawer_members
                SET state = $3, missing_since = coalesce(missing_since, now())
                WHERE drawer_id = $1 AND bot_id = $2 AND state = 'ACTIVE'`,
              [drawerId, v.botId, v.verdict === 'MISSING' ? 'MISSING' : 'REPAIRING'],
            );
            if (marked.rowCount) await event(c, { drawerId, botId: v.botId, kind: v.verdict === 'MISSING' ? 'MISSING' : 'RIGHTS_DRIFT' });
          } else if (v.verdict === 'OK' && v.state !== 'ACTIVE') {
            const healed = await c.query(
              `UPDATE transport_drawer_members
                SET state = 'ACTIVE', verified_at = now(), missing_since = NULL
                WHERE drawer_id = $1 AND bot_id = $2 AND state IN ('MISSING', 'REPAIRING')`,
              [drawerId, v.botId],
            );
            if (healed.rowCount) {
              await event(c, { drawerId, botId: v.botId, kind: 'READDED', detail: 'observed' });
              report.readded.push({ drawerId, botId: v.botId });
            }
          }
        }
        const ok = verdicts.filter((v) => v.verdict === 'OK' && v.state === 'ACTIVE').map((v) => v.botId);
        if (ok.length)
          await c.query(
            `UPDATE transport_drawer_members SET verified_at = now()
              WHERE drawer_id = $1 AND bot_id = ANY($2::text[]) AND state = 'ACTIVE'`,
            [drawerId, ok],
          );
      });
      // Después Telegram, fuera de la transacción.
      for (const v of verdicts.filter((y) => y.verdict !== 'OK')) {
        if (report.stoppedBy) break;
        try {
          const { entity } = await bounded(() => m.resolveBot(v.botId));
          await promoteAndVerify(m, channel, entity, v.role);
          await tx(async (c) => {
            const back = await c.query(
              `UPDATE transport_drawer_members
                SET state = 'ACTIVE', verified_at = now(), missing_since = NULL, repair_attempts = repair_attempts + 1
                WHERE drawer_id = $1 AND bot_id = $2 AND state IN ('MISSING', 'REPAIRING')`,
              [drawerId, v.botId],
            );
            if (back.rowCount) await event(c, { drawerId, botId: v.botId, kind: 'READDED', detail: 'repaired' });
          });
          report.repaired.push({ drawerId, botId: v.botId });
        } catch (error) {
          const f = failure(error);
          await pool.query(
            `UPDATE transport_drawer_members SET repair_attempts = repair_attempts + 1
              WHERE drawer_id = $1 AND bot_id = $2 AND state IN ('MISSING', 'REPAIRING')`,
            [drawerId, v.botId],
          );
          report.failed.push({ drawerId, botId: v.botId, code: f.code });
          report.stoppedBy = stopFor(f);
          log('drawer-repair-failed', { drawerId, botId: v.botId, code: f.code });
        }
      }
      if (report.stoppedBy) break;
    }
    return report;
  }

  // Registro de admins del canal (Telegram lo guarda ~48 h): borrados, ediciones y salidas hechos por bots, con los usuarios cuyo arriendo
  // tenía ese bot en ese momento. Un arriendo liberado o traspasado sigue contando hasta expires_at: la clave temporal vinculada no se puede
  // revocar y vive hasta entonces. Banear es decisión del operador. Repetirlo no duplica eventos (se reconocen por su id de Telegram).
  async function readAdminLog({ drawerId, dryRun = false } = {}) {
    checkDrawerId(drawerId);
    const m = needMaster();
    const d = await drawerRow(pool, drawerId);
    const channel = await m.resolveChannel(d.chat_id);
    const bots = new Map(
      (await pool.query('SELECT id, telegram_user_id FROM transport_bots WHERE telegram_user_id IS NOT NULL')).rows.map((b) => [
        String(b.telegram_user_id),
        b.id,
      ]),
    );
    const events = [];
    const seen = new Set();
    let ignored = 0;
    let maxId = bigInt(0);
    for (let page = 0; page < ADMIN_LOG_MAX_PAGES; page++) {
      const res = await m.client.invoke(
        new Api.channels.GetAdminLog({
          channel,
          q: '',
          eventsFilter: new Api.ChannelAdminLogEventsFilter({ delete: true, edit: true, leave: true }),
          maxId,
          minId: bigInt(0),
          limit: ADMIN_LOG_PAGE,
        }),
      );
      const list = res && Array.isArray(res.events) ? res.events : [];
      for (const e of list) {
        const id = String(e.id);
        if (seen.has(id)) continue;
        seen.add(id);
        const kind = ADMIN_LOG_KINDS[e.action && e.action.className];
        const botId = bots.get(String(e.userId));
        if (!kind || !botId) {
          ignored++;
          continue;
        }
        const message = e.action.message || e.action.newMessage || null;
        const messageId = message && Number.isSafeInteger(Number(message.id)) && Number(message.id) > 0 ? Number(message.id) : null;
        events.push({ logEventId: id, kind, botId, messageId, at: new Date(Number(e.date) * 1000).toISOString() });
      }
      if (list.length < ADMIN_LOG_PAGE) break;
      maxId = list.reduce((low, e) => (bigInt(String(e.id)).lesser(low) ? bigInt(String(e.id)) : low), bigInt(String(list[0].id))).minus(1);
    }
    for (const ev of events) {
      ev.suspects = (
        await pool.query(
          `SELECT DISTINCT user_id FROM direct_session_leases
            WHERE bot_id = $1 AND created_at <= $2::timestamptz AND expires_at >= $2::timestamptz ORDER BY user_id LIMIT 20`,
          [ev.botId, ev.at],
        )
      ).rows.map((r) => r.user_id);
    }
    let recorded = 0;
    if (!dryRun) {
      for (const ev of events) {
        const detail = JSON.stringify({ logEventId: ev.logEventId, suspects: ev.suspects });
        const r = await pool.query(
          `INSERT INTO drawer_membership_events(drawer_id, bot_id, kind, message_id, observed_at, detail) SELECT $1, $2, $3, $4,
            $5::timestamptz, $6
            WHERE NOT EXISTS (SELECT 1 FROM drawer_membership_events WHERE drawer_id = $1 AND kind = $3 AND detail LIKE $7)`,
          [drawerId, ev.botId, ev.kind, ev.messageId, ev.at, detail, `{"logEventId":"${ev.logEventId}",%`],
        );
        recorded += r.rowCount;
      }
    }
    return { dryRun, drawerId, events, recorded, ignored };
  }

  // ---------- M2: alta de bots, alta por familia, retirada e informe ----------

  // Identidad pública (getMe con plazo) de los bots del pool, una vez por operador: la simulación y la aplicación ven lo mismo.
  let poolSeen = null;
  async function poolIdentities() {
    if (poolSeen) return poolSeen;
    const ids = (await poolBotIds()).map(String);
    if (!ids.length) throw refuse('BOT_POOL_EMPTY', 'the server bot pool lists no bots (TRANSPORT_BOTS_FILE)');
    if (ids.some((id) => !BOT_RE.test(id)) || new Set(ids).size !== ids.length)
      throw refuse('BOT_POOL_INVALID', 'the server bot pool has an invalid or repeated bot id');
    const found = [];
    const failed = [];
    for (const botId of ids) {
      try {
        found.push({ botId, telegramUserId: String((await botIdentity(botId)).telegramUserId) });
      } catch (error) {
        failed.push({ botId, code: (error && typeof error.code === 'string' && error.code) || 'BOT_IDENTITY_UNAVAILABLE' });
      }
    }
    poolSeen = { ids, found, failed };
    return poolSeen;
  }

  async function planSync(c, seen, lock) {
    const rows = (await c.query(`SELECT id, telegram_user_id, quarantined FROM transport_bots ORDER BY id${lock ? ' FOR UPDATE' : ''}`))
      .rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const byTg = new Map(rows.filter((r) => r.telegram_user_id).map((r) => [String(r.telegram_user_id), r.id]));
    const activation = (await c.query('SELECT transport_bot_ids FROM catalog_native_activation')).rows[0] || null;
    let allowed = null;
    if (activation) {
      try {
        allowed = new Set(JSON.parse(activation.transport_bot_ids));
      } catch (_) {
        allowed = new Set();
      }
    }
    const plan = { insert: [], identify: [], unchanged: [], conflicts: [] };
    for (const { botId, telegramUserId } of seen.found) {
      const row = byId.get(botId);
      const owner = byTg.get(telegramUserId);
      if (owner && owner !== botId) plan.conflicts.push({ botId, code: 'BOT_IDENTITY_TAKEN', heldBy: owner });
      else if (!row) plan.insert.push({ botId, telegramUserId });
      else if (!row.telegram_user_id) plan.identify.push({ botId, telegramUserId });
      else if (String(row.telegram_user_id) === telegramUserId) plan.unchanged.push(botId);
      else plan.conflicts.push({ botId, code: 'BOT_IDENTITY_MISMATCH' });
    }
    const inPool = new Set(seen.ids);
    return {
      ...plan,
      retired: seen.ids.filter((id) => byId.get(id) && byId.get(id).quarantined),
      notInPool: rows.filter((r) => !inPool.has(r.id) && !r.quarantined).map((r) => r.id),
      // Sin estar en la lista de la activación nativa un bot nunca es elegible: se añade con `catalog-cli allow-bots`.
      notAllowed: allowed ? seen.ids.filter((id) => !allowed.has(id)) : [],
    };
  }

  // Pool del servidor → transport_bots: alta de los que faltan e identidad de los que no la tienen; idempotente. Un bot cuya identidad no
  // coincide con SQL o que ya usa otra fila no se toca (conflicto). Nunca cambia papel, familia ni cuarentena, y no da de baja a nadie.
  async function syncBots({ dryRun = false } = {}) {
    const seen = await poolIdentities();
    const plan = await tx((c) => planSync(c, seen, false), { readOnly: true });
    const head = { pool: seen.ids.length, failed: seen.failed };
    if (dryRun) return { dryRun: true, ...head, ...plan };
    const done = await tx(async (c) => {
      const again = await planSync(c, seen, true);
      for (const b of again.insert)
        await c.query('INSERT INTO transport_bots(id, telegram_user_id) VALUES ($1, $2)', [b.botId, b.telegramUserId]);
      for (const b of again.identify)
        await c.query(`UPDATE transport_bots SET telegram_user_id = $2, updated_at = now() WHERE id = $1 AND telegram_user_id IS NULL`, [
          b.botId,
          b.telegramUserId,
        ]);
      return again;
    });
    log('drawer-bots-synced', {
      inserted: done.insert.length,
      identified: done.identify.length,
      conflicts: done.conflicts.length,
      failed: seen.failed.length,
    });
    return { ...head, ...done };
  }

  // Los bots en todos los cajones vivos (PROVISIONING, OPEN, SEALED) de una familia, cajón a cajón con addBots (el mismo camino que usa el
  // monitor para reparar). Sin lista: los bots de la familia con ese papel, sin cuarentena. Se para al primer FLOOD_WAIT o plazo vencido.
  async function addBotsToFamily({ familyId, botIds = null, role, dryRun = false } = {}) {
    if (!FAMILY_RE.test(String(familyId || ''))) throw refuse('DRAWER_FAMILY_INVALID', 'invalid family id');
    if (!Object.hasOwn(MEMBER_RIGHTS, role))
      throw refuse('DRAWER_ROLE_INVALID', 'a drawer member is TRANSPORT or VISITOR', { role: String(role) });
    const drawers = (
      await pool.query("SELECT drawer_id FROM transport_drawers WHERE family_id = $1 AND state <> 'RETIRED' ORDER BY drawer_id", [familyId])
    ).rows.map((r) => r.drawer_id);
    if (!drawers.length) throw refuse('DRAWER_FAMILY_EMPTY', 'the family has no live drawer; create one first', { familyId });
    const ids =
      botIds ||
      (
        await pool.query(`SELECT id FROM transport_bots WHERE family_id = $1 AND role = $2 AND NOT quarantined ORDER BY id`, [
          familyId,
          role,
        ])
      ).rows.map((r) => r.id);
    if (!ids.length)
      throw refuse('DRAWER_BOTS_INVALID', 'no bots to add: pass --bots or give the family bots of this role first', { familyId, role });
    const out = { familyId, role, bots: ids, drawers: [], stoppedBy: null };
    for (const drawerId of drawers) {
      if (out.stoppedBy) {
        out.drawers.push({ drawerId, skipped: true });
        continue;
      }
      const r = await addBots({ drawerId, botIds: ids, role, dryRun });
      out.drawers.push(r);
      out.stoppedBy = r.stoppedBy || null;
    }
    if (dryRun) out.dryRun = true;
    return out;
  }

  // Retira un bot: deja de ser elegible (cuarentena) y sus miembros pasan a REMOVED, así el monitor no lo vuelve a nombrar. No borra filas
  // ni eventos, y deja constancia en audit_events. Sus arriendos vivos reciben relevo en la siguiente renovación. Solo SQL: en Telegram sigue
  // como admin hasta que MASTER lo quite (el monitor lo enseña en unknownAdmins).
  async function retireBot({ botId, reason, dryRun = false } = {}) {
    if (!BOT_RE.test(String(botId || ''))) throw refuse('BOT_ID_INVALID', 'invalid bot id');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500)
      throw refuse('BOT_RETIRE_REASON_REQUIRED', 'a reason (1–500 characters) is required to retire a bot');
    return tx(
      async (c) => {
        const bot = (await c.query(`SELECT id, quarantined FROM transport_bots WHERE id = $1${dryRun ? '' : ' FOR UPDATE'}`, [botId]))
          .rows[0];
        if (!bot) throw refuse('BOT_UNKNOWN', 'the bot is not registered in transport_bots', { botId });
        const members = (
          await c.query(`SELECT drawer_id FROM transport_drawer_members WHERE bot_id = $1 AND state <> 'REMOVED' ORDER BY drawer_id`, [
            botId,
          ])
        ).rows.map((r) => r.drawer_id);
        const liveLeases = (
          await c.query(
            `SELECT count(*)::int AS n FROM direct_session_leases
              WHERE bot_id = $1 AND status IN ('RESERVED', 'ACTIVE') AND expires_at > now()`,
            [botId],
          )
        ).rows[0].n;
        const plan = { botId, quarantine: !bot.quarantined, removeFrom: members, liveLeases };
        if (!plan.quarantine && !members.length) return { ...plan, changed: false };
        if (dryRun) return { dryRun: true, ...plan };
        await c.query('UPDATE transport_bots SET quarantined = true, updated_at = now() WHERE id = $1', [botId]);
        await c.query("UPDATE transport_drawer_members SET state = 'REMOVED' WHERE bot_id = $1 AND state <> 'REMOVED'", [botId]);
        await c.query(
          `INSERT INTO audit_events(id, actor_user_id, event_type, subject_type, subject_id, details)
            VALUES ($1, NULL, 'drawers.retire_bot', 'transport_bot', $2, $3::jsonb)`,
          [`drawers-retire-bot-${crypto.randomUUID()}`, botId, JSON.stringify({ reason: reason.trim(), removedFrom: members, liveLeases })],
        );
        log('drawer-bot-retired', { botId, removedFrom: members.length, liveLeases });
        return { ...plan, changed: true };
      },
      { readOnly: dryRun },
    );
  }

  // Cambia el papel de un bot de la familia (TRANSPORT ↔ VISITOR). Solo SQL, sin tocar Telegram, sin cuarentena: sus miembros de cajón pasan a
  // REMOVED (como retire-bot) y después el operador lo añade con add-bots con el papel nuevo (MASTER concede los derechos nuevos; el monitor
  // enseña el admin viejo en unknownAdmins hasta que MASTER lo quite). Se niega con cuarentena/rotación pendiente o con arriendos vivos.
  async function setBotRole({ botId, role, reason, dryRun = false } = {}) {
    if (!BOT_RE.test(String(botId || ''))) throw refuse('BOT_ID_INVALID', 'invalid bot id');
    if (!Object.hasOwn(MEMBER_RIGHTS, role))
      throw refuse('DRAWER_ROLE_INVALID', 'a drawer member is TRANSPORT or VISITOR', { role: String(role) });
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500)
      throw refuse('BOT_ROLE_REASON_REQUIRED', 'a reason (1–500 characters) is required to change a bot role');
    return tx(
      async (c) => {
        const bot = (
          await c.query(
            `SELECT id, role, family_id, quarantined, rotation_pending FROM transport_bots
              WHERE id = $1${dryRun ? '' : ' FOR UPDATE'}`,
            [botId],
          )
        ).rows[0];
        if (!bot) throw refuse('BOT_UNKNOWN', 'the bot is not registered in transport_bots', { botId });
        if (bot.quarantined || bot.rotation_pending)
          throw refuse('BOT_NOT_READY', 'the bot is quarantined or has a rotation pending', { botId });
        const members = (
          await c.query(`SELECT drawer_id FROM transport_drawer_members WHERE bot_id = $1 AND state <> 'REMOVED' ORDER BY drawer_id`, [
            botId,
          ])
        ).rows.map((r) => r.drawer_id);
        const liveLeases = (
          await c.query(
            `SELECT count(*)::int AS n FROM direct_session_leases
              WHERE bot_id = $1 AND status IN ('RESERVED', 'ACTIVE') AND expires_at > now()`,
            [botId],
          )
        ).rows[0].n;
        const plan = { botId, familyId: bot.family_id, from: bot.role, to: role, removeFrom: members, liveLeases };
        if (bot.role === role) return { ...(dryRun ? { dryRun: true } : {}), ...plan, changed: false };
        if (liveLeases)
          throw refuse('BOT_ROLE_LEASES_ACTIVE', 'the bot has live session leases; wait for them to expire', { botId, liveLeases });
        if (dryRun) return { dryRun: true, ...plan, changed: true };
        await c.query('UPDATE transport_bots SET role = $2, updated_at = now() WHERE id = $1', [botId, role]);
        await c.query("UPDATE transport_drawer_members SET state = 'REMOVED' WHERE bot_id = $1 AND state <> 'REMOVED'", [botId]);
        await c.query(
          `INSERT INTO audit_events(id, actor_user_id, event_type, subject_type, subject_id, details)
            VALUES ($1, NULL, 'drawers.set_bot_role', 'transport_bot', $2, $3::jsonb)`,
          [
            `drawers-set-role-${crypto.randomUUID()}`,
            botId,
            JSON.stringify({ reason: reason.trim(), from: bot.role, to: role, removedFrom: members }),
          ],
        );
        log('drawer-bot-role-changed', { botId, from: bot.role, to: role });
        return { ...plan, changed: true };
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

// Monitor de membresía del Cloud: una pasada cada `intervalMs`, nunca dos a la vez. Cada pasada tiene un plazo (`passMs`; al vencer, su
// señal se aborta y la pasada cierra MASTER) y la siguiente se programa siempre. Si otro proceso tiene MASTER (MASTER_BUSY), la pasada se
// salta. stop() espera a la pasada en curso como mucho `stopMs`: nunca frena el apagado.
function startMembershipMonitor({ operator, intervalMs = 600_000, passMs = 300_000, stopMs = 5_000, log = () => {} } = {}) {
  if (!operator || typeof operator.monitorOnce !== 'function') throw new Error('the membership monitor needs a drawer operator');
  return startPeriodicPass({
    intervalMs,
    stopMs,
    run: () =>
      withMasterDeadline('pass', { pass: passMs }, (signal) => operator.monitorOnce({ signal })).then(
        (r) =>
          log('drawer-monitor', {
            drawers: r.drawers,
            missing: r.missing.length,
            drift: r.drift.length,
            repaired: r.repaired.length,
            failed: r.failed.length,
            stoppedBy: r.stoppedBy && r.stoppedBy.code,
          }),
        (error) =>
          error && error.code === 'MASTER_BUSY'
            ? log('drawer-monitor-skipped', { code: 'MASTER_BUSY' })
            : log('drawer-monitor-failed', { code: (error && error.code) || 'UNEXPECTED' }),
      ),
  });
}

module.exports = {
  createDrawerOperator,
  startMembershipMonitor,
  createMasterPort,
  openMasterSession,
  poolBotIdentity,
  drawerAdminRights,
  rightsMatch,
  promoteInDrawer,
  createPacer,
  EDIT_ADMIN_SPACING_MS,
};
