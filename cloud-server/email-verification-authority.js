'use strict';

const { normalizeEmail } = require('./auth-helpers');
const crypto = require('node:crypto');

function emailHash(value) {
  return crypto.createHash('sha256').update(normalizeEmail(value)).digest('hex');
}

function coded(code) {
  return Object.assign(new Error(code), { code });
}

async function statusForUser(pool, userId) {
  if (!pool?.query) throw coded('EMAIL_VERIFICATION_POSTGRES_REQUIRED');
  const id = String(userId || '').trim();
  if (!id) return { email_verified: false, email_verified_at: null };
  const result = await pool.query(`
    SELECT u.email, v.email_hash, v.verified_at,
      NOT EXISTS (
        SELECT 1 FROM users other
        WHERE other.id<>u.id AND lower(btrim(other.email))=lower(btrim(u.email))
      ) AS unique_email
    FROM users u LEFT JOIN user_email_verifications v ON v.user_id=u.id
    WHERE u.id=$1
  `, [id]);
  const row = result.rows[0];
  const verified = Boolean(row?.email && row?.unique_email && row?.email_hash === emailHash(row.email));
  return {
    email_verified: verified,
    email_verified_at: verified ? new Date(row.verified_at).toISOString() : null,
  };
}

module.exports = { emailHash, statusForUser };
