'use strict';
// Trabajos del worker (C8): encolar, despertar, reclamar con arriendo, renovar, completar y fallar.

const { requireUserId } = require('./contract');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { retryDeadlock } = require('./library-tx');
const queue = require('./queue');

const JOB_LEASE_MS = 60_000;
const JOB_CLAIM_MAX = 10;
const JOB_BACKOFF_MAX_MS = 15 * 60_000;
const JOB_TRANSIENT_FAILURES_TO_BLOCK = 8;

// Fallo: transitorio → backoff exponencial con jitter (≤15 min; FLOOD_WAIT/Retry-After manda si es mayor); 8 transitorios → BLOCKED; permanente →
// BLOCKED inmediato.
function backoffMs(attempts, retryAfterMs = 0, jitter = Math.random) {
  const base = Math.min(JOB_BACKOFF_MAX_MS, 1000 * 2 ** Math.min(attempts, 10));
  const withJitter = Math.round(base * (0.5 + jitter() * 0.5));
  return Math.max(withJitter, retryAfterMs);
}

function createCatalogJobs({ pool, libraryTx, randomUUID }) {
  const { translateError: sqlError } = libraryTx;

  // ---------- Jobs C8 (primitivas; el bucle es T10) ----------
  async function enqueueJob({ userId, kind, operationId = null, payload = {}, jobId = `job-${randomUUID()}` } = {}) {
    const uid = requireUserId(userId);
    if (!['TRANSFER_VERIFY', 'TRANSFER_COMMIT', 'TRANSFER_RECONCILE', 'QUERY_SET_BUILD', 'OPERATION_STEP', 'PURGE'].includes(kind))
      throw inputInvalid('JOB_KIND');
    try {
      await libraryTx.enqueueAutocommit(uid, { jobId, kind, operationId, payload, onConflict: 'fail' });
      return { jobId };
    } catch (error) {
      throw sqlError(error);
    }
  }
  // El trabajo que espera (o quedó parado) se intenta ya: lo que esperaba acaba de llegar.
  async function wakeJob({ jobId } = {}) {
    try {
      return await queue.wake(pool, jobId);
    } catch (error) {
      throw sqlError(error);
    }
  }
  const claimJobs = (h) => retryDeadlock(() => claimOnce(h));
  async function claimOnce({ owner, limit = JOB_CLAIM_MAX, leaseMs = JOB_LEASE_MS, kinds = null } = {}) {
    if (typeof owner !== 'string' || !owner) throw inputInvalid('OWNER');
    const n = Math.min(JOB_CLAIM_MAX, Math.max(1, limit));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try {
        const params = [n];
        let kindSql = '';
        if (kinds) {
          params.push(kinds);
          kindSql = ' AND kind = ANY($2::text[])';
        }
        // T12: paréntesis explícitos; sin ellos el filtro de tipos solo aplicaba a los leases vencidos y un claim por tipo reclamaba cualquier
        // QUEUED. T19-N: una corrida de restore sin reconciliar (HELD/BLOCKED) apaga el reclamo de jobs en toda la instancia (§11: workers apagados).
        // Por turnos entre bibliotecas: dentro de una, por orden de llegada; lo que ya tiene en marcha le gasta turno. A igual turno decide el azar:
        // con la antigüedad, dos lotes grandes dejarían esperando a quien acaba de subir un beat. `ready` se repite sobre la fila bloqueada
        // porque otro worker puede haberla tomado entre la lectura y el bloqueo.
        const ready = "((state = 'QUEUED' AND next_attempt_at <= now()) OR (state = 'LEASED' AND lease_until <= now()))";
        const picked = (
          await client.query(
            `WITH busy AS ( SELECT user_id, count(*) AS running FROM catalog_jobs
              WHERE state = 'LEASED' AND lease_until > now()
              GROUP BY user_id ),
              queue AS ( SELECT q.job_id,
                coalesce(b.running, 0) + row_number() OVER (PARTITION BY q.user_id
                  ORDER BY q.next_attempt_at, q.created_at) AS turn
                FROM (SELECT job_id, user_id, next_attempt_at, created_at FROM catalog_jobs WHERE ${ready}${kindSql}) q
                LEFT JOIN busy b USING (user_id) ) SELECT job_id
              FROM catalog_jobs
              JOIN queue USING (job_id)
              WHERE ${ready} AND NOT EXISTS (SELECT 1 FROM catalog_restore_runs r WHERE r.status <> 'RECONCILED')
              ORDER BY turn, random() LIMIT $1 FOR UPDATE OF catalog_jobs SKIP LOCKED`,
            params,
          )
        ).rows.map((r) => r.job_id);
        const claimed = [];
        for (const jobId of picked) {
          const r = await client.query(
            `UPDATE catalog_jobs
              SET state = 'LEASED', lease_owner = $2, lease_generation = lease_generation + 1,
                lease_until = now() + make_interval(secs => $3), attempts = attempts + 1
              WHERE job_id = $1
              RETURNING job_id, user_id, kind, operation_id, payload_json, lease_generation::text AS lease_generation,
                lease_until, attempts`,
            [jobId, owner, leaseMs / 1000],
          );
          const j = r.rows[0];
          claimed.push({
            jobId: j.job_id,
            userId: j.user_id,
            kind: j.kind,
            operationId: j.operation_id,
            payload: JSON.parse(j.payload_json),
            lease: { owner, generation: j.lease_generation, until: j.lease_until },
            attempts: j.attempts,
          });
        }
        await client.query('COMMIT'); // COMMIT y release antes de ejecutar (C8)
        return claimed;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    } catch (error) {
      throw sqlError(error);
    } finally {
      client.release();
    }
  }
  // Un cambio en un trabajo que solo vale mientras el arriendo siga siendo de este worker (fencing por owner + generación).
  async function whileLeased({ jobId, lease }, set, fenced, extra = []) {
    try {
      const { rows } = await pool.query(
        `UPDATE catalog_jobs SET ${set}
          WHERE job_id = $1 AND state = 'LEASED' AND lease_owner = $2 AND lease_generation = $3::bigint RETURNING lease_until`,
        [jobId, lease.owner, lease.generation, ...extra],
      );
      if (!rows.length) throw new CatalogQueryError('LEASE_FENCED', 409, fenced, { job_id: jobId });
      return rows[0];
    } catch (error) {
      throw sqlError(error);
    }
  }
  // Renovación en transacción independiente.
  async function renewJobLease({ jobId, lease, leaseMs = JOB_LEASE_MS } = {}) {
    const row = await whileLeased({ jobId, lease }, 'lease_until = now() + make_interval(secs => $4)', 'lease is no longer owned', [
      leaseMs / 1000,
    ]);
    return { jobId, until: row.lease_until };
  }
  async function completeJob({ jobId, lease } = {}) {
    await whileLeased(
      { jobId, lease },
      "state = 'DONE', completed_at = now(), lease_owner = NULL, lease_until = NULL",
      'stale worker: completion ignored',
    );
    return { jobId, state: 'DONE' };
  }
  // `waited`: su biblioteca estaba ocupada; no es un fallo: vuelve a su sitio en la cola sin gastar intento.
  const failJob = (h) => retryDeadlock(() => failOnce(h));
  async function failOnce({
    jobId,
    lease,
    error,
    transient = true,
    retryAfterMs = 0,
    waited = false,
    maxAttempts = JOB_TRANSIENT_FAILURES_TO_BLOCK,
  } = {}) {
    // Fencing atómico: lectura y actualización en una transacción con el job bloqueado (FOR UPDATE) y el lease repetido en el WHERE del UPDATE.
    let client = null;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const j = (
        await client.query(
          `SELECT attempts, user_id, kind, operation_id FROM catalog_jobs
            WHERE job_id = $1 AND state = 'LEASED' AND lease_owner = $2 AND lease_generation = $3::bigint FOR UPDATE`,
          [jobId, lease.owner, lease.generation],
        )
      ).rows[0];
      if (!j) throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker: failure ignored', { job_id: jobId });
      const blocked = !waited && (!transient || j.attempts >= maxAttempts);
      const delay = waited ? 0 : backoffMs(j.attempts, retryAfterMs);
      const r = await client.query(
        `UPDATE catalog_jobs
          SET state = $2, lease_owner = NULL, lease_until = NULL, last_error = $3, next_attempt_at = CASE
            WHEN $7::int = 1 THEN next_attempt_at ELSE now() + make_interval(secs => $4) END, attempts = attempts - $7::int
          WHERE job_id = $1 AND state = 'LEASED' AND lease_owner = $5 AND lease_generation = $6::bigint
          RETURNING state, next_attempt_at`,
        [
          jobId,
          blocked ? 'BLOCKED' : 'QUEUED',
          String(error ?? '').slice(0, 1000),
          delay / 1000,
          lease.owner,
          lease.generation,
          waited ? 1 : 0,
        ],
      );
      if (!r.rows.length) throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker: failure ignored', { job_id: jobId });
      if (blocked && j.kind === 'OPERATION_STEP' && j.operation_id) {
        await client.query(
          `UPDATE catalog_operations SET status = 'BLOCKED'
            WHERE user_id = $1 AND operation_id = $2 AND status IN ('QUEUED', 'RUNNING')`,
          [j.user_id, j.operation_id],
        );
      }
      await client.query('COMMIT');
      return { jobId, state: r.rows[0].state, nextAttemptAt: r.rows[0].next_attempt_at, delayMs: delay };
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      throw sqlError(error);
    } finally {
      client?.release();
    }
  }

  return { enqueueJob, wakeJob, claimJobs, renewJobLease, completeJob, failJob, backoffMs };
}

module.exports = { JOB_LEASE_MS, JOB_CLAIM_MAX, JOB_BACKOFF_MAX_MS, JOB_TRANSIENT_FAILURES_TO_BLOCK, createCatalogJobs };
