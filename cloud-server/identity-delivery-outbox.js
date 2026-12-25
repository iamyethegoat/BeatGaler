'use strict';

// The outbox of the account mails (auth_delivery_outbox): what a command leaves in it, and what the mail worker takes.

const { failure } = require('./identity-command');
const { pgJson } = require('./identity-input');
const { requireRowCount } = require('./identity-transaction');

function mapDelivery(row) {
  return row && { id: row.id, kind: row.kind, userId: row.user_id, signupId: row.signup_id, subjectRef: row.subject_ref,
    expiresAt: row.expires_at, state: row.state, attempts: row.attempt_count, claimId: row.claim_id,
    claimUntil: row.claim_until, secret: { ciphertext: row.secret_ciphertext, nonce: row.secret_nonce,
      keyVersion: row.secret_key_version } };
}
const DELIVERY_COLUMNS = `id, kind, user_id, signup_id, subject_ref, expires_at, state, attempt_count, claim_id, claim_until,
  secret_ciphertext, secret_nonce, secret_key_version`;
const DELIVERY_FIELDS = { state: 'state', claimId: 'claim_id', claimUntil: 'claim_until', attempts: 'attempt_count',
  errorCode: 'last_error_code', availableAt: 'available_at', sentAt: 'sent_at' };

async function enqueue(tx, delivery) {
  requireRowCount(await tx.query(`INSERT INTO auth_delivery_outbox (id, idempotency_key, signup_id, user_id, kind,
      subject_ref, destination_hash, public_payload, secret_ciphertext, secret_nonce, secret_key_version, state, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, 'PENDING', $12)`, [delivery.id,
    `${delivery.kind}:${delivery.subjectRef ?? delivery.id}`, delivery.signupId, delivery.userId, delivery.kind, delivery.subjectRef,
    delivery.destinationHash, JSON.stringify(pgJson(delivery.publicPayload, { max: 1024, field: 'delivery.public' })),
    delivery.secret.ciphertext, delivery.secret.nonce, delivery.secret.keyVersion,
    delivery.expiresAt == null ? null : new Date(delivery.expiresAt)]), 1);
  return { id: delivery.id };
}

async function cancelDeliveries(tx, { userId = null, signupId = null, kind = null, subjectRef = null }) {
  if ((userId == null) === (signupId == null)) throw failure('IDENTITY_TX_ABORTED');
  const { rowCount } = await tx.query(`UPDATE auth_delivery_outbox SET state = 'CANCELLED', claim_id = NULL,
      claim_until = NULL, updated_at = statement_timestamp()
    WHERE (CASE WHEN $1::text IS NOT NULL THEN user_id = $1 ELSE signup_id = $2 END)
      AND state IN ('PENDING', 'SENDING', 'RETRYABLE') AND ($3::text IS NULL OR kind = $3)
      AND ($4::text IS NULL OR subject_ref = $4)`, [userId, signupId, kind, subjectRef]);
  return rowCount;
}

// The store of the delivery processor (identity-account-delivery). `now(tx)` reads the PostgreSQL clock.
function createDeliveryStore({ pool, transactions, commandOptions, now: readNow }) {
  return {
    transact: work => transactions.run(work, commandOptions),
    now: readNow,
    async lockNext(tx) {
      return mapDelivery((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM auth_delivery_outbox
        WHERE (state IN ('PENDING', 'RETRYABLE') AND available_at <= clock_timestamp())
          OR (state = 'SENDING' AND (claim_until IS NULL OR claim_until <= clock_timestamp()))
        ORDER BY available_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]);
    },
    async lockById(tx, id) {
      return mapDelivery((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM auth_delivery_outbox WHERE id = $1 FOR UPDATE`,
        [id])).rows[0]);
    },
    async update(tx, id, fields) {
      const entries = Object.entries(fields).map(([key, value]) => {
        if (!DELIVERY_FIELDS[key]) throw failure('IDENTITY_TX_ABORTED');
        return [DELIVERY_FIELDS[key], typeof value === 'number' && key !== 'attempts' ? new Date(value) : value];
      });
      requireRowCount(await tx.query(`UPDATE auth_delivery_outbox SET ${entries.map(([column], i) => `${column} = $${i + 2}`)
        .join(', ')}, updated_at = statement_timestamp() WHERE id = $1`, [id, ...entries.map(([, value]) => value)]), 1);
    },
    async readCurrent(tx, row) {
      const now = await readNow(tx);
      if (row.kind === 'signup_verification') {
        const current = (await tx.query(`SELECT id AS "signupId", status, email_normalized AS email, expires_at AS "expiresAt",
            challenge_expires_at AS "challengeExpiresAt", link_token_hash AS "linkHash", manual_code_hash AS "codeHash",
            false AS deleted FROM pending_signups WHERE id = $1 AND archived_at IS NULL`, [row.signupId])).rows[0] ?? null;
        return { current, now };
      }
      const { rows: [current = null] } = await tx.query(`SELECT u.id AS "userId", lower(btrim(u.email)) AS "accountEmail",
          EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id) AS deleted,
          t.token_hash AS "tokenRef", t.expires_at AS "tokenExpiresAt",
          c.request_id AS "changeRef", c.expires_at AS "changeExpiresAt", c.state AS "changeState", c.new_email AS "changeEmail"
        FROM users u LEFT JOIN account_tokens t ON t.user_id = u.id AND t.token_hash = $2 AND t.kind = $3
        LEFT JOIN auth_email_changes c ON c.user_id = u.id AND c.request_id = $2
        WHERE u.id = $1 AND u.provisional_id IS NULL`, [row.userId, row.subjectRef, row.kind]);
      if (!current) return { current: null, now };
      const base = { userId: current.userId, deleted: current.deleted, accountEmail: current.accountEmail };
      if (row.kind === 'email_change_confirmation') {
        return { now, current: { ...base, subjectRef: current.changeRef, expiresAt: current.changeExpiresAt,
          status: current.changeState, email: current.changeEmail } };
      }
      return { now, current: { ...base, subjectRef: current.tokenRef, expiresAt: current.tokenExpiresAt,
        consumed: current.tokenRef === null, email: current.accountEmail } };
    },
    async markSignupSent({ signupId, proof }) {
      await pool.query(`UPDATE pending_signups SET status = 'CODE_SENT', last_sent_at = clock_timestamp(),
          updated_at = clock_timestamp()
        WHERE id = $1 AND status = 'DELIVERY_PENDING' AND link_token_hash = $2 AND manual_code_hash = $3`,
      [signupId, proof?.linkHash, proof?.codeHash]);
    },
  };
}

module.exports = { cancelDeliveries, createDeliveryStore, enqueue };
