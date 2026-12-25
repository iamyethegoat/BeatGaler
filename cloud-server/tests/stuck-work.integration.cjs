'use strict';
// Lo atascado (stuck-work.js, stuck-watch.js) y las órdenes `stuck` y `retry` del operador, sobre el PostgreSQL desechable de
// `node scripts/run-cloud-tests.mjs --integration` (DATABASE_URL). El correo es un doble; nada sale de la máquina.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { createStuckWatch } = require('../stuck-watch');
const { createModerationMail } = require('../moderation-mail');
const { createModerationCli } = require('../operator/moderation-cli');
const { createCatalogWorker } = require('../catalog/worker');
const { renderAccountEmail } = require('../account-email-ses');
const { prepareLab, nativeLibrary } = require('./helpers/catalog-copies-lab.cjs');

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 6 });
let lib;
test.before(async () => { await applyMigrations(pool); await prepareLab(pool); lib = await nativeLibrary(pool); });
test.after(() => pool.end());

const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
const lines = [];
const watch = (billingOff = false) => createStuckWatch({ pool, billingOff: () => billingOff, log: (line) => lines.push(line) }).check();
const alerts = async () => (await one("SELECT count(*)::int AS n FROM moderation_mail_outbox WHERE kind = 'OPERATIONS_ALERT'")).n;
const cli = createModerationCli({ pool, confirm: async () => assert.fail('--confirm hace de confirmación') });
const retry = (what, id, ...more) => cli.run(['retry', what, id, '--moderator', 'purp', ...more]);
const job = (jobId, kind, operationId = null) => pool.query(`INSERT INTO catalog_jobs(job_id, user_id, kind, operation_id, state, attempts, last_error)
  VALUES ($1, $2, $3, $4, 'BLOCKED', 8, 'VERIFY_INCONCLUSIVE: no usable evidence')`, [jobId, lib.userId, kind, operationId]);

test('un trabajo parado avisa una vez al empezar y otra al resolverse; el operador lo reintenta', async () => {
  assert.deepEqual(await watch(), { opened: [], closed: [] });
  assert.equal(await alerts(), 0, 'sin problemas no hay correo');

  await job('job-stuck-1', 'TRANSFER_VERIFY', 'op-private-1');
  assert.deepEqual(await watch(), { opened: ['JOBS_BLOCKED'], closed: [] });
  assert.deepEqual(await watch(), { opened: [], closed: [] }, 'mientras dura no se repite');
  assert.equal(await alerts(), 1);

  const sent = [];
  const mail = createModerationMail({ pool, alertTo: 'owner@fake.invalid', send: async (message) => { sent.push(message); } });
  assert.equal((await mail.deliverOnce()).outcome, 'SENT');
  assert.deepEqual([sent[0].kind, sent[0].to], ['operations_alert', 'owner@fake.invalid']);
  const { text } = renderAccountEmail(sent[0].kind, sent[0].token);
  assert.match(text, /Needs attention: catalog jobs are blocked\./);
  assert.ok(!`${text}${lines.join()}`.includes('op-private-1') && !text.includes(lib.userId), 'el correo no lleva datos');

  const stuck = (await cli.run(['stuck'])).result;
  assert.deepEqual(stuck.jobs.map((row) => [row.jobId, row.kind]), [['job-stuck-1', 'TRANSFER_VERIFY']]);
  const dry = (await retry('job', 'job-stuck-1')).result;
  assert.deepEqual([dry.mode, dry.plan.state], ['dry-run', 'BLOCKED']);
  assert.equal((await one("SELECT state FROM catalog_jobs WHERE job_id = 'job-stuck-1'")).state, 'BLOCKED', 'la simulación no escribe');
  await assert.rejects(retry('job', 'job-stuck-1', '--apply', '--confirm', 'other'), (e) => e.code === 'NOT_CONFIRMED');
  await retry('job', 'job-stuck-1', '--apply', '--confirm', 'job-stuck-1');
  assert.deepEqual(await one("SELECT state, attempts FROM catalog_jobs WHERE job_id = 'job-stuck-1'"), { state: 'QUEUED', attempts: 0 });
  assert.deepEqual((await one("SELECT subject_id, details FROM audit_events WHERE event_type = 'operator_retry'")), { subject_id: 'job-stuck-1', details: { moderator: 'purp' } });
  await assert.rejects(retry('job', 'job-stuck-1'), (e) => e.code === 'NOT_STUCK');
  await assert.rejects(retry('job', 'job-nope'), (e) => e.code === 'NOT_FOUND');

  assert.deepEqual(await watch(), { opened: [], closed: ['JOBS_BLOCKED'] });
  assert.equal(await alerts(), 2);
});

const transfer = (operationId, status, lastError = null) => pool.query(`INSERT INTO catalog_transfer_operations(user_id, operation_id, generation_id, authority_era,
    authority_epoch, kind, idempotency_key, request_hash, intent_json, status, beat_id, chat_id, sender_id, last_error, completed_at)
  SELECT user_id, $2, active_generation_id, authority_era, authority_epoch, 'IMPORT', 'k-' || $2, repeat('a', 64), '{}', $3, 'b-' || $2, '-1001', '20', $4,
    CASE WHEN $3 IN ('COMMITTED', 'CANCELED', 'FAILED') THEN now() END
  FROM catalog_libraries WHERE user_id = $1`, [lib.userId, operationId, status, lastError]);

test('una subida lista cuyo commit se paró cuenta; una terminada y un conjunto de resultados listo no', async () => {
  await transfer('op-ready-1', 'READY');
  await transfer('op-done-1', 'COMMITTED');
  await job('job-commit-ready-1', 'TRANSFER_COMMIT', 'op-ready-1');
  await job('job-commit-done-1', 'TRANSFER_COMMIT', 'op-done-1');
  await pool.query(`INSERT INTO catalog_query_sets(user_id, set_id, generation_id, authority_era, authority_epoch, scope, predicate_json, predicate_version,
      predicate_hash, base_revision, status)
    SELECT user_id, 'set-1', active_generation_id, authority_era, authority_epoch, 'ACTIVE', '{}', 1, repeat('b', 64), 1, 'READY'
    FROM catalog_libraries WHERE user_id = $1`, [lib.userId]);
  await job('job-set-1', 'QUERY_SET_BUILD');
  await pool.query(`UPDATE catalog_jobs SET payload_json = '{"setId":"set-1"}' WHERE job_id = 'job-set-1'`);
  assert.deepEqual((await cli.run(['stuck'])).result.jobs.map((row) => row.jobId), ['job-commit-ready-1']);
  await pool.query("DELETE FROM catalog_jobs WHERE job_id LIKE 'job-commit-%' OR job_id = 'job-set-1'");
});

test('con un bloqueo ya avisado, otro nuevo vuelve a avisar una vez; los de antes no', async () => {
  await job('job-old', 'TRANSFER_RECONCILE', 'op-old');
  assert.deepEqual((await watch()).opened, ['JOBS_BLOCKED']);
  const before = await alerts();
  await job('job-new', 'TRANSFER_RECONCILE', 'op-new');
  assert.deepEqual(await watch(), { opened: ['JOBS_BLOCKED'], closed: [] });
  assert.deepEqual(await watch(), { opened: [], closed: [] }, 'los mismos no se repiten');
  assert.equal(await alerts(), before + 1);
  assert.match((await one('SELECT detail FROM moderation_mail_outbox ORDER BY mail_id DESC LIMIT 1')).detail, /^Needs attention: more catalog jobs are blocked\.$/);
  await pool.query("DELETE FROM catalog_jobs WHERE job_id = 'job-new'");
  assert.deepEqual(await watch(), { opened: [], closed: [] }, 'uno menos no es noticia');
  await pool.query("DELETE FROM catalog_jobs WHERE job_id = 'job-old'");
  assert.deepEqual((await watch()).closed, ['JOBS_BLOCKED']);
});

test('un cambio en lote bloqueado no se reanuda: lo cancela su dueño; uno ya cancelado no cuenta', async () => {
  await pool.query(`INSERT INTO catalog_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind, idempotency_key, request_hash, payload_json, status)
    SELECT user_id, 'op-bulk-1', active_generation_id, authority_era, authority_epoch, 'TAG_RENAME', 'k-bulk-1', repeat('a', 64), '{}', 'BLOCKED'
    FROM catalog_libraries WHERE user_id = $1`, [lib.userId]);
  await job('job-bulk-1', 'OPERATION_STEP', 'op-bulk-1');
  await assert.rejects(retry('job', 'job-bulk-1'), (e) => e.code === 'OPERATION_BLOCKED');
  assert.deepEqual((await cli.run(['stuck'])).result.jobs.map((row) => row.jobId), ['job-bulk-1']);
  await pool.query("UPDATE catalog_operations SET status = 'CANCELLED', completed_at = now() WHERE operation_id = 'op-bulk-1'");
  assert.deepEqual((await cli.run(['stuck'])).result.jobs, []);
});

test('el worker late desde su bucle; sin latido, avisa', async () => {
  await pool.query("INSERT INTO worker_heartbeat(owner, seen_at) VALUES ('old', now() - interval '6 minutes')");
  assert.deepEqual((await watch()).opened, ['WORKER_DOWN']);
  const operations = { claimJobs: async () => [], expireAbandonedImports: async () => ({ expired: 0, failed: 0 }) };
  const worker = createCatalogWorker({ pool, operations, owner: 'w-test', options: { pollMs: 5 } });
  worker.start();
  await worker.stop();
  assert.equal((await one('SELECT owner FROM worker_heartbeat')).owner, 'w-test');
  assert.deepEqual((await watch()).closed, ['WORKER_DOWN']);
});

test('avisos de pago agotados, facturación apagada y correo que no sale', async () => {
  await pool.query(`INSERT INTO billing_webhook_events(event_id, event_type, subject_id, provider_created_at, state, provider, provider_environment, attempt_count, last_error_code)
    VALUES ('evt_polar_1', 'order.paid', 'order_1', 1, 'FAILED', 'polar', 'production', 12, 'BILLING_X')`);
  await pool.query("INSERT INTO store_webhook_events(event_id, event_type, payload, state, attempts, last_error_code) VALUES ('evt_store_1', 'charge.succeeded', '{}', 'FAILED', 12, 'X')");
  await pool.query("INSERT INTO moderation_mail_outbox(kind, to_moderators, state, attempts) VALUES ('MODERATOR_ALERT', true, 'FAILED', 6)");
  const { opened } = await watch(true);
  assert.deepEqual(opened, ['BILLING_FAILED', 'STORE_EVENTS_FAILED', 'MAIL_STUCK', 'BILLING_OFF']);

  const { mail_id: mailId } = await one("SELECT mail_id::text FROM moderation_mail_outbox WHERE state = 'FAILED'");
  for (const [what, id] of [['billing-event', 'evt_polar_1'], ['store-event', 'evt_store_1'], ['notice', mailId]]) await retry(what, id, '--apply', '--confirm', id);
  assert.equal((await one("SELECT next_attempt_at IS NOT NULL AS due FROM billing_webhook_events WHERE event_id = 'evt_polar_1'")).due, true);
  assert.deepEqual(await one("SELECT state, attempts FROM store_webhook_events WHERE event_id = 'evt_store_1'"), { state: 'RECEIVED', attempts: 0 });
  assert.deepEqual((await watch()).closed.sort(), ['BILLING_FAILED', 'BILLING_OFF', 'MAIL_STUCK', 'STORE_EVENTS_FAILED']);
  await assert.rejects(retry('everything', 'x'), (e) => e.stop === 'USAGE');
});
