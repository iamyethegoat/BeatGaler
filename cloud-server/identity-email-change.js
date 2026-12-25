'use strict';

// The change of an account's email: one pending challenge per account, confirmed with a short code sent to the new
// address. Every function runs inside the caller's transaction; `shared` brings the steps of identity-account-auth.

const { randomBytes } = require('node:crypto');
const { normalizeEmail, sha256Bytes, sha256String } = require('./auth-helpers');
const { failure } = require('./identity-command');
const { permitSensitive, requireSession, sameHash } = require('./identity-proofs');
const { requireRowCount } = require('./identity-transaction');
const { writePassword, writeVerification } = require('./identity-account-writes');

const EMAIL_CHANGE_LIMIT = 5;
const EMAIL_CHANGE_COOLDOWN_MS = 60_000;

// Expires the pending change of the user, or only the one that this session started.
async function expirePendingChange(tx, userId, sessionHash = null) {
  const { rows } = await tx.query(`UPDATE auth_email_changes SET state = 'EXPIRED', token_hash = $3,
    updated_at = statement_timestamp() WHERE user_id = $1 AND state = 'PENDING'
    AND ($2::text IS NULL OR session_key_hash = $2) RETURNING request_id`,
  [userId, sessionHash, sha256Bytes(randomBytes(32))]);
  return rows;
}

function checkDelivery(delivery, { kind, userId, subjectRef, email }) {
  if (delivery?.kind !== kind || delivery.userId !== userId || delivery.subjectRef !== subjectRef ||
      delivery.destinationHash !== sha256String(email) || delivery.signupId !== null) {
    throw failure('IDENTITY_DELIVERY_MISMATCH');
  }
}

function createEmailChange({ enqueue, cancelDeliveries, lockEmail, shared }) {
  const { bump, cancelPendingChange, lockActor, revokeAllForUser } = shared;

  async function readPendingChange(query, userId, lock = false) {
    const { rows } = await query(`SELECT request_id, old_email, new_email, token_hash, state, session_key_hash,
      attempt_count, delivery_count, expires_at, expires_at <= statement_timestamp() AS expired,
      GREATEST(0, CEIL(EXTRACT(EPOCH FROM (last_delivery_at - statement_timestamp())) * 1000 + $2))::int AS retry_ms
      FROM auth_email_changes WHERE user_id = $1${lock ? ' FOR UPDATE' : ''}`, [userId, EMAIL_CHANGE_COOLDOWN_MS]);
    return rows[0] ?? null;
  }

  async function emailAvailable(tx, userId, email) {
    const { rowCount } = await tx.query('SELECT 1 FROM users WHERE id <> $1 AND lower(btrim(email)) = $2 LIMIT 1',
      [userId, email]);
    return rowCount === 0;
  }

  function checkResendLimit(row) {
    if (row.delivery_count >= EMAIL_CHANGE_LIMIT) throw failure('EMAIL_CHANGE_RESEND_LIMIT');
    if (row.retry_ms > 0) {
      throw Object.assign(failure('EMAIL_CHANGE_RESEND_COOLDOWN'), { retryAfterMs: row.retry_ms });
    }
  }

  async function saveChallenge(tx, { userId, sessionHash, oldEmail, newEmail, requestId, tokenHash, delivery, count }) {
    requireRowCount(await tx.query(`INSERT INTO auth_email_changes
      (user_id, session_key_hash, old_email, new_email, request_id, token_hash, expires_at, state,
        attempt_count, delivery_count, last_delivery_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', 0, $8, statement_timestamp())
      ON CONFLICT (user_id) DO UPDATE SET session_key_hash = EXCLUDED.session_key_hash, old_email = EXCLUDED.old_email,
        new_email = EXCLUDED.new_email, request_id = EXCLUDED.request_id, token_hash = EXCLUDED.token_hash,
        expires_at = EXCLUDED.expires_at, state = 'PENDING', attempt_count = 0, delivery_count = EXCLUDED.delivery_count,
        last_delivery_at = EXCLUDED.last_delivery_at, confirmed_at = NULL, old_notice_attempts = 0,
        old_notice_sent_at = NULL, created_at = statement_timestamp(), updated_at = statement_timestamp()`,
    [userId, sessionHash, oldEmail, newEmail, requestId, tokenHash, delivery.expiresAt, count]), 1);
    await enqueue(tx, delivery);
    return { ok: true, pending: true, request_id: requestId, expires_at: new Date(delivery.expiresAt).toISOString() };
  }

  async function startEmailChange(tx, { actor, oldEmail, newEmail, requestId, tokenHash, delivery }) {
    const { userId, sessionHash } = actor;
    if (!delivery) throw failure('EMAIL_CHANGE_DELIVERY_UNAVAILABLE');
    await lockActor(tx, actor);
    const current = await tx.query('SELECT email FROM users WHERE id = $1', [userId]);
    // An account without an email (provider sign-in) adds its first one: no email on both sides is the same state.
    if (normalizeEmail(current.rows[0].email) !== normalizeEmail(oldEmail)) throw failure('EMAIL_CHANGE_STALE');
    if (oldEmail === newEmail) throw failure('EMAIL_CHANGE_SAME_EMAIL');
    if (!await emailAvailable(tx, userId, newEmail)) throw failure('EMAIL_CHANGE_CONFLICT');
    const prior = await readPendingChange(tx.query, userId, true);
    const activePrior = prior?.state === 'PENDING' && !prior.expired;
    if (activePrior) checkResendLimit(prior);
    checkDelivery(delivery, { kind: 'email_change_confirmation', userId, subjectRef: requestId, email: newEmail });
    await cancelPendingChange(tx, userId);
    const result = await saveChallenge(tx, { userId, sessionHash, oldEmail, newEmail, requestId, tokenHash, delivery,
      count: activePrior ? prior.delivery_count + 1 : 1 });
    const method = await permitSensitive(tx, actor);
    if (!oldEmail && !['oauth:google', 'oauth:x'].includes(method)) throw failure('EMAIL_CHANGE_PROVIDER_REAUTH_REQUIRED');
    return result;
  }

  async function openChallenge(tx, userId, prior, invalidCode) {
    const row = await readPendingChange(tx.query, userId, true);
    if (row?.state !== 'PENDING' || !row.session_key_hash) throw failure(invalidCode);
    if (row.request_id !== prior?.request_id || row.new_email !== prior.new_email || row.old_email !== prior.old_email) {
      throw failure('IDENTITY_ACCOUNT_RESTART');
    }
    await requireSession(tx, { userId, sessionHash: row.session_key_hash }).catch(error => {
      if (error.code === 'SESSION_INVALID') throw failure(invalidCode);
      throw error;
    });
    return row;
  }

  // Saved rejections are values so the transaction commits their counters or terminal state.
  async function rejectChallenge(tx, userId, row, code, state, attempts = row.attempt_count) {
    const tokenHash = state === 'EXPIRED' ? sha256Bytes(randomBytes(32)) : row.token_hash;
    requireRowCount(await tx.query(`UPDATE auth_email_changes SET state = $2, attempt_count = $3,
      token_hash = $4, updated_at = statement_timestamp() WHERE user_id = $1`,
    [userId, state, attempts, tokenHash]), 1);
    if (state !== 'PENDING') {
      await cancelDeliveries(tx, { userId, kind: 'email_change_confirmation', subjectRef: row.request_id });
    }
    return { code, evidence: { requestId: row.request_id, tokenHash, attempts, state } };
  }

  async function resendEmailChange(tx, { actor, prior, requestId, tokenHash, delivery }) {
    const { userId } = actor;
    if (!delivery) throw failure('EMAIL_CHANGE_DELIVERY_UNAVAILABLE');
    await lockActor(tx, actor);
    const row = await openChallenge(tx, userId, prior, 'EMAIL_CHANGE_NOT_PENDING');
    if (row.expired) return rejectChallenge(tx, userId, row, 'EMAIL_CHANGE_EXPIRED', 'EXPIRED');
    checkResendLimit(row);
    checkDelivery(delivery, { kind: 'email_change_confirmation', userId, subjectRef: requestId, email: row.new_email });
    await cancelPendingChange(tx, userId);
    return saveChallenge(tx, { userId, sessionHash: row.session_key_hash, oldEmail: row.old_email, newEmail: row.new_email,
      requestId, tokenHash, delivery, count: row.delivery_count + 1 });
  }

  async function confirmEmailChange(tx, { actor, prior, tokenHash, oldEmailNotice, password = null }) {
    const { userId } = actor;
    if (!prior?.new_email) throw failure('EMAIL_CHANGE_INVALID');
    await lockEmail(tx, prior.new_email);
    await lockActor(tx, actor, true);
    const row = await openChallenge(tx, userId, prior, 'EMAIL_CHANGE_INVALID');
    if (row.expired) return rejectChallenge(tx, userId, row, 'EMAIL_CHANGE_EXPIRED', 'EXPIRED');
    if (!sameHash(row.token_hash, tokenHash)) {
      const attempts = row.attempt_count + 1;
      const locked = attempts >= EMAIL_CHANGE_LIMIT;
      return rejectChallenge(tx, userId, row, locked ? 'EMAIL_CHANGE_LOCKED' : 'EMAIL_CHANGE_INVALID',
        locked ? 'FAILED' : 'PENDING', attempts);
    }
    const current = await tx.query('SELECT email FROM users WHERE id = $1', [userId]);
    if (normalizeEmail(current.rows[0].email) !== normalizeEmail(row.old_email)) throw failure('EMAIL_CHANGE_STALE');
    if (!await emailAvailable(tx, userId, row.new_email)) {
      return rejectChallenge(tx, userId, row, 'EMAIL_CHANGE_CONFLICT', 'CONFLICT');
    }
    // An account that signs in with a provider has no password: its email comes with one, or it could not sign in with it.
    const { rows: [{ has_password: hasPassword }] } = await tx.query(
      'SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id = $1', [userId]);
    if (!hasPassword && !password) throw failure('EMAIL_CHANGE_PASSWORD_REQUIRED');

    requireRowCount(await tx.query(`UPDATE auth_email_changes SET state = 'CONFIRMED',
      confirmed_at = statement_timestamp(), updated_at = statement_timestamp() WHERE user_id = $1`, [userId]), 1);
    await cancelDeliveries(tx, { userId, kind: 'email_change_confirmation', subjectRef: row.request_id });
    if (row.old_email) {
      checkDelivery(oldEmailNotice, { kind: 'email_changed_notice', userId, subjectRef: row.request_id, email: row.old_email });
      await enqueue(tx, oldEmailNotice);
    }
    await bump(tx, userId);
    requireRowCount(await tx.query('UPDATE users SET email = $2, updated_at = statement_timestamp() WHERE id = $1',
      [userId, row.new_email]), 1);
    await writeVerification(tx, userId, row.new_email);
    if (!hasPassword) await writePassword(tx, userId, password);
    await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind IN ('password_reset', 'email_verification')", [userId]);
    await revokeAllForUser(tx, userId, 'email_change');
    return { ok: true, email: row.new_email, sessions_revoked: true, old_email_notified: false,
      evidence: { requestId: row.request_id, tokenHash } };
  }

  return { emailChangeCandidate: (query, userId) => readPendingChange(query, userId),
    startEmailChange, resendEmailChange, confirmEmailChange };
}

module.exports = { checkDelivery, createEmailChange, expirePendingChange };
