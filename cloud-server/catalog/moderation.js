'use strict';
// Denuncias, retiradas y apelaciones (tablas de 0072).
//  - Denuncia solo una cuenta con sesión y correo verificado, y solo algo que ella misma puede ver: un perfil, carpeta o beat públicos por
//    el @, o un beat por el token de su enlace o pack. Cualquier otra cosa responde 404, así la denuncia no sirve para enumerar.
//  - Nada se oculta solo: la denuncia queda OPEN hasta que el propietario decide con la CLI (moderation-desk.js). Actuar crea una
//    retirada (moderation_holds) que oculta el objetivo a todos menos a su dueño; desestimar la cierra. Una retirada se levanta, nunca se borra.
//  - El dueño ve sus retiradas (mine) sin nada de quien denunció, y apela una vez por denuncia en los 30 días siguientes a la decisión.
//  - Contacto solo a través de BeatGaler: cada aviso es una fila de moderation_mail_outbox en la misma transacción; el correo se lee de
//    users.email al enviar (moderation-mail.js). Cada cambio deja una fila en moderation_events.
//  - Reincidencia: pendiente de política; aquí no se cuenta nada.
// Tablas de toda la instalación, fuera de una biblioteca: transacciones cortas con sharedTx; la biblioteca del dueño solo se lee (con su
// cuarentena) para comprobar que el objetivo es visible y tomar la instantánea. Idempotencia con catalog_requests (0070). Sin red.
const crypto = require('crypto');
const { ownerUnavailable, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { isText, isDoorToken, iso, requireMatch } = require('./inputs');
const { accountRequest, once, priorResult, requestHash, requireIdempotencyKey } = require('./requests');
const { sharedTx } = require('./library-tx');
const { decideAccess } = require('./doors');
const { requireUserId } = require('./contract');
const { FOLDER_ID_RE } = require('./list-request');
const { statusForUser } = require('../email-verification-authority');

const LIMITS = Object.freeze({
  REPORTS_PER_DAY: 10,
  APPEAL_DAYS: 30,
  DETAILS_MAX: 2000,
  STATEMENT_MAX: 2000,
  NOTE_MAX: 1000,
  EVIDENCE_MAX: 5,
  EVIDENCE_NOTE_MAX: 200,
  URL_MAX: 2048,
  LIST_MAX: 200,
});
const KINDS = new Set(['BEAT', 'FOLDER', 'PROFILE']);
const REASONS = new Set(['COPYRIGHT', 'IMPERSONATION', 'SEXUAL', 'HATE_OR_HARASSMENT', 'VIOLENCE', 'SPAM', 'OTHER']);
const REPORT_ID_RE = /^rp-[0-9a-f-]{36}$/;
const SNAPSHOT_TAGS_MAX = 30;
const hidden = () => notFound('report target');

// ---------- entrada ----------
function textOf(raw, reason, { min = 0, max }) {
  if (raw === undefined && min === 0) return '';
  if (typeof raw !== 'string') throw inputInvalid(reason);
  const text = raw.normalize('NFC').trim();
  if ([...text].length < min || [...text].length > max) throw inputInvalid(reason, { max });
  return text;
}
// Pruebas: solo enlaces https y una nota; sin adjuntos (el Cloud no transporta bytes).
function evidenceOf(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > LIMITS.EVIDENCE_MAX) throw inputInvalid('EVIDENCE', { max: LIMITS.EVIDENCE_MAX });
  const out = raw.map((e) => {
    if (!e || typeof e !== 'object' || typeof e.url !== 'string' || e.url.length > LIMITS.URL_MAX) throw inputInvalid('EVIDENCE_URL');
    let u;
    try {
      u = new URL(e.url);
    } catch {
      throw inputInvalid('EVIDENCE_URL');
    }
    if (u.protocol !== 'https:' || u.username || u.password) throw inputInvalid('EVIDENCE_URL');
    return { url: u.href, note: textOf(e.note, 'EVIDENCE_NOTE', { max: LIMITS.EVIDENCE_NOTE_MAX }) };
  });
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > 4096) throw inputInvalid('EVIDENCE');
  return out;
}
function targetOf(raw) {
  if (!raw || typeof raw !== 'object' || !KINDS.has(raw.kind)) throw inputInvalid('TARGET_KIND');
  const { kind } = raw;
  const byHandle = raw.handle !== undefined && raw.handle !== null;
  const byToken = raw.doorToken !== undefined && raw.doorToken !== null;
  if (byHandle === byToken) throw inputInvalid('TARGET_VIA');
  if (byHandle && !isText(raw.handle, 64)) throw inputInvalid('TARGET_HANDLE');
  if (byToken && (kind !== 'BEAT' || !isDoorToken(raw.doorToken))) throw inputInvalid('TARGET_DOOR_TOKEN');
  const target = { kind, ...(byHandle ? { handle: raw.handle } : { doorToken: raw.doorToken }) };
  if (kind === 'BEAT') {
    if (!isText(raw.beatId)) throw inputInvalid('TARGET_BEAT');
    target.beatId = raw.beatId;
  }
  if (kind === 'FOLDER') {
    target.folderId = requireMatch(raw.folderId, FOLDER_ID_RE, 'TARGET_FOLDER');
  }
  return target;
}

// ---------- SQL común ----------
const ACTIVE_HOLD_SQL = (owner, kind, id) =>
  `EXISTS (SELECT 1 FROM moderation_holds h
    WHERE h.target_owner_id = ${owner} AND h.target_kind = ${kind} AND h.target_id = ${id} AND h.state = 'ACTIVE')`;
// Instantánea del beat al denunciar: nombre, tags y portada (fileId/revisión). $1 dueño, $2 generación activa, $3 beat.
const BEAT_SNAPSHOT_SQL = `SELECT b.name,
    (SELECT coalesce(json_agg(t.label ORDER BY t.position), '[]'::json) FROM (SELECT label, position FROM catalog_beat_tags
      WHERE user_id = b.user_id AND generation_id = b.generation_id AND beat_id = b.beat_id ORDER BY position LIMIT ${SNAPSHOT_TAGS_MAX}) t) AS tags,
    (SELECT json_build_object('fileId', cf.file_id, 'revision', fv.revision::text) FROM catalog_current_files cf
      JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
      WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND cf.slot_key = 'ARTWORK') AS artwork
  FROM catalog_beats b WHERE b.user_id = $1 AND b.generation_id = $2 AND b.beat_id = $3`;
// Carpeta visible por el @: pública y sin retirada.
const FOLDER_SQL = `SELECT f.name FROM catalog_folders f WHERE f.user_id = $1 AND f.folder_id = $2 AND f.visibility = 'PUBLIC'
  AND NOT ${ACTIVE_HOLD_SQL('f.user_id', "'FOLDER'", 'f.folder_id')}`;
// Perfil visible desde fuera: tiene al menos un beat público ACTIVE de la generación activa sin retirada. $1 dueño, $2 generación.
const PROFILE_SQL = `SELECT p.line FROM catalog_public_profiles p WHERE p.user_id = $1 AND EXISTS (SELECT 1 FROM catalog_beat_sharing s
  JOIN catalog_beats b ON b.user_id = s.owner_user_id AND b.generation_id = $2 AND b.beat_id = s.beat_id AND b.state = 'ACTIVE'
  WHERE s.owner_user_id = p.user_id AND s.privacy = 'PUBLIC' AND NOT ${ACTIVE_HOLD_SQL('s.owner_user_id', "'BEAT'", 's.beat_id')})`;

async function event(client, { reportId = null, holdId = null, appealId = null, actor, kind, detail = null }) {
  await client.query(
    `INSERT INTO moderation_events(report_id, hold_id, appeal_id, actor, kind, detail)
      VALUES ($1, $2, $3, $4, $5, $6)`,
    [reportId, holdId, appealId, actor, kind, detail],
  );
}
// Un aviso por destinatario: a una cuenta (su correo se lee al enviar) o a la moderación (BEATGALER_MODERATION_ALERT_TO).
async function mail(client, kind, reportId, toUserId) {
  await client.query(
    `INSERT INTO moderation_mail_outbox(kind, report_id, to_user_id, to_moderators)
      VALUES ($1, $2, $3, $4)`,
    [kind, reportId, toUserId, toUserId === null],
  );
}

// libraryTx: createLibraryTx del lector (read); profiles: { resolveHandle }; doorStore: { loadFacts } (door-store).
function createModeration({
  pool,
  libraryTx,
  profiles,
  doorStore,
  now = () => new Date(),
  randomUUID = () => crypto.randomUUID(),
  limits = {},
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createModeration requires a pool');
  if (!libraryTx || typeof libraryTx.read !== 'function') throw new Error('createModeration requires the library transaction');
  if (!profiles || typeof profiles.resolveHandle !== 'function') throw new Error('createModeration requires profiles.resolveHandle');
  if (!doorStore || typeof doorStore.loadFacts !== 'function') throw new Error('createModeration requires doorStore.loadFacts');
  const perDay = limits.REPORTS_PER_DAY ?? LIMITS.REPORTS_PER_DAY;
  const tx = (fn) => sharedTx(pool, 'moderation', fn);

  // Dueño, id e instantánea del objetivo, solo si quien denuncia lo ve; null en cualquier otro caso.
  async function resolveTarget(reporterId, target) {
    let ownerId;
    let handle = null;
    let profileId = null;
    let doorTokenHash = null;
    if (target.handle !== undefined) {
      const r = await tx((client) => profiles.resolveHandle(client, target.handle));
      if (!r) return null;
      ({ ownerId, profileId, handle } = r);
    } else {
      doorTokenHash = sha256Hex(target.doorToken);
      const row = (await tx((client) => client.query('SELECT owner_user_id FROM access_doors WHERE token_hash = $1', [doorTokenHash])))
        .rows[0];
      if (!row) return null;
      ownerId = row.owner_user_id;
    }
    if (ownerId === reporterId) throw inputInvalid('OWN_CONTENT');
    try {
      return await libraryTx.read(ownerId, async ({ client, ctx, uid }) => {
        const gen = ctx.active_generation_id;
        if (target.kind === 'BEAT') {
          const facts = await doorStore.loadFacts(client, { ownerId: uid, beatId: target.beatId, viewerId: reporterId, doorTokenHash });
          if (!facts.beat) return null;
          const verdict = decideAccess({ viewerId: reporterId, beat: facts.beat, doors: facts.doors, kinds: facts.kinds, now: now() });
          if (!verdict.allowed) return null;
          const b = (await client.query(BEAT_SNAPSHOT_SQL, [uid, gen, target.beatId])).rows[0];
          if (!b) return null;
          return {
            ownerId: uid,
            targetId: target.beatId,
            snapshot: {
              handle,
              beatId: target.beatId,
              name: b.name === null ? null : String(b.name).slice(0, 256),
              tags: b.tags,
              artwork: b.artwork,
            },
          };
        }
        if (target.kind === 'FOLDER') {
          const f = (await client.query(FOLDER_SQL, [uid, target.folderId])).rows[0];
          return f ? { ownerId: uid, targetId: target.folderId, snapshot: { handle, folderId: target.folderId, name: f.name } } : null;
        }
        const p = (await client.query(PROFILE_SQL, [uid, gen])).rows[0];
        return p ? { ownerId: uid, targetId: profileId, snapshot: { handle, profileId, line: p.line } } : null;
      });
    } catch (error) {
      if (ownerUnavailable(error)) return null;
      throw error;
    }
  }

  // ---------- POST /catalog/v1/public/reports ----------
  async function report({ reporterId, idempotencyKey, target: rawTarget, reason, details, evidence: rawEvidence, sworn = false } = {}) {
    const reporter = requireUserId(reporterId);
    requireIdempotencyKey(idempotencyKey);
    const target = targetOf(rawTarget);
    if (!REASONS.has(reason)) throw inputInvalid('REASON');
    const text = textOf(details, 'DETAILS', { max: LIMITS.DETAILS_MAX });
    const evidence = evidenceOf(rawEvidence);
    if (typeof sworn !== 'boolean') throw inputInvalid('SWORN');
    // Un aviso de copyright exige la declaración de buena fe («I own this work or I'm authorized»).
    if (reason === 'COPYRIGHT' && !sworn) throw inputInvalid('SWORN_REQUIRED');
    const hash = requestHash('moderation.report', idempotencyKey, { target, reason, details: text, evidence, sworn });
    const request = accountRequest(reporter, idempotencyKey, hash);

    const replay = await tx(async (client) => {
      if (!(await statusForUser(client, reporter)).email_verified)
        throw new CatalogQueryError('EMAIL_NOT_VERIFIED', 403, 'reporting needs a verified e-mail address', {});
      return priorResult(client, request);
    });
    if (replay) return replay;
    const found = await resolveTarget(reporter, target);
    if (!found) throw hidden();

    return tx(async (client) => {
      // Una denuncia a la vez por cuenta: el límite diario y la deduplicación no tienen carrera.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`moderation:report:${reporter}`]);
      return once(client, request, async () => {
        const dedupeKey = sha256Hex(`${reporter}|${target.kind}|${found.ownerId}|${found.targetId}`);
        const open = (await client.query("SELECT report_id FROM moderation_reports WHERE dedupe_key = $1 AND state = 'OPEN'", [dedupeKey]))
          .rows[0];
        if (open) return { reportId: open.report_id, state: 'OPEN' };
        const day = (
          await client.query(
            `SELECT count(*)::int AS n, (extract(epoch FROM (min(created_at) + interval '1 day' - now())) * 1000)::bigint::text AS left_ms
              FROM moderation_reports WHERE reporter_user_id = $1 AND created_at > now() - interval '1 day'`,
            [reporter],
          )
        ).rows[0];
        if (day.n >= perDay)
          throw new CatalogQueryError('REPORT_RATE_LIMITED', 429, 'too many reports today', {
            retryAfterMs: Math.max(1000, Number(day.left_ms)),
          });
        const reportId = `rp-${randomUUID()}`;
        await client.query(
          `INSERT INTO moderation_reports(report_id, target_kind, target_owner_id, target_id, reason, details, evidence_json,
            sworn, reporter_user_id, snapshot_json, dedupe_key)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            reportId,
            target.kind,
            found.ownerId,
            found.targetId,
            reason,
            text,
            JSON.stringify(evidence),
            sworn,
            reporter,
            JSON.stringify(found.snapshot),
            dedupeKey,
          ],
        );
        await event(client, { reportId, actor: `USER:${reporter}`, kind: 'REPORTED' });
        await mail(client, 'REPORT_RECEIVED', reportId, reporter);
        await mail(client, 'MODERATOR_ALERT', reportId, null);
        return { reportId, state: 'OPEN' };
      });
    });
  }

  // ---------- GET /catalog/v1/moderation ----------
  // Retiradas activas del contenido del dueño, con lo que necesita su aviso; nunca quién denunció ni su texto.
  async function mine({ userId } = {}) {
    const uid = requireUserId(userId);
    const rows = (
      await tx((client) =>
        client.query(
          `SELECT h.hold_id, h.target_kind, h.target_id, h.created_at, r.report_id, r.reason, CASE
            WHEN r.state = 'ACTIONED' THEN r.decided_at + make_interval(days => $2) END AS appeal_until, a.appeal_id,
            a.state AS appeal_state
            FROM moderation_holds h
            LEFT JOIN moderation_reports r ON r.report_id = h.report_id
            LEFT JOIN moderation_appeals a ON a.report_id = h.report_id
            WHERE h.target_owner_id = $1 AND h.state = 'ACTIVE' ORDER BY h.created_at DESC, h.hold_id`,
          [uid, LIMITS.APPEAL_DAYS],
        ),
      )
    ).rows;
    return {
      holds: rows.map((r) => ({
        holdId: r.hold_id,
        targetKind: r.target_kind,
        targetId: r.target_id,
        reason: r.reason ?? null,
        since: iso(r.created_at),
        reportId: r.report_id ?? null,
        appealUntil: iso(r.appeal_until),
        appeal: r.appeal_id ? { appealId: r.appeal_id, state: r.appeal_state } : null,
      })),
    };
  }

  // ---------- POST /catalog/v1/moderation/reports/:reportId/appeal ----------
  async function appeal({ userId, idempotencyKey, reportId, statement, evidence: rawEvidence } = {}) {
    const uid = requireUserId(userId);
    requireIdempotencyKey(idempotencyKey);
    requireMatch(reportId, REPORT_ID_RE, 'REPORT_ID');
    const text = textOf(statement, 'STATEMENT', { min: 1, max: LIMITS.STATEMENT_MAX });
    const evidence = evidenceOf(rawEvidence);
    const hash = requestHash('moderation.appeal', idempotencyKey, { reportId, statement: text, evidence });
    return tx((client) =>
      once(client, accountRequest(uid, idempotencyKey, hash), async () => {
        // Solo una denuncia actuada sobre contenido del dueño cuya retirada sigue activa; cualquier otra cosa, 404.
        const r = (
          await client.query(
            `SELECT r.state, r.decided_at + make_interval(days => $3) > now() AS in_window,
                ${ACTIVE_HOLD_SQL('r.target_owner_id', 'r.target_kind', 'r.target_id')} AS held,
                EXISTS (SELECT 1 FROM moderation_appeals a WHERE a.report_id = r.report_id) AS appealed
              FROM moderation_reports r WHERE r.report_id = $1 AND r.target_owner_id = $2 FOR UPDATE`,
            [reportId, uid, LIMITS.APPEAL_DAYS],
          )
        ).rows[0];
        if (!r || r.state !== 'ACTIONED' || !r.held) throw notFound('report');
        if (r.appealed) throw new CatalogQueryError('APPEAL_EXISTS', 409, 'this report already has an appeal', {});
        if (!r.in_window)
          throw new CatalogQueryError('APPEAL_WINDOW_CLOSED', 409, `appeals close ${LIMITS.APPEAL_DAYS} days after the decision`, {
            days: LIMITS.APPEAL_DAYS,
          });
        const appealId = `ma-${randomUUID()}`;
        await client.query(
          `INSERT INTO moderation_appeals(appeal_id, report_id, owner_user_id, statement, evidence_json)
            VALUES ($1, $2, $3, $4, $5)`,
          [appealId, reportId, uid, text, JSON.stringify(evidence)],
        );
        await event(client, { reportId, appealId, actor: `USER:${uid}`, kind: 'APPEALED' });
        await mail(client, 'APPEAL_RECEIVED', reportId, uid);
        await mail(client, 'MODERATOR_ALERT', reportId, null);
        return { appealId, state: 'OPEN' };
      }),
    );
  }

  return Object.freeze({ report, mine, appeal, limits: Object.freeze({ ...LIMITS, REPORTS_PER_DAY: perDay }) });
}

module.exports = { LIMITS, REPORT_ID_RE, createModeration, event, mail, textOf };
