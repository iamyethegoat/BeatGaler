'use strict';

// SQL of the pending signups (identity-signups). Each write takes the caller's transaction; a null one reads detached.

const { sha256String } = require('./auth-helpers');
const { failure } = require('./identity-command');
const { ms, vaultUse } = require('./identity-sql');
const { requireRowCount } = require('./identity-transaction');
const { PASSWORD_HASH_ALGORITHM } = require('./password-kdf');

// pending_signups: the P4 store speaks database milliseconds; PostgreSQL keeps timestamptz.
const SIGNUP_TIMES = new Set(['challenge_expires_at', 'last_requested_at', 'last_sent_at', 'verified_at', 'expires_at',
  'created_at', 'updated_at', 'activation_until', 'archived_at']);
const SIGNUP_COLUMNS = ['id', 'email_normalized', 'username_base', 'password_hash', 'password_salt', 'installation_id',
  'continuation_hash', 'link_token_hash', 'manual_code_hash', 'challenge_expires_at', 'challenge_failures', 'resend_count',
  'last_requested_at', 'last_sent_at', 'status', 'verified_at', 'activated_user_id', 'expires_at', 'created_at',
  'updated_at', 'activation_id', 'activation_until', 'archived_at', 'activation_error'];
const SIGNUP_WRITABLE = new Set(SIGNUP_COLUMNS.filter(column => !['created_at', 'updated_at'].includes(column)));
const SIGNUP_SELECT = SIGNUP_COLUMNS.map(column => SIGNUP_TIMES.has(column) ? `${ms(column)} AS ${column}`
  : column === 'activation_id' ? 'activation_id::text AS activation_id' : column).join(', ');

function signupValues(row) {
  const columns = Object.keys(row);
  if (!columns.length || columns.some(column => !SIGNUP_WRITABLE.has(column))) throw failure('IDENTITY_TX_ABORTED');
  return { columns, values: columns.map(column => row[column]),
    cast: (column, n) => (SIGNUP_TIMES.has(column) ? `to_timestamp($${n}::float8 / 1000)`
      : column === 'activation_id' ? `$${n}::uuid` : `$${n}`) };
}

// `one(tx, sql, values)`: the first row of a read, or null.
function createSignupStore(one) {
  return {
    readSignup: (tx, id) => one(tx, `SELECT ${SIGNUP_SELECT} FROM pending_signups WHERE id = $1`, [id]),
    readSignupByEmail: (tx, email) => one(tx, `SELECT ${SIGNUP_SELECT} FROM pending_signups
      WHERE email_normalized = $1 AND archived_at IS NULL`, [email]),
    async lockSignup(tx, id) {
      await tx.query('SELECT 1 FROM pending_signups WHERE id = $1 FOR UPDATE', [id]);
    },
    async updateSignup(tx, id, patch) {
      const { columns, values, cast } = signupValues(patch);
      requireRowCount(await tx.query(`UPDATE pending_signups SET ${columns.map((column, i) => `${column} = ${cast(column, i + 2)}`)
        .join(', ')}, updated_at = statement_timestamp() WHERE id = $1`, [id, ...values]), 1);
    },
    async insertSignup(tx, row) {
      const { columns, values, cast } = signupValues(row);
      requireRowCount(await tx.query(`INSERT INTO pending_signups (${columns.join(', ')}, created_at, updated_at)
        VALUES (${columns.map((column, i) => cast(column, i + 1)).join(', ')}, statement_timestamp(), statement_timestamp())`,
      values), 1);
    },
    async emailOwner(tx, email) {
      return one(tx, 'SELECT id FROM users WHERE lower(btrim(email)) = $1 ORDER BY id LIMIT 1', [email]);
    },
    async readEvidence(tx, { signupId, userId, installationId }) {
      const row = await one(tx, `SELECT
        (SELECT to_jsonb(x) FROM (SELECT id, provisional_id, email, username, username_source, password_hash, password_salt,
          password_hash_algorithm FROM users WHERE id = $2) x) AS "user",
        EXISTS (SELECT 1 FROM account_tombstones WHERE user_id = $2) AS tombstone,
        (SELECT jsonb_build_object('user_id', v.user_id, 'telegram_chat_id', v.telegram_chat_id, 'used', ${vaultUse('$2')})
          FROM vaults v WHERE v.user_id = $2) AS vault,
        (SELECT jsonb_build_object('installation_id', i.installation_id, 'user_id', i.user_id, 'token', i.reserved_by)
          FROM account_installations i WHERE i.installation_id = $3) AS installation,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('step', l.step, 'state', l.state, 'attempt_count', l.attempt_count,
          'started_at', l.started_at, 'completed_at', l.completed_at, 'last_error_code', l.last_error_code,
          'idempotency_key', l.idempotency_key, 'external_ref', l.external_ref) ORDER BY l.step)
          FROM auth_provisioning_ledger l WHERE l.signup_id = $1), '[]'::jsonb) AS ledger,
        (EXISTS (SELECT 1 FROM auth_sessions WHERE user_id = $2) OR EXISTS (SELECT 1 FROM provider_identities WHERE user_id = $2)
          OR EXISTS (SELECT 1 FROM account_tokens WHERE user_id = $2)) AS "otherEffects"`,
      [signupId, userId, installationId ?? null]);
      return { ...row, user: row.user ?? null, vault: row.vault ?? null, installation: row.installation ?? null };
    },
    async codeFailures(tx, { scope, email, windowMs }) {
      const row = await one(tx, `SELECT request_count FROM auth_rate_limit_buckets WHERE scope = $1 AND key_hash = $2
        AND window_started_at > clock_timestamp() - interval '1 millisecond' * $3`, [scope, sha256String(email), windowMs]);
      return Number(row?.request_count ?? 0);
    },
    // The durable bucket of auth-durable-abuse-controls, inside the command and on the PostgreSQL clock.
    async consumeCodeFailure(tx, { scope, email, limit, windowMs }) {
      const window = "interval '1 millisecond' * $3";
      const reset = `b.window_started_at <= clock_timestamp() - ${window}`; // the target is aliased: b, not the table name
      const row = await one(tx, `INSERT INTO auth_rate_limit_buckets AS b (scope, key_hash, window_started_at, request_count,
          expires_at, updated_at)
        VALUES ($1, $2, clock_timestamp(), 1, clock_timestamp() + ${window}, clock_timestamp())
        ON CONFLICT (scope, key_hash) DO UPDATE SET
          window_started_at = CASE WHEN ${reset} THEN clock_timestamp() ELSE b.window_started_at END,
          request_count = CASE WHEN ${reset} THEN 1 ELSE b.request_count + 1 END,
          expires_at = CASE WHEN ${reset} THEN clock_timestamp() + ${window} ELSE b.window_started_at + ${window} END,
          updated_at = clock_timestamp()
        RETURNING request_count`, [scope, sha256String(email), windowMs]);
      return { allowed: Number(row.request_count) <= limit };
    },
    // §4.2 fence: a live reservation of another token is never overwritten (0 rows → INSTALLATION_CLAIM_BUSY).
    async reserveInstallation(tx, { installationId, token, until }) {
      const { rowCount } = await tx.query(`INSERT INTO account_installations AS i (installation_id, reserved_by, reserved_until)
        VALUES ($1, $2, to_timestamp($3::float8 / 1000))
        ON CONFLICT (installation_id) DO UPDATE SET reserved_by = EXCLUDED.reserved_by,
          reserved_until = EXCLUDED.reserved_until
        WHERE i.user_id IS NULL AND (i.reserved_by IS NULL OR i.reserved_until <= clock_timestamp() OR i.reserved_by = $2)`,
      [installationId, token, until]);
      if (rowCount !== 1) throw failure('INSTALLATION_CLAIM_BUSY');
    },
    async releaseReservation(tx, installationId, token) {
      await tx.query('DELETE FROM account_installations WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $2',
        [installationId, token]);
    },
    async finishUser(tx, { userId, username, email, hash, salt }) {
      requireRowCount(await tx.query(`UPDATE users SET username = $2, username_source = 'beatgaler', email = $3,
          password_hash = $4, password_salt = $5, password_hash_algorithm = $6, provisional_id = NULL,
          updated_at = statement_timestamp()
        WHERE id = $1 AND provisional_id IS NOT NULL`, [userId, username, email, hash, salt, PASSWORD_HASH_ALGORITHM]), 1);
    },
    async writeVerification(tx, { userId, emailHash, verifiedAt }) {
      requireRowCount(await tx.query(`INSERT INTO user_email_verifications (user_id, email_hash, verified_at)
        VALUES ($1, $2, to_timestamp($3::float8 / 1000))
        ON CONFLICT (user_id) DO UPDATE SET email_hash = EXCLUDED.email_hash, verified_at = EXCLUDED.verified_at`,
      [userId, emailHash, verifiedAt]), 1);
    },
    async stampFailure(tx, userId) {
      requireRowCount(await tx.query('UPDATE users SET identity_command_id = $2 WHERE id = $1', [userId, tx.commandId]), 1);
    },
  };
}

module.exports = { createSignupStore };
