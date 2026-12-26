'use strict';
// La mesa del operador de moderación (operator/moderation-cli.js): decide denuncias, levanta retiradas y resuelve apelaciones.
// Cada orden comprueba y describe su efecto (plan) en la misma transacción en la que, sin dryRun, lo aplica; con dryRun no escribe nada.
const crypto = require('crypto');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { iso, requireMatch } = require('./inputs');
const { sharedTx } = require('./library-tx');
const { LIMITS, REPORT_ID_RE, event, mail, textOf } = require('./moderation');

const STATES = new Set(['OPEN', 'ACTIONED', 'DISMISSED', 'RESTORED']);
const HOLD_ID_RE = /^mh-[0-9a-f-]{36}$/;
const APPEAL_ID_RE = /^ma-[0-9a-f-]{36}$/;
const MODERATOR_RE = /^[A-Za-z0-9._-]{1,100}$/;

const conflict = (what, state) => new CatalogQueryError(`${what}_STATE_CONFLICT`, 409, `${what.toLowerCase()} is ${state}`, { state });
const actorOf = (moderator) => `MODERATOR:${requireMatch(moderator, MODERATOR_RE, 'MODERATOR')}`;
const noteOf = (note, reason) => textOf(note, reason, { min: 1, max: LIMITS.NOTE_MAX });
const reportDto = (r) => ({
  reportId: r.report_id,
  state: r.state,
  targetKind: r.target_kind,
  targetOwnerId: r.target_owner_id,
  targetId: r.target_id,
  reason: r.reason,
  sworn: r.sworn,
  details: r.details,
  evidence: JSON.parse(r.evidence_json),
  snapshot: JSON.parse(r.snapshot_json),
  reporterUserId: r.reporter_user_id,
  createdAt: iso(r.created_at),
  decidedAt: iso(r.decided_at),
  decidedBy: r.decided_by,
  decisionNote: r.decision_note,
});

function createModerationDesk({ pool, randomUUID = () => crypto.randomUUID() } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createModerationDesk requires a pool');
  const tx = (fn) => sharedTx(pool, 'moderation-desk', fn);
  const step = ({ dryRun = true } = {}, check, apply) =>
    tx(async (client) => {
      const plan = await check(client);
      return dryRun ? { dryRun: true, plan } : { dryRun: false, plan, result: await apply(client, plan) };
    });
  const lockReport = async (client, reportId) =>
    (
      await client.query('SELECT * FROM moderation_reports WHERE report_id = $1 FOR UPDATE', [
        requireMatch(reportId, REPORT_ID_RE, 'REPORT_ID'),
      ])
    ).rows[0] || null;
  const activeHold = async (client, r) =>
    (
      await client.query(
        `SELECT hold_id FROM moderation_holds
          WHERE target_owner_id = $1 AND target_kind = $2 AND target_id = $3 AND state = 'ACTIVE' FOR UPDATE`,
        [r.target_owner_id, r.target_kind, r.target_id],
      )
    ).rows[0] || null;

  async function list({ state = 'OPEN', limit = 50 } = {}) {
    if (!STATES.has(state)) throw inputInvalid('STATE');
    const n = Math.max(1, Math.min(LIMITS.LIST_MAX, Math.floor(Number(limit) || 50)));
    return tx(async (client) => ({
      reports: (
        await client.query(
          `SELECT report_id, state, target_kind, target_id, reason, sworn, created_at
            FROM moderation_reports
            WHERE state = $1 ORDER BY created_at, report_id LIMIT $2`,
          [state, n],
        )
      ).rows.map((r) => ({
        reportId: r.report_id,
        state: r.state,
        targetKind: r.target_kind,
        targetId: r.target_id,
        reason: r.reason,
        sworn: r.sworn,
        createdAt: iso(r.created_at),
      })),
      openAppeals: (
        await client.query(
          `SELECT appeal_id, report_id, created_at FROM moderation_appeals
            WHERE state = 'OPEN' ORDER BY created_at, appeal_id LIMIT $1`,
          [n],
        )
      ).rows.map((a) => ({ appealId: a.appeal_id, reportId: a.report_id, createdAt: iso(a.created_at) })),
    }));
  }

  async function show({ reportId } = {}) {
    requireMatch(reportId, REPORT_ID_RE, 'REPORT_ID');
    return tx(async (client) => {
      const r = (await client.query('SELECT * FROM moderation_reports WHERE report_id = $1', [reportId])).rows[0];
      if (!r) throw notFound('report');
      const holds = (
        await client.query(
          `SELECT hold_id, state, created_at, lifted_at, lifted_reason FROM moderation_holds
            WHERE report_id = $1 ORDER BY created_at`,
          [reportId],
        )
      ).rows;
      const a = (
        await client.query(
          `SELECT appeal_id, state, statement, evidence_json, created_at, decided_at, decided_by, decision_note
            FROM moderation_appeals
            WHERE report_id = $1`,
          [reportId],
        )
      ).rows[0];
      const events = (
        await client.query(
          'SELECT kind, actor, at, hold_id, appeal_id, detail FROM moderation_events WHERE report_id = $1 ORDER BY event_id',
          [reportId],
        )
      ).rows;
      return {
        report: reportDto(r),
        holds: holds.map((h) => ({
          holdId: h.hold_id,
          state: h.state,
          createdAt: iso(h.created_at),
          liftedAt: iso(h.lifted_at),
          liftedReason: h.lifted_reason,
        })),
        appeal: a
          ? {
              appealId: a.appeal_id,
              state: a.state,
              statement: a.statement,
              evidence: JSON.parse(a.evidence_json),
              createdAt: iso(a.created_at),
              decidedAt: iso(a.decided_at),
              decidedBy: a.decided_by,
              decisionNote: a.decision_note,
            }
          : null,
        events: events.map((e) => ({
          kind: e.kind,
          actor: e.actor,
          at: iso(e.at),
          holdId: e.hold_id,
          appealId: e.appeal_id,
          detail: e.detail,
        })),
      };
    });
  }

  // OPEN → ACTIONED y el objetivo queda oculto (una retirada nueva, o la que ya tenga por otra denuncia).
  async function action({ reportId, moderator, note, dryRun } = {}) {
    const actor = actorOf(moderator);
    const text = noteOf(note, 'NOTE');
    return step(
      { dryRun },
      async (client) => {
        const r = await lockReport(client, reportId);
        if (!r) throw notFound('report');
        if (r.state !== 'OPEN') throw conflict('REPORT', r.state);
        const hold = await activeHold(client, r);
        return {
          report: r,
          existingHoldId: hold ? hold.hold_id : null,
          change: `${r.report_id} OPEN → ACTIONED; hide ${r.target_kind} ${r.target_id}`,
          mails: [...(r.reporter_user_id ? ['REPORT_DECIDED'] : []), 'OWNER_DECISION'],
        };
      },
      async (client, { report: r, existingHoldId }) => {
        await client.query(
          `UPDATE moderation_reports
            SET state = 'ACTIONED', decided_at = now(), decided_by = $2, decision_note = $3
            WHERE report_id = $1`,
          [r.report_id, actor, text],
        );
        await event(client, { reportId: r.report_id, actor, kind: 'ACTIONED', detail: text });
        let holdId = existingHoldId;
        if (!holdId) {
          holdId = `mh-${randomUUID()}`;
          await client.query(
            'INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id, report_id) VALUES ($1, $2, $3, $4, $5)',
            [holdId, r.target_owner_id, r.target_kind, r.target_id, r.report_id],
          );
          await event(client, { reportId: r.report_id, holdId, actor, kind: 'HELD' });
        }
        if (r.reporter_user_id) await mail(client, 'REPORT_DECIDED', r.report_id, r.reporter_user_id);
        await mail(client, 'OWNER_DECISION', r.report_id, r.target_owner_id);
        return { reportId: r.report_id, state: 'ACTIONED', holdId };
      },
    );
  }

  // OPEN → DISMISSED; el objetivo no cambia.
  async function dismiss({ reportId, moderator, note, dryRun } = {}) {
    const actor = actorOf(moderator);
    const text = noteOf(note, 'NOTE');
    return step(
      { dryRun },
      async (client) => {
        const r = await lockReport(client, reportId);
        if (!r) throw notFound('report');
        if (r.state !== 'OPEN') throw conflict('REPORT', r.state);
        return { report: r, change: `${r.report_id} OPEN → DISMISSED`, mails: r.reporter_user_id ? ['REPORT_DECIDED'] : [] };
      },
      async (client, { report: r }) => {
        await client.query(
          `UPDATE moderation_reports
            SET state = 'DISMISSED', decided_at = now(), decided_by = $2, decision_note = $3
            WHERE report_id = $1`,
          [r.report_id, actor, text],
        );
        await event(client, { reportId: r.report_id, actor, kind: 'DISMISSED', detail: text });
        if (r.reporter_user_id) await mail(client, 'REPORT_DECIDED', r.report_id, r.reporter_user_id);
        return { reportId: r.report_id, state: 'DISMISSED' };
      },
    );
  }

  // ACTIVE → LIFTED: el objetivo vuelve a verse. La denuncia conserva su estado.
  async function lift({ holdId, moderator, reason, dryRun } = {}) {
    const actor = actorOf(moderator);
    const text = textOf(reason, 'REASON', { min: 1, max: 500 });
    requireMatch(holdId, HOLD_ID_RE, 'HOLD_ID');
    return step(
      { dryRun },
      async (client) => {
        const h = (
          await client.query(
            'SELECT hold_id, state, report_id, target_kind, target_id FROM moderation_holds WHERE hold_id = $1 FOR UPDATE',
            [holdId],
          )
        ).rows[0];
        if (!h) throw notFound('hold');
        if (h.state !== 'ACTIVE') throw conflict('HOLD', h.state);
        return { hold: h, change: `${h.hold_id} ACTIVE → LIFTED; show ${h.target_kind} ${h.target_id} again` };
      },
      async (client, { hold: h }) => {
        await client.query(
          `UPDATE moderation_holds
            SET state = 'LIFTED', lifted_at = now(), lifted_reason = $2
            WHERE hold_id = $1`,
          [h.hold_id, text],
        );
        await event(client, { reportId: h.report_id, holdId: h.hold_id, actor, kind: 'LIFTED', detail: text });
        return { holdId: h.hold_id, state: 'LIFTED' };
      },
    );
  }

  // Retirada por derechos de autor de un beat con ventas: además de dejar de venderse (ya no es público), el operador puede pausar las
  // descargas de lo ya comprado mientras la retirada siga activa (store/delivery.js lo consulta). Queda en la auditoría de la retirada.
  async function pausePurchases({ holdId, pause, moderator, dryRun } = {}) {
    const actor = actorOf(moderator);
    requireMatch(holdId, HOLD_ID_RE, 'HOLD_ID');
    if (typeof pause !== 'boolean') throw inputInvalid('PAUSE');
    return step(
      { dryRun },
      async (client) => {
        const h = (
          await client.query(
            `SELECT hold_id, state, report_id, target_kind, target_id, pause_purchases
              FROM moderation_holds
              WHERE hold_id = $1 FOR UPDATE`,
            [holdId],
          )
        ).rows[0];
        if (!h) throw notFound('hold');
        if (h.state !== 'ACTIVE' || h.target_kind !== 'BEAT') throw conflict('HOLD', h.state === 'ACTIVE' ? h.target_kind : h.state);
        return { hold: h, change: `${h.hold_id}: downloads of purchases of BEAT ${h.target_id} ${pause ? 'paused' : 'resumed'}` };
      },
      async (client, { hold: h }) => {
        await client.query('UPDATE moderation_holds SET pause_purchases = $2 WHERE hold_id = $1', [h.hold_id, pause]);
        await event(client, {
          reportId: h.report_id,
          holdId: h.hold_id,
          actor,
          kind: 'HELD',
          detail: pause ? 'purchases paused' : 'purchases resumed',
        });
        return { holdId: h.hold_id, pausePurchases: pause };
      },
    );
  }

  // Apelación OPEN → UPHELD (se levanta la retirada y la denuncia pasa a RESTORED) o REJECTED (la retirada sigue).
  async function decideAppeal({ appealId, decision, moderator, note, dryRun } = {}) {
    const actor = actorOf(moderator);
    const text = noteOf(note, 'NOTE');
    requireMatch(appealId, APPEAL_ID_RE, 'APPEAL_ID');
    if (decision !== 'upheld' && decision !== 'rejected') throw inputInvalid('DECISION');
    const upheld = decision === 'upheld';
    return step(
      { dryRun },
      async (client) => {
        const a = (
          await client.query(
            `SELECT appeal_id, state, report_id, owner_user_id
              FROM moderation_appeals
              WHERE appeal_id = $1 FOR UPDATE`,
            [appealId],
          )
        ).rows[0];
        if (!a) throw notFound('appeal');
        if (a.state !== 'OPEN') throw conflict('APPEAL', a.state);
        const r = await lockReport(client, a.report_id);
        const hold = upheld ? await activeHold(client, r) : null;
        return {
          appeal: a,
          report: r,
          holdId: hold ? hold.hold_id : null,
          change: upheld
            ? `${a.appeal_id} OPEN → UPHELD; ${r.report_id} ${r.state} → RESTORED; show ${r.target_kind} ${r.target_id} again`
            : `${a.appeal_id} OPEN → REJECTED`,
          mails: ['APPEAL_DECIDED'],
        };
      },
      async (client, { appeal: a, report: r, holdId }) => {
        await client.query(
          'UPDATE moderation_appeals SET state = $2, decided_at = now(), decided_by = $3, decision_note = $4 WHERE appeal_id = $1',
          [a.appeal_id, upheld ? 'UPHELD' : 'REJECTED', actor, text],
        );
        await event(client, {
          reportId: r.report_id,
          appealId: a.appeal_id,
          actor,
          kind: upheld ? 'APPEAL_UPHELD' : 'APPEAL_REJECTED',
          detail: text,
        });
        if (upheld) {
          if (r.state === 'ACTIONED')
            await client.query("UPDATE moderation_reports SET state = 'RESTORED' WHERE report_id = $1", [r.report_id]);
          if (holdId) {
            await client.query(
              "UPDATE moderation_holds SET state = 'LIFTED', lifted_at = now(), lifted_reason = 'APPEAL_UPHELD' WHERE hold_id = $1",
              [holdId],
            );
            await event(client, { reportId: r.report_id, holdId, appealId: a.appeal_id, actor, kind: 'LIFTED', detail: 'APPEAL_UPHELD' });
          }
        }
        await mail(client, 'APPEAL_DECIDED', r.report_id, a.owner_user_id);
        return { appealId: a.appeal_id, state: upheld ? 'UPHELD' : 'REJECTED', liftedHoldId: upheld ? holdId : null };
      },
    );
  }

  return Object.freeze({ list, show, action, dismiss, lift, pausePurchases, decideAppeal });
}

module.exports = { createModerationDesk };
