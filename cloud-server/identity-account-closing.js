'use strict';

// The end of an account and the copy its owner takes away: export and deletion, each with a recent permit, inside the
// caller's transaction.

const { normalizeEmail, sha256String } = require('./auth-helpers');
const { failure } = require('./identity-command');
const { accountExport } = require('./account-projection');
const { addNotice, revokeCapabilities } = require('./identity-account-writes');
const { expirePendingChange } = require('./identity-email-change');
const { permitSensitive } = require('./identity-proofs');
const { UNIQUE_EMAIL } = require('./identity-sql');
const { requireRowCount } = require('./identity-transaction');

function createAccountClosing({ cancelDeliveries, lockActor }) {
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

  return { exportAccount, deleteAccount };
}

module.exports = { createAccountClosing };
