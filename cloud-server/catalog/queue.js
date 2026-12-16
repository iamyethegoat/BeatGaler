'use strict';

const { canonicalJson } = require('./authority');

// C7: the only INSERT INTO catalog_jobs. The caller passes its connection (the transaction client, or the pool for
// autocommit). A job_id already queued is kept once; `onConflict: 'fail'` reports it as 23505 instead.
function enqueue(connection, uid, { jobId, kind, operationId, payload, onConflict }) {
  const conflict = onConflict === 'fail' ? '' : ' ON CONFLICT (job_id) DO NOTHING';
  return connection.query(`INSERT INTO catalog_jobs(job_id, user_id, kind, operation_id, payload_json) VALUES ($1, $2, $3, $4, $5)${conflict}`,
    [jobId, uid, kind, operationId, canonicalJson(payload)]);
}

module.exports = { enqueue };
