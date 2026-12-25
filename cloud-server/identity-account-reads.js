'use strict';

// Reads of an account before any command. They find a candidate; they never authorize anything.

const { normalizeEmail } = require('./auth-helpers');
const { failure } = require('./identity-command');
const { LIVE_USER, UNIQUE_EMAIL } = require('./identity-sql');

async function loginCandidate(query, email) {
  const { rows } = await query(`SELECT u.id AS "userId", u.auth_generation::text AS generation,
      u.password_hash AS hash, u.password_salt AS salt, u.password_hash_algorithm AS algorithm,
      m.id AS factor_id, m.secret_ciphertext, m.secret_nonce, m.secret_key_version
    FROM users u LEFT JOIN mfa_factors m ON m.user_id = u.id AND m.enabled
    WHERE lower(btrim(u.email)) = $1 AND ${LIVE_USER} AND ${UNIQUE_EMAIL} AND u.password_hash IS NOT NULL`,
  [normalizeEmail(email)]);
  return rows.length === 1 ? rows[0] : null;
}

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

module.exports = { checkTokenKind, emailCandidate, loginCandidate, resetCandidate, tokenCandidate };
