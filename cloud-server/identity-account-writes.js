'use strict';

// Single writes that several account commands share. The caller already locked the user in its own transaction.

const { sha256String } = require('./auth-helpers');
const { pgJson } = require('./identity-input');
const { requireRowCount } = require('./identity-transaction');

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

module.exports = { addNotice, revokeCapabilities, writePassword, writeVerification };
