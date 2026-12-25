'use strict';
// Lo que se quedó parado y no se va a arreglar solo: el worker del catálogo, sus trabajos BLOCKED, los avisos y las órdenes de pago que
// agotaron sus intentos, las devoluciones y los cobros a medias, y el correo. Lo leen la vigilancia (stuck-watch.js) y el operador
// (operator/moderation-cli.js stuck | retry). Leer no cambia nada; reintentar devuelve UNA cosa a su cola: ningún archivo se vuelve a enviar.
const crypto = require('node:crypto');
const { CatalogQueryError, notFound } = require('./catalog/cursor');
const { sharedTx } = require('./catalog/library-tx');
const { wake } = require('./catalog/queue');
const { requeueFailedEvent } = require('./billing-webhook-durable');
const { storeIssues } = require('./store/operator-reports');

const LIST_MAX = 200;

const WORKER_SQL = `SELECT max(seen_at) AS "seenAt", coalesce(max(seen_at) < now() - interval '5 minutes',
    EXISTS (SELECT 1 FROM catalog_jobs WHERE state = 'QUEUED' AND next_attempt_at < now() - interval '10 minutes')) AS down
  FROM worker_heartbeat`;

// Un trabajo parado cuya operación ya terminó (o que la persona canceló) no espera a nadie: no cuenta. READY solo termina un conjunto de
// resultados: una transferencia READY está verificada y aún sin instalar, así que su commit parado sí cuenta.
const JOBS_SQL = `SELECT j.job_id AS "jobId", j.kind, j.operation_id AS "operationId", left(j.last_error, 200) AS error, j.updated_at AS "since"
  FROM catalog_jobs j
  LEFT JOIN catalog_transfer_operations t ON j.kind LIKE 'TRANSFER_%' AND t.user_id = j.user_id AND t.operation_id = j.operation_id
  LEFT JOIN catalog_operations o ON j.kind = 'OPERATION_STEP' AND o.user_id = j.user_id AND o.operation_id = j.operation_id
  LEFT JOIN catalog_purges p ON j.kind = 'PURGE' AND p.user_id = j.user_id AND p.purge_id = j.operation_id
  LEFT JOIN catalog_query_sets s ON j.kind = 'QUERY_SET_BUILD' AND s.user_id = j.user_id AND s.set_id = j.payload_json::json->>'setId'
  WHERE j.state = 'BLOCKED'
    AND coalesce(t.status, o.status, p.status, '') NOT IN ('COMMITTED', 'CANCELED', 'FAILED', 'CONFLICT', 'COMPLETED', 'PARTIAL', 'CANCELLED', 'PURGED')
    AND coalesce(s.status, 'BUILDING') = 'BUILDING'
  ORDER BY j.updated_at DESC LIMIT ${LIST_MAX}`;

const BILLING_EVENTS_SQL = `SELECT event_id AS "eventId", event_type AS type, attempt_count AS attempts, last_error_code AS code, updated_at AS "since"
  FROM billing_webhook_events WHERE state = 'FAILED' AND next_attempt_at IS NULL AND provider <> 'legacy' ORDER BY updated_at DESC LIMIT ${LIST_MAX}`;
const BILLING_ACTIONS_SQL = `SELECT id AS "actionId", action_type AS type, attempt_count AS attempts, last_error_code AS code, updated_at AS "since"
  FROM billing_provider_actions WHERE state = 'FAILED' AND next_attempt_at IS NULL ORDER BY updated_at DESC LIMIT ${LIST_MAX}`;

// Correo de cuentas: hay envíos vencidos que nadie toma, o el último intento falló (varias veces) y desde entonces no ha salido ninguno.
const ACCOUNT_MAIL_SQL = `SELECT count(*) FILTER (WHERE state IN ('PENDING', 'RETRYABLE') AND available_at < now() - interval '15 minutes')::int AS waiting,
    count(*) FILTER (WHERE state IN ('RETRYABLE', 'FAILED') AND attempt_count >= 4 AND updated_at > now() - interval '1 day'
      AND updated_at > coalesce((SELECT max(sent_at) FROM auth_delivery_outbox), '-infinity'))::int AS failing
  FROM auth_delivery_outbox`;
const NOTICES_SQL = `SELECT mail_id::text AS "mailId", kind, created_at AS "since" FROM moderation_mail_outbox
  WHERE state = 'FAILED' AND kind <> 'OPERATIONS_ALERT' ORDER BY mail_id DESC LIMIT ${LIST_MAX}`;
// La tienda los reintenta sola cada hora (store/delivery.js retryMails).
const PURCHASE_MAILS_SQL = `SELECT order_id::text AS "orderId", delivered_at AS "since" FROM store_orders
  WHERE status = 'PAID' AND mail_sent_at IS NULL AND delivered_at BETWEEN now() - interval '30 days' AND now() - interval '2 hours'
  ORDER BY delivered_at DESC LIMIT ${LIST_MAX}`;

/** Solo lectura. */
async function stuckWork(pool) {
  const rows = async (sql) => (await pool.query(sql)).rows;
  const [worker] = await rows(WORKER_SQL);
  const [accounts] = await rows(ACCOUNT_MAIL_SQL);
  return {
    worker,
    jobs: await rows(JOBS_SQL),
    billing: { failedEvents: await rows(BILLING_EVENTS_SQL), failedActions: await rows(BILLING_ACTIONS_SQL) },
    store: await storeIssues(pool),
    mail: { accounts, failedNotices: await rows(NOTICES_SQL), purchases: await rows(PURCHASE_MAILS_SQL) },
  };
}

const refuse = (code, message) => new CatalogQueryError(code, 409, message);

// find → la fila (bloqueada) que se va a reintentar; ready → si de verdad está parada; again → la devuelve a su cola.
const RETRIES = Object.freeze({
  job: {
    find: `SELECT job_id AS id, kind, state, last_error AS error,
        (SELECT status FROM catalog_operations o WHERE o.user_id = j.user_id AND o.operation_id = j.operation_id AND j.kind = 'OPERATION_STEP') AS operation
      FROM catalog_jobs j WHERE job_id = $1 FOR UPDATE`,
    ready(row) {
      if (row.operation === 'BLOCKED') throw refuse('OPERATION_BLOCKED', 'a blocked bulk change cannot go on: its owner cancels it in the app and repeats it');
      return row.state === 'BLOCKED';
    },
    again: (client, row) => wake(client, row.id),
  },
  'billing-event': {
    find: `SELECT event_id AS id, provider, provider_environment AS environment, event_type AS kind, state, last_error_code AS error
      FROM billing_webhook_events WHERE event_id = $1 FOR UPDATE`,
    again: (client, row) => requeueFailedEvent(client, { provider: row.provider, environment: row.environment, eventId: row.id }),
  },
  'billing-action': {
    find: 'SELECT id, action_type AS kind, state, last_error_code AS error FROM billing_provider_actions WHERE id = $1 FOR UPDATE',
    again: (client, row) => client.query(`UPDATE billing_provider_actions SET next_attempt_at = now(), updated_at = now()
      WHERE id = $1 AND state = 'FAILED'`, [row.id]),
  },
  'store-event': {
    find: 'SELECT event_id AS id, event_type AS kind, state, last_error_code AS error FROM store_webhook_events WHERE event_id = $1 FOR UPDATE',
    again: (client, row) => client.query(`UPDATE store_webhook_events SET state = 'RECEIVED', attempts = 0, next_attempt_at = now()
      WHERE event_id = $1 AND state = 'FAILED'`, [row.id]),
  },
  notice: {
    find: 'SELECT mail_id::text AS id, kind, state, NULL AS error FROM moderation_mail_outbox WHERE mail_id::text = $1 FOR UPDATE',
    again: (client, row) => client.query("UPDATE moderation_mail_outbox SET state = 'PENDING', attempts = 0 WHERE mail_id = $1 AND state = 'FAILED'", [row.id]),
  },
});

/** Simulación → { plan }; de verdad → { result }, con el operador en audit_events. */
async function retryStuck(pool, { what, id, moderator, dryRun = true }) {
  const spec = RETRIES[what];
  return sharedTx(pool, 'retry-stuck', async (client) => {
    const found = (await client.query(spec.find, [id])).rows;
    if (found.length !== 1) throw notFound(what);
    const [row] = found;
    if (!(spec.ready ? spec.ready(row) : row.state === 'FAILED')) throw refuse('NOT_STUCK', `${what} ${id} is ${row.state}: there is nothing to retry`);
    const plan = { what, id, kind: row.kind, state: row.state, error: row.error };
    if (dryRun) return { plan };
    await spec.again(client, row);
    await client.query("INSERT INTO audit_events(id, event_type, subject_type, subject_id, details) VALUES ($1, 'operator_retry', $2, $3, $4)",
      [`operator_retry_${crypto.randomUUID()}`, what, id, JSON.stringify({ moderator })]);
    return { result: { ...plan, state: 'QUEUED' } };
  });
}

module.exports = { RETRY_KINDS: Object.freeze(Object.keys(RETRIES)), stuckWork, retryStuck };
