'use strict';

const { randomBytes, timingSafeEqual } = require('node:crypto');
const { normalizeEmail, sha256Bytes, sha256String } = require('./auth-helpers');
const { pgJson } = require('./identity-input');
const { requireRowCount } = require('./identity-transaction');
const { failure } = require('./identity-command');
const { accountExport } = require('./account-projection');

const LIVE_USER = `u.provisional_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`;
const CURRENT_EMAIL = 'lower(btrim(u.email)) = $2';
const UNIQUE_EMAIL = `NOT EXISTS (SELECT 1 FROM users other
  WHERE other.id <> u.id AND lower(btrim(other.email)) = lower(btrim(u.email)))`;
// The classid/objid pair is the bigint key held by single-cloud-guard.js.
const EPOCH_MATCH = `NOT pg_is_in_recovery() AND EXISTS (
  SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
  WHERE a.application_name = $1 AND l.locktype = 'advisory'
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid = (x'42475343'::bigint)::oid AND l.objid = (x'4c4f5544'::bigint)::oid
    AND l.objsubid = 1 AND l.mode = 'ExclusiveLock' AND l.granted)`;

async function requireOAuthEpoch(query, epoch) {
  if (typeof epoch !== 'string' || !/^[0-9a-f]{32}$/.test(epoch) || epoch.length !== 32) {
    throw failure('OAUTH_EPOCH_INVALID');
  }
  try {
    await query('SELECT pg_stat_clear_snapshot()');
    const { rows } = await query(`SELECT ${EPOCH_MATCH} AS valid`, [`beatgaler-single-cloud-guard:${epoch}`]);
    if (rows.length === 1 && rows[0].valid === true) return;
  } catch {
    throw failure('OAUTH_EPOCH_UNAVAILABLE');
  }
  throw failure('OAUTH_EPOCH_INVALID');
}

function validSnapshot(snapshot) {
  return typeof snapshot === 'string' && snapshot.length <= 8192 &&
    /^[0-9]+:[0-9]+:(?:[0-9]+(?:,[0-9]+)*)?$/.test(snapshot) && !snapshot.endsWith('\n');
}

// Pass an autocommit query. Both facts are read in the same statement, before allocating state.
async function oauthSnapshot(query, epoch) {
  try {
    if (typeof epoch !== 'string' || epoch.length !== 32 || !/^[0-9a-f]+$/.test(epoch)) {
      throw failure('OAUTH_EPOCH_INVALID');
    }
    const { rows } = await query(`SELECT pg_current_snapshot()::text AS snapshot WHERE ${EPOCH_MATCH}`,
      [`beatgaler-single-cloud-guard:${epoch}`]);
    if (rows.length === 1 && validSnapshot(rows[0].snapshot)) return rows[0].snapshot;
  } catch {
    throw failure('OAUTH_SNAPSHOT_UNAVAILABLE');
  }
  throw failure('OAUTH_SNAPSHOT_UNAVAILABLE');
}

async function loginCandidate(query, email) {
  const { rows } = await query(`SELECT u.id AS "userId", u.auth_generation::text AS generation,
      u.password_hash AS hash, u.password_salt AS salt, u.password_hash_algorithm AS algorithm,
      m.id AS factor_id, m.secret_ciphertext, m.secret_nonce, m.secret_key_version
    FROM users u LEFT JOIN mfa_factors m ON m.user_id = u.id AND m.enabled
    WHERE lower(btrim(u.email)) = $1 AND ${LIVE_USER} AND ${UNIQUE_EMAIL} AND u.password_hash IS NOT NULL`,
  [normalizeEmail(email)]);
  return rows.length === 1 ? rows[0] : null;
}

async function lockUser(tx, userId, changingEmail = false) {
  return (await tx.query(`SELECT id FROM users WHERE id = $1 FOR ${changingEmail ? 'UPDATE' : 'NO KEY UPDATE'}`,
    [userId])).rowCount === 1;
}

// The caller holds U. A separate READ COMMITTED statement checks both facts after any lock wait.
async function requireProof(tx, { kind, userId, generation, snapshot }) {
  if (!['password', 'provider'].includes(kind) || typeof generation !== 'string' ||
      !/^[1-9][0-9]*$/.test(generation) || (snapshot !== undefined && !validSnapshot(snapshot))) {
    throw failure('IDENTITY_PROOF_INVALID');
  }
  const { rowCount } = await tx.query(`SELECT 1 FROM users u WHERE u.id = $1 AND ${LIVE_USER}
    AND u.auth_generation::text = $2
    AND ($3::text IS NULL OR u.auth_bump_xid IS NULL OR pg_visible_in_snapshot(u.auth_bump_xid, $3::pg_snapshot))`,
  [userId, generation, snapshot ?? null]);
  if (rowCount !== 1) throw failure('IDENTITY_PROOF_INVALID');
}

function requirePublicOAuthProof(tx, proof, snapshot) {
  if (proof.kind !== 'provider' || !validSnapshot(snapshot)) throw failure('IDENTITY_PROOF_INVALID');
  return requireProof(tx, { ...proof, snapshot });
}

async function requireSession(tx, { userId, sessionHash }) {
  const { rows } = await tx.query(`SELECT s.session_key_hash, s.expires_at, s.installation_id
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = $1 AND s.session_key_hash = $2 AND s.expires_at > statement_timestamp() AND ${LIVE_USER}`,
  [userId, sessionHash]);
  if (rows.length !== 1) throw failure('SESSION_INVALID');
  return rows[0];
}

async function permitSensitive(tx, { userId, sessionHash, permitHash }) {
  const result = await tx.query(`DELETE FROM account_tokens
    WHERE user_id = $1 AND session_key_hash = $2 AND token_hash = $3 AND kind = 'reauth'
      AND consumed_at IS NULL AND expires_at > statement_timestamp() RETURNING method`,
  [userId, sessionHash, permitHash]);
  if (result.rowCount !== 1) throw failure('REAUTH_REQUIRED');
  return result.rows[0].method;
}

async function spendRecoveryCode(tx, userId, recoveryHash) {
  const { rowCount } = await tx.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1 AND code_hash = $2',
    [userId, recoveryHash]);
  if (rowCount !== 1) throw failure('IDENTITY_PROOF_INVALID');
}

function revokeCapabilities(tx, userId, sessionHash, reason) {
  return tx.query(`UPDATE direct_capabilities
    SET status = 'REVOKED', revoked_at = statement_timestamp(), revoke_reason = $3
    WHERE user_id = $1 AND ($2::text IS NULL OR auth_session_hash = $2) AND status IN ('ACTIVE', 'AUTHORIZED')`,
  [userId, sessionHash, reason]);
}

async function writePassword(tx, userId, { hash, salt, algorithm }) {
  requireRowCount(await tx.query(`UPDATE users SET password_hash = $2, password_salt = $3,
    password_hash_algorithm = $4, updated_at = statement_timestamp() WHERE id = $1`, [userId, hash, salt, algorithm]), 1);
}

async function writeVerification(tx, userId, email) {
  requireRowCount(await tx.query(`INSERT INTO user_email_verifications (user_id, email_hash, verified_at)
    VALUES ($1, $2, statement_timestamp()) ON CONFLICT (user_id) DO UPDATE SET email_hash = EXCLUDED.email_hash,
      verified_at = CASE WHEN user_email_verifications.email_hash = EXCLUDED.email_hash
        THEN LEAST(user_email_verifications.verified_at, EXCLUDED.verified_at) ELSE EXCLUDED.verified_at END`,
  [userId, sha256String(email)]), 1);
}

async function addNotice(tx, { id, userId, type, details = {} }) {
  requireRowCount(await tx.query(`INSERT INTO account_notices (id, user_id, type, details, created_at)
    VALUES ($1, $2, $3, $4::jsonb, statement_timestamp())`,
  [id, userId, type, JSON.stringify(pgJson(details, { max: 1024, field: 'notice.details' }))]), 1);
  await tx.query(`DELETE FROM account_notices WHERE user_id = $1 AND id IN (
    SELECT id FROM account_notices WHERE user_id = $1 ORDER BY created_at DESC, id DESC OFFSET 100)`, [userId]);
}

// A read: S without locking U, so it never competes with the FOR SHARE admissions of §8.
async function listNotices(tx, actor) {
  await requireSession(tx, actor);
  const { rows } = await tx.query(`SELECT id, type, details, created_at FROM account_notices WHERE user_id = $1
    ORDER BY created_at DESC, id DESC LIMIT 50`, [actor.userId]);
  return rows.map(row => ({ ...row, created_at: new Date(row.created_at).toISOString() }));
}

const EMAIL_CHANGE_LIMIT = 5;
const EMAIL_CHANGE_COOLDOWN_MS = 60_000;
const NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_CODE_SCOPE = 'password-reset-code-failures';
const TOKEN_KINDS = new Set(['password_reset', 'email_verification']);

function checkTokenKind(kind) {
  if (!TOKEN_KINDS.has(kind)) throw failure('IDENTITY_INPUT_INVALID');
}

async function emailCandidate(query, email) {
  const normalized = normalizeEmail(email);
  const { rows } = await query(`SELECT u.id AS "userId", lower(btrim(u.email)) AS email FROM users u
    WHERE lower(btrim(u.email)) = $1 AND ${LIVE_USER} AND ${UNIQUE_EMAIL}`, [normalized]);
  return rows.length === 1 ? rows[0] : null;
}

async function tokenCandidate(query, kind, tokenHash) {
  checkTokenKind(kind);
  const { rows } = await query(`SELECT u.id AS "userId", lower(btrim(u.email)) AS email
    FROM account_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.kind = $1 AND t.token_hash = $2 AND t.expires_at > statement_timestamp()
      AND u.email IS NOT NULL AND ${LIVE_USER} AND ${UNIQUE_EMAIL}`, [kind, tokenHash]);
  return rows[0] ?? null;
}

// E2: a reset code is short, so it is looked up by the account's email and compared there (never globally by hash).
async function resetCandidate(query, email) {
  const { rows } = await query(`SELECT u.id AS "userId", lower(btrim(u.email)) AS email, t.token_hash AS "tokenHash"
    FROM users u JOIN account_tokens t ON t.user_id = u.id AND t.kind = 'password_reset'
      AND t.expires_at > statement_timestamp()
    WHERE lower(btrim(u.email)) = $1 AND ${LIVE_USER} AND ${UNIQUE_EMAIL}
    ORDER BY t.issued_at DESC, t.token_hash LIMIT 1`, [normalizeEmail(email)]);
  return rows[0] ?? null;
}

async function requireCurrentEmail(tx, userId, email) {
  const { rows } = await tx.query(`SELECT u.password_hash IS NOT NULL AS has_password, v.email_hash
    FROM users u LEFT JOIN user_email_verifications v ON v.user_id = u.id
    WHERE u.id = $1 AND ${CURRENT_EMAIL} AND ${LIVE_USER} AND ${UNIQUE_EMAIL}`, [userId, email]);
  return rows[0] ?? null;
}

function sameHash(a, b) {
  if (typeof b !== 'string' || b.length !== 64 || !/^[0-9a-f]+$/.test(b)) return false;
  const expected = Buffer.from(a, 'hex');
  return expected.length === 32 && timingSafeEqual(expected, Buffer.from(b, 'hex'));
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

  async function expirePendingChange(tx, userId, sessionHash = null) {
    const { rows } = await tx.query(`UPDATE auth_email_changes SET state = 'EXPIRED', token_hash = $3,
      updated_at = statement_timestamp() WHERE user_id = $1 AND state = 'PENDING'
      AND ($2::text IS NULL OR session_key_hash = $2) RETURNING request_id`,
    [userId, sessionHash, sha256Bytes(randomBytes(32))]);
    return rows;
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

  async function readPendingChange(query, userId, lock = false) {
    const { rows } = await query(`SELECT request_id, old_email, new_email, token_hash, state, session_key_hash,
      attempt_count, delivery_count, expires_at, expires_at <= statement_timestamp() AS expired,
      GREATEST(0, CEIL(EXTRACT(EPOCH FROM (last_delivery_at - statement_timestamp())) * 1000 + $2))::int AS retry_ms
      FROM auth_email_changes WHERE user_id = $1${lock ? ' FOR UPDATE' : ''}`, [userId, EMAIL_CHANGE_COOLDOWN_MS]);
    return rows[0] ?? null;
  }

  function checkDelivery(delivery, { kind, userId, subjectRef, email }) {
    if (delivery?.kind !== kind || delivery.userId !== userId || delivery.subjectRef !== subjectRef ||
        delivery.destinationHash !== sha256String(email) || delivery.signupId !== null) {
      throw failure('IDENTITY_DELIVERY_MISMATCH');
    }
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

  async function permitProviderLink(tx, actor, epoch) {
    const { userId } = actor;
    await lockActor(tx, actor);
    await requireOAuthEpoch(tx.query, epoch);
    const { rows } = await tx.query('SELECT auth_generation::text AS generation FROM users WHERE id = $1', [userId]);
    await permitSensitive(tx, actor);
    return { userId, sessionHash: actor.sessionHash, generation: rows[0].generation };
  }

  async function exportAccount(tx, { actor, receiptId }) {
    const { userId } = actor;
    await lockActor(tx, actor);
    const { rows: [user] } = await tx.query(`SELECT u.username, u.email, u.created_at,
      statement_timestamp() AS exported_at, v.email_hash, ${UNIQUE_EMAIL} AS unique_email,
      EXISTS (SELECT 1 FROM mfa_factors m WHERE m.user_id = u.id AND m.enabled) AS mfa_enabled
      FROM users u LEFT JOIN user_email_verifications v ON v.user_id = u.id WHERE u.id = $1`, [userId]);
    // Only the public profile leaves the database; `accountExport` holds the list of what the user receives.
    const { rows: identities } = await tx.query(`SELECT provider, profile->>'username' AS username,
      profile->>'name' AS name, profile->>'email' AS email
      FROM provider_identities WHERE user_id = $1 ORDER BY provider`, [userId]);
    await permitSensitive(tx, actor);
    await addNotice(tx, { id: receiptId, userId, type: 'account_exported', details: { receipt_id: receiptId } });
    return accountExport({
      user: { username: user.username, email: user.email, createdAt: user.created_at, mfaEnabled: user.mfa_enabled,
        providers: Object.fromEntries(identities.map(({ provider, ...profile }) => [provider, profile])) },
      status: { email_verified: Boolean(user.email && user.unique_email &&
        user.email_hash === sha256String(normalizeEmail(user.email))) },
      receiptId, exportedAt: user.exported_at,
    });
  }

  async function deleteAccount(tx, { actor, receiptId, retentionDays }) {
    const { userId } = actor;
    await lockActor(tx, actor);
    await tx.query(`SELECT installation_id FROM account_installations WHERE user_id = $1
      ORDER BY installation_id FOR NO KEY UPDATE`, [userId]);
    const { rows: signups } = await tx.query(`SELECT id FROM pending_signups WHERE activated_user_id = $1
      ORDER BY id FOR UPDATE`, [userId]);
    await tx.query('DELETE FROM account_installations WHERE user_id = $1', [userId]);
    for (const { id } of signups) {
      requireRowCount(await tx.query(`UPDATE pending_signups SET status = CASE WHEN status = 'ACTIVE' THEN status ELSE 'CANCELLED' END,
        password_hash = NULL, password_salt = NULL, link_token_hash = NULL, manual_code_hash = NULL,
        continuation_hash = NULL, challenge_expires_at = NULL, activation_id = NULL, activation_until = NULL,
        updated_at = statement_timestamp() WHERE id = $1 AND activated_user_id = $2`, [id, userId]), 1);
    }
    await expirePendingChange(tx, userId);
    await cancelDeliveries(tx, { userId });
    for (const { id: signupId } of signups) await cancelDeliveries(tx, { signupId });
    const method = await permitSensitive(tx, actor);
    const days = ['oauth:google', 'oauth:x'].includes(method) ? 0 : retentionDays;
    if (!Number.isInteger(days) || days < 0) throw failure('ACCOUNT_RETENTION_POLICY_REQUIRED');
    for (const table of ['auth_sessions', 'provider_identities', 'mfa_factors', 'mfa_recovery_codes',
      'account_tokens', 'account_notices', 'user_email_verifications']) {
      await tx.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    }
    requireRowCount(await tx.query(`UPDATE users SET password_hash = NULL, password_salt = NULL,
      password_hash_algorithm = NULL, updated_at = statement_timestamp() WHERE id = $1`, [userId]), 1);
    const { rows: [{ deleted_at: deletedAt }] } = requireRowCount(await tx.query(`INSERT INTO account_tombstones
      (user_id, receipt_id, source, deleted_at) VALUES ($1, $2, 'ACCOUNT_DELETE', statement_timestamp()) RETURNING deleted_at`,
    [userId, receiptId]), 1);
    await revokeCapabilities(tx, userId, null, 'account_delete');
    // Links, profile, friendships and shared editing end here, and a paid subscription is queued for cancellation (0117).
    await tx.query('SELECT account_close($1)', [userId]);
    return { ok: true, deleted: true, receipt: { id: receiptId, deleted_at: new Date(deletedAt).toISOString(),
      purge_at: new Date(new Date(deletedAt).getTime() + days * 86_400_000).toISOString(),
      retention_days: days, provider_cleanup: 'local_credentials_removed' } };
  }

  return { prepareMail, bump, endSession, changePassword, requestToken, rejectResetCode, resetPassword, verifyEmail,
    emailChangeCandidate: (query, userId) => readPendingChange(query, userId),
    startEmailChange, resendEmailChange, confirmEmailChange,
    permitProviderLink, exportAccount, deleteAccount };
}

module.exports = { createIdentityAccountAuth, loginCandidate, emailCandidate, tokenCandidate, resetCandidate, sameHash, lockUser, requireProof, requireSession,
  permitSensitive, spendRecoveryCode, requireOAuthEpoch, oauthSnapshot, requirePublicOAuthProof, addNotice, listNotices };
