'use strict';
// Los bots de los cajones: alta en un cajón o en una familia, sincronía con el pool del servidor, retirada y cambio de papel.

const crypto = require('crypto');
const { EDIT_ADMIN_SPACING_MS, FAMILY_RE, BOT_RE, MEMBER_RIGHTS, refuse, failure, stopFor } = require('./drawer-rights');

function createDrawerBots({ pool, needMaster, bounded, tx, checkDrawerId, drawerRow, promoteAndVerify, botIdentity, poolBotIds, log }) {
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

  return { addBots, syncBots, addBotsToFamily, retireBot, setBotRole };
}

module.exports = { createDrawerBots };
