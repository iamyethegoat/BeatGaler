'use strict';
// Ola 4 · S6 envío de los avisos de denuncias (moderation_mail_outbox, 0072). Las filas nacen en la transacción del cambio (catalog/moderation.js);
// aquí se envían fuera de toda transacción con el proveedor de correo de cuentas (account-email-provider.js) y sus plantillas.
//  - Reclamo con claim_id/claim_until, como auth_delivery_outbox: un reclamo vencido vuelve a la cola. Un fallo deja la fila reclamada hasta
//    retryDelay(intentos) (la espera de account-mail-worker) y, tras MAX_ATTEMPTS, FAILED. Clave de idempotencia por fila: un reintento tras un
//    tiempo de espera no duplica el correo en Resend.
//  - Destino: a una cuenta, su users.email solo si está verificado; a la moderación, BEATGALER_MODERATION_ALERT_TO. Sin destino → SKIPPED.
//    El aviso del dueño sin correo sigue en la app (GET /moderation).
//  - La dirección no se registra; el error del proveedor va a error-log.js, que tapa correos y enlaces.
const crypto = require('node:crypto');
const { getRuntimeEnv } = require('./runtime-env');
const { retryDelay } = require('./account-mail-worker');
const { statusForUser } = require('./email-verification-authority');
const { recordError } = require('./error-log');

const TEMPLATE_OF = Object.freeze({
  REPORT_RECEIVED: 'moderation_report_received',
  REPORT_DECIDED: 'moderation_report_decided',
  OWNER_DECISION: 'moderation_owner_decision',
  APPEAL_RECEIVED: 'moderation_appeal_received',
  APPEAL_DECIDED: 'moderation_appeal_decided',
  MODERATOR_ALERT: 'moderation_alert',
  OPERATIONS_ALERT: 'operations_alert', // stuck-watch.js; el único con texto propio (`detail`)
});
const MAX_ATTEMPTS = 6;
const CLAIM_MS = 60_000;
const SEND_TIMEOUT_MS = 20_000;

// send: el notificador de account-email-provider ({ kind, to, token, idempotency_key }, { signal }) → promesa.
function createModerationMail({ pool, send, alertTo = getRuntimeEnv().BEATGALER_MODERATION_ALERT_TO, maxAttempts = MAX_ATTEMPTS, claimMs = CLAIM_MS,
  randomUUID = () => crypto.randomUUID(), alert = () => {} } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('createModerationMail requires a pool');
  if (typeof send !== 'function') throw new TypeError('createModerationMail requires the mail notifier');
  const moderators = String(alertTo || '').trim();
  const report = (code, error) => {
    recordError('moderation-mail', error, { event: code });
    try { alert(code); } catch { /* el aviso no cambia la entrega */ }
  };

  async function addressOf(row) {
    if (row.to_moderators) return moderators || null;
    if (!(await statusForUser(pool, row.to_user_id)).email_verified) return null;
    return (await pool.query('SELECT email FROM users WHERE id = $1', [row.to_user_id])).rows[0]?.email || null;
  }
  const finish = (row, state) => pool.query(`UPDATE moderation_mail_outbox SET state = $3, claim_id = NULL, claim_until = NULL, sent_at = CASE WHEN $3 = 'SENT' THEN now() END
    WHERE mail_id = $1 AND claim_id = $2`, [row.mail_id, row.claim_id, state]);

  // Un aviso: → { mailId, kind, outcome: SENT | SKIPPED | RETRY | FAILED } o null si no hay nada que enviar.
  async function deliverOnce() {
    await pool.query("UPDATE moderation_mail_outbox SET state = 'FAILED', claim_id = NULL, claim_until = NULL WHERE state = 'SENDING' AND claim_until < now() AND attempts >= $1", [maxAttempts]);
    const row = (await pool.query(`UPDATE moderation_mail_outbox SET state = 'SENDING', claim_id = $1, claim_until = now() + ($2::bigint * interval '1 millisecond'), attempts = attempts + 1
      WHERE mail_id = (SELECT mail_id FROM moderation_mail_outbox WHERE (state = 'PENDING' OR (state = 'SENDING' AND claim_until < now())) AND attempts < $3
        ORDER BY created_at, mail_id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING mail_id::text AS mail_id, kind, detail, to_user_id, to_moderators, attempts, claim_id::text AS claim_id`, [randomUUID(), claimMs, maxAttempts])).rows[0];
    if (!row) return null;
    const out = (outcome) => ({ mailId: row.mail_id, kind: row.kind, outcome });
    const to = await addressOf(row);
    if (!to) { await finish(row, 'SKIPPED'); return out('SKIPPED'); }
    try {
      await send({ kind: TEMPLATE_OF[row.kind], to, ...(row.detail && { token: row.detail }), idempotency_key: `moderation-${row.mail_id}` }, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    } catch (error) {
      report('MODERATION_MAIL_SEND_FAILED', error);
      if (row.attempts >= maxAttempts) { await finish(row, 'FAILED'); return out('FAILED'); }
      await pool.query('UPDATE moderation_mail_outbox SET claim_id = NULL, claim_until = now() + ($3::bigint * interval \'1 millisecond\') WHERE mail_id = $1 AND claim_id = $2',
        [row.mail_id, row.claim_id, retryDelay(row.attempts)]);
      return out('RETRY');
    }
    await finish(row, 'SENT');
    return out('SENT');
  }

  // Bucle del proceso: vacía la cola y espera intervalMs. stop() espera al envío en curso.
  function start({ intervalMs = 5000 } = {}) {
    let stopped = false; let timer; let active = null;
    const tick = async () => {
      try { while (!stopped && await deliverOnce()); } catch (error) { report('MODERATION_MAIL_PORT_FAILED', error); }
    };
    const schedule = (delay) => { timer = setTimeout(() => { active = tick().finally(() => { active = null; if (!stopped) schedule(intervalMs); }); }, delay); timer.unref(); };
    schedule(0);
    return { stop() { stopped = true; clearTimeout(timer); return active ?? Promise.resolve(); } };
  }

  return Object.freeze({ deliverOnce, start });
}

module.exports = { TEMPLATE_OF, MAX_ATTEMPTS, createModerationMail };
