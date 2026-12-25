'use strict';
// Vigilar los cajones: comparar los admins de Telegram con SQL, reparar lo que falta y leer el registro de administración.

const { Api } = require('telegram');
const bigInt = require('big-integer');
const { startPeriodicPass } = require('./periodic-pass');
const { withMasterDeadline } = require('./master-storage-transport');
const { ROLE_OF_RIGHTS, rightsMatch, failure, stopFor } = require('./drawer-rights');

const ADMIN_LOG_KINDS = Object.freeze({
  ChannelAdminLogEventActionDeleteMessage: 'ADMIN_LOG_DELETE',
  ChannelAdminLogEventActionEditMessage: 'ADMIN_LOG_EDIT',
  ChannelAdminLogEventActionParticipantLeave: 'ADMIN_LOG_LEAVE',
});
const ADMIN_LOG_PAGE = 100;
const ADMIN_LOG_MAX_PAGES = 20;

function createDrawerMonitor({ pool, needMaster, bounded, tx, event, checkDrawerId, drawerRow, promoteAndVerify, log }) {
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

  return { monitorOnce, readAdminLog };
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

module.exports = { createDrawerMonitor, startMembershipMonitor };
