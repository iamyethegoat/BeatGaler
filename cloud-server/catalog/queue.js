'use strict';

const { canonicalJson } = require('./authority');

// C7: the only INSERT INTO catalog_jobs. The caller passes its connection (the transaction client, or the pool for
// autocommit). A job_id already queued is kept once; `onConflict: 'fail'` reports it as 23505 instead.
function enqueue(connection, uid, { jobId, kind, operationId, payload, onConflict }) {
  const conflict = onConflict === 'fail' ? '' : ' ON CONFLICT (job_id) DO NOTHING';
  return connection.query(`INSERT INTO catalog_jobs(job_id, user_id, kind, operation_id, payload_json) VALUES ($1, $2, $3, $4, $5)${conflict}`,
    [jobId, uid, kind, operationId, canonicalJson(payload)]);
}

// Un trabajo que espera su próximo intento o quedó parado (BLOCKED) vuelve a la cola ya, con los intentos a cero. → ¿había algo que mover?
async function wake(connection, jobId) {
  const { rowCount } = await connection.query(`UPDATE catalog_jobs SET state = 'QUEUED', attempts = 0, next_attempt_at = now()
    WHERE job_id = $1 AND state IN ('QUEUED', 'BLOCKED')`, [jobId]);
  return rowCount > 0;
}

module.exports = { enqueue, wake };
