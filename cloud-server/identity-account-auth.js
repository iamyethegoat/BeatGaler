'use strict';

// Commands on the credentials of an account: password, reset code, email verification, and the steps every sensitive
// command shares (new generation, end of a session). The email change and the closing of the account have their own files.

const { sha256String } = require('./auth-helpers');
const { failure } = require('./identity-command');
const { checkTokenKind } = require('./identity-account-reads');
const { addNotice, revokeCapabilities, writePassword, writeVerification } = require('./identity-account-writes');
const { createAccountClosing } = require('./identity-account-closing');
const { checkDelivery, createEmailChange, expirePendingChange } = require('./identity-email-change');
const { lockUser, permitSensitive, requireOAuthEpoch, requireProof, requireSession } = require('./identity-proofs');
const { LIVE_USER, UNIQUE_EMAIL } = require('./identity-sql');
const { requireRowCount } = require('./identity-transaction');

const CURRENT_EMAIL = 'lower(btrim(u.email)) = $2';
const NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_CODE_SCOPE = 'password-reset-code-failures';

async function requireCurrentEmail(tx, userId, email) {
  const { rows } = await tx.query(`SELECT u.password_hash IS NOT NULL AS has_password, v.email_hash
    FROM users u LEFT JOIN user_email_verifications v ON v.user_id = u.id
    WHERE u.id = $1 AND ${CURRENT_EMAIL} AND ${LIVE_USER} AND ${UNIQUE_EMAIL}`, [userId, email]);
  return rows[0] ?? null;
}

// Commands run inside the caller's single READ COMMITTED transaction. The caller owns
// retries, command sealing, COMMIT witnesses and post-commit delivery of HTTP results.
function createIdentityAccountAuth({ prepareDelivery, enqueue, cancelDeliveries, lockEmail }) {
  function prepareMail({ kind, userId, subjectRef, email, token, expiresAt, now = Date.now() }) {
    const isNotice = kind === 'email_changed_notice';
    if (isNotice) expiresAt = new Date(now + NOTICE_TTL_MS);
    return prepareDelivery({
      kind, userId, subjectRef, destinationHash: sha256String(email), expiresAt,
      // identity-account-delivery.js reads secret.email (and secret.token) when claiming.
      secretPayload: isNotice ? { email } : { email, token },
    });
  }

  async function cancelPendingChange(tx, userId, sessionHash) {
    const rows = await expirePendingChange(tx, userId, sessionHash);
    for (const { request_id: subjectRef } of rows) {
      await cancelDeliveries(tx, { userId, kind: 'email_change_confirmation', subjectRef });
    }
  }

  // U is already locked. At most one bump per command, including any retry.
  async function bump(tx, userId, consumeProof) {
    await cancelPendingChange(tx, userId);
    if (consumeProof) await consumeProof();
    await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'reauth'", [userId]);
    const { rows } = requireRowCount(await tx.query(`UPDATE users SET auth_generation = auth_generation + 1,
      auth_bump_xid = pg_current_xact_id() WHERE id = $1 RETURNING auth_generation::text AS generation`, [userId]), 1);
    return rows[0].generation;
  }

  // U (and any installation needed by the caller) is already locked. Rotation keeps metadata and expiry and records last_seen_at (§2.1).
  async function endSession(tx, { userId, sessionHash, replacementHash = null, reason }) {
    await cancelPendingChange(tx, userId, sessionHash);
    await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'reauth' AND session_key_hash = $2",
      [userId, sessionHash]);
    const sql = replacementHash === null
      ? 'DELETE FROM auth_sessions WHERE user_id = $1 AND session_key_hash = $2 RETURNING installation_id'
      : `UPDATE auth_sessions SET session_key_hash = $3, last_seen_at = statement_timestamp()
          WHERE user_id = $1 AND session_key_hash = $2
          AND expires_at > statement_timestamp() RETURNING installation_id, expires_at`;
    const result = await tx.query(sql, replacementHash === null ? [userId, sessionHash] : [userId, sessionHash, replacementHash]);
    if (replacementHash !== null && result.rowCount !== 1) throw failure('SESSION_INVALID');
    await revokeCapabilities(tx, userId, sessionHash, reason);
    return result.rows[0] ?? null;
  }

  async function revokeAllForUser(tx, userId, reason) {
    await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'reauth'", [userId]);
    await tx.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
    await revokeCapabilities(tx, userId, null, reason);
  }

  async function lockActor(tx, actor, changingEmail = false) {
    if (!await lockUser(tx, actor.userId, changingEmail)) throw failure('SESSION_INVALID');
    return requireSession(tx, actor);
  }

  async function changePassword(tx, { actor, proof, email, password, replacementHash, noticeId }) {
    const { userId } = actor;
    if (typeof replacementHash !== 'string' || replacementHash.length !== 64 ||
        !/^[0-9a-f]+$/.test(replacementHash) || replacementHash === actor.sessionHash) {
      throw failure('IDENTITY_INPUT_INVALID');
    }
    await lockActor(tx, actor);
    const current = await requireCurrentEmail(tx, userId, email);
    if (!current || current.email_hash !== sha256String(email)) throw failure('EMAIL_VERIFICATION_REQUIRED');
    if (current.has_password) {
      if (proof?.userId !== userId || proof.kind !== 'password') throw failure('IDENTITY_PROOF_INVALID');
      await requireProof(tx, proof);
    }
    await bump(tx, userId, current.has_password ? undefined : () => permitSensitive(tx, actor));
    await writePassword(tx, userId, password);
    const session = await endSession(tx, { ...actor, replacementHash, reason: 'password_change' });
    await addNotice(tx, { id: noticeId, userId, type: 'password_changed' });
    return { sessionHash: replacementHash, expiresAt: session.expires_at };
  }

  async function requestToken(tx, { actor, userId, email, kind, tokenHash, delivery, noticeId }) {
    checkTokenKind(kind);
    if (actor && (actor.userId !== userId || kind !== 'email_verification')) throw failure('SESSION_INVALID');
    if (!delivery) return null;
    if (!await lockUser(tx, userId)) return null;
    if (actor) await requireSession(tx, actor);
    const current = await requireCurrentEmail(tx, userId, email);
    if (!current) return null;
    checkDelivery(delivery, { kind, userId, email, subjectRef: tokenHash });
    await enqueue(tx, delivery);
    // E2: one live reset code per account; a new request invalidates the previous one.
    if (kind === 'password_reset') {
      await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'password_reset'", [userId]);
    }
    requireRowCount(await tx.query(`INSERT INTO account_tokens (token_hash, user_id, kind, issued_at, expires_at)
      VALUES ($1, $2, $3, statement_timestamp(), $4)`, [tokenHash, userId, kind, delivery.expiresAt]), 1);
    await addNotice(tx, { id: noticeId, userId, type: `${kind}_requested`, details: { delivery_configured: true } });
    return { tokenHash };
  }

  async function requireTokenOwner(tx, userId, email) {
    if (!await lockUser(tx, userId) || !await requireCurrentEmail(tx, userId, email)) {
      throw failure('ACCOUNT_TOKEN_INVALID');
    }
  }

  async function consumeToken(tx, { userId, kind, tokenHash }) {
    const result = await tx.query(`DELETE FROM account_tokens
      WHERE user_id = $1 AND kind = $2 AND token_hash = $3 AND expires_at > statement_timestamp()`,
    [userId, kind, tokenHash]);
    if (result.rowCount !== 1) throw failure('ACCOUNT_TOKEN_INVALID');
  }

  // E2: a wrong reset code counts against that code (durable bucket on the PostgreSQL clock); at `limit` failures the
  // code is deleted and a new one must be requested. A saved rejection: the caller commits it and then throws.
  async function rejectResetCode(tx, { userId, tokenHash, limit, windowMs }) {
    if (!await lockUser(tx, userId)) return { code: 'ACCOUNT_TOKEN_INVALID' };
    const live = await tx.query(`SELECT 1 FROM account_tokens WHERE user_id = $1 AND kind = 'password_reset'
      AND token_hash = $2 AND expires_at > statement_timestamp() FOR UPDATE`, [userId, tokenHash]);
    if (live.rowCount !== 1) return { code: 'ACCOUNT_TOKEN_INVALID' };
    const window = "interval '1 millisecond' * $3";
    const { rows: [{ failures }] } = await tx.query(`INSERT INTO auth_rate_limit_buckets AS b (scope, key_hash,
        window_started_at, request_count, expires_at, updated_at)
      VALUES ($1, $2, clock_timestamp(), 1, clock_timestamp() + ${window}, clock_timestamp())
      ON CONFLICT (scope, key_hash) DO UPDATE SET request_count = b.request_count + 1, updated_at = clock_timestamp()
      RETURNING request_count AS failures`, [RESET_CODE_SCOPE, tokenHash, windowMs]);
    if (Number(failures) >= limit) {
      await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'password_reset' AND token_hash = $2",
        [userId, tokenHash]);
    }
    return { code: 'ACCOUNT_TOKEN_INVALID' };
  }

  async function resetPassword(tx, { userId, email, tokenHash, password, noticeId }) {
    await requireTokenOwner(tx, userId, email);
    await bump(tx, userId, () => consumeToken(tx, { userId, tokenHash, kind: 'password_reset' }));
    await writePassword(tx, userId, password);
    await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'password_reset'", [userId]);
    await revokeAllForUser(tx, userId, 'password_reset');
    await addNotice(tx, { id: noticeId, userId, type: 'password_reset_completed' });
    return { hash: password.hash, salt: password.salt };
  }

  async function verifyEmail(tx, { userId, email, tokenHash, noticeId }) {
    await requireTokenOwner(tx, userId, email);
    await consumeToken(tx, { userId, tokenHash, kind: 'email_verification' });
    await writeVerification(tx, userId, email);
    await addNotice(tx, { id: noticeId, userId, type: 'email_verified' });
  }

  async function permitProviderLink(tx, actor, epoch) {
    const { userId } = actor;
    await lockActor(tx, actor);
    await requireOAuthEpoch(tx.query, epoch);
    const { rows } = await tx.query('SELECT auth_generation::text AS generation FROM users WHERE id = $1', [userId]);
    await permitSensitive(tx, actor);
    return { userId, sessionHash: actor.sessionHash, generation: rows[0].generation };
  }

  return { prepareMail, bump, endSession, changePassword, requestToken, rejectResetCode, resetPassword, verifyEmail,
    permitProviderLink,
    ...createEmailChange({ enqueue, cancelDeliveries, lockEmail,
      shared: { bump, cancelPendingChange, lockActor, revokeAllForUser } }),
    ...createAccountClosing({ cancelDeliveries, lockActor }) };
}

module.exports = { createIdentityAccountAuth };
