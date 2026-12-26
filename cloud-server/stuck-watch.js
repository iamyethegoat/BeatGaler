'use strict';
// La vigilancia de lo atascado (stuck-work.js), cada 5 minutos en el Cloud. Un problema que empieza o termina se anota en
// operations_problems y sale en un correo a la moderación (moderation-mail.js); mientras dura no se repite, salvo que se bloqueen otros
// trabajos. También queda en el registro: si lo que falla es el correo, es el único sitio donde se ve.
const { startPeriodicPass } = require('./periodic-pass');
const { sharedTx } = require('./catalog/library-tx');
const { recordError } = require('./error-log');
const { stuckWork } = require('./stuck-work');

const INTERVAL_MS = 5 * 60_000;

const PROBLEMS = Object.freeze({
  WORKER_DOWN: 'the catalog worker is not running, so uploads do not finish',
  JOBS_BLOCKED: 'catalog jobs are blocked',
  BILLING_FAILED: 'plan payments from Polar could not be applied',
  STORE_EVENTS_FAILED: 'store payment notices could not be applied',
  REFUNDS_PENDING: 'store refunds are not finished',
  CAPTURES_OPEN: 'PayPal charges are not settled',
  MAIL_STUCK: 'emails are not going out',
  BILLING_OFF: 'plan payments are switched off',
});

function problemsOf(work, { billingOff = false } = {}) {
  const { worker, jobs, billing, store, mail } = work;
  const found = {
    WORKER_DOWN: worker.down,
    JOBS_BLOCKED: jobs.length,
    BILLING_FAILED: billing.failedEvents.length + billing.failedActions.length,
    STORE_EVENTS_FAILED: store.failedEvents.length,
    REFUNDS_PENDING: store.pendingRefunds.length,
    CAPTURES_OPEN: store.openCaptures.length,
    MAIL_STUCK: mail.accounts.waiting + mail.accounts.failing + mail.failedNotices.length + mail.purchases.length,
    BILLING_OFF: billingOff,
  };
  return Object.keys(PROBLEMS).filter((problem) => found[problem]);
}

function createStuckWatch({ pool, billingOff = () => false, log = console.error }) {
  // → { opened, closed }: lo que cambió desde la pasada anterior.
  async function check() {
    const work = await stuckWork(pool);
    const now = problemsOf(work, { billingOff: billingOff() });
    // Un bloqueo puede durar para siempre: opened_at guarda el más reciente que ya se avisó y solo uno posterior es noticia.
    const lastBlocked = new Date(Math.max(0, ...work.jobs.map((job) => job.since.getTime())));
    const change = await sharedTx(pool, 'stuck-watch', async (client) => {
      const { rows } = await client.query('SELECT problem, opened_at AS "openedAt" FROM operations_problems ORDER BY problem FOR UPDATE');
      const before = new Map(rows.map((row) => [row.problem, row.openedAt]));
      const opened = now.filter((problem) => !before.has(problem) || (problem === 'JOBS_BLOCKED' && lastBlocked > before.get(problem)));
      const closed = [...before.keys()].filter((problem) => !now.includes(problem));
      if (!opened.length && !closed.length) return { opened, closed };
      await client.query(`INSERT INTO operations_problems(problem, opened_at)
        SELECT problem, CASE problem WHEN 'JOBS_BLOCKED' THEN $2::timestamptz ELSE now() END FROM unnest($1::text[]) AS problem
        ON CONFLICT (problem) DO UPDATE SET opened_at = EXCLUDED.opened_at`, [opened, lastBlocked]);
      await client.query('DELETE FROM operations_problems WHERE problem = ANY($1::text[])', [closed]);
      const lines = [...opened.map((problem) => `Needs attention: ${before.has(problem) ? 'more ' : ''}${PROBLEMS[problem]}.`),
        ...closed.map((problem) => `Solved: ${PROBLEMS[problem] ?? problem}.`)];
      await client.query("INSERT INTO moderation_mail_outbox(kind, to_moderators, detail) VALUES ('OPERATIONS_ALERT', true, $1)", [lines.join('\n')]);
      return { opened, closed };
    });
    if (change.opened.length || change.closed.length) log(`[stuck] ${JSON.stringify(change)}`);
    return change;
  }
  const start = ({ intervalMs = INTERVAL_MS } = {}) => startPeriodicPass({ intervalMs,
    run: () => check().catch((error) => recordError('stuck-watch', error)) });
  return Object.freeze({ check, start });
}

module.exports = { PROBLEMS, problemsOf, createStuckWatch };
