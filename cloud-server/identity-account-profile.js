'use strict';

// What an account shows of itself: the profile its owner reads with a live session, and its public name.

const { normalizeEmail, sha256String } = require('./auth-helpers');
const { failure } = require('./identity-command');
const { LIVE_USER, UNIQUE_EMAIL, ms } = require('./identity-sql');

async function readProfile(query, actor) {
    const { rows } = await query(`SELECT u.id, u.username, u.username_source, u.email, ${ms('u.created_at')} AS created_at,
        u.password_hash IS NOT NULL AS has_password, ${UNIQUE_EMAIL} AS unique_email, ver.email_hash, ver.verified_at,
        EXISTS (SELECT 1 FROM mfa_factors m WHERE m.user_id = u.id AND m.enabled) AS mfa_enabled,
        (SELECT count(*)::int FROM mfa_recovery_codes c WHERE c.user_id = u.id) AS recovery_remaining,
        v.id AS vault_id, v.title,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', p.provider, 'id', p.provider_subject, 'profile', p.profile,
          'tokenExpiresAt', ${ms('p.token_expires_at')}) ORDER BY p.provider) FROM provider_identities p
          WHERE p.user_id = u.id), '[]'::jsonb) AS providers
      FROM auth_sessions s JOIN users u ON u.id = s.user_id
      LEFT JOIN vaults v ON v.user_id = s.user_id LEFT JOIN user_email_verifications ver ON ver.user_id = u.id
      WHERE s.expires_at > statement_timestamp() AND ${LIVE_USER} AND s.user_id = $1 AND s.session_key_hash = $2`,
    [actor?.userId, actor?.sessionHash]);
    if (rows.length !== 1) throw failure('SESSION_INVALID');
    const [row] = rows;
    const providers = {};
    for (const item of row.providers) {
      const profile = item.profile ?? {};
      providers[item.provider] = { id: item.id, email: profile.email ?? null, name: profile.name ?? null,
        username: profile.username ?? null, profileSyncedAt: profile.profileSyncedAt ?? null,
        tokenExpiresAt: item.tokenExpiresAt ?? null };
    }
    const verified = Boolean(row.email && row.unique_email && row.email_hash === sha256String(normalizeEmail(row.email)));
    return { user: { id: row.id, username: row.username, usernameSource: row.username_source, email: row.email,
      createdAt: row.created_at, hasPassword: row.has_password, mfaEnabled: row.mfa_enabled, providers },
    vault: row.vault_id == null ? null : { id: row.vault_id, title: row.title },
    status: { email_verified: verified, email_verified_at: verified ? new Date(row.verified_at).toISOString() : null,
      mfa_recovery_remaining: row.recovery_remaining } };
}

// Ola 3: the public name of a live user (today users.username; Ola 4 swaps it for the @ of the public profile), or null.
// No session: the public page of a pack or link shows it. Only that column leaves; never the id, the email or anything private.
async function publicNameOf(query, userId) {
  if (typeof userId !== 'string' || !userId) return null;
  const { rows } = await query(`SELECT u.username FROM users u WHERE u.id = $1 AND ${LIVE_USER}`, [userId]);
  const name = rows[0]?.username;
  return typeof name === 'string' && name ? name : null;
}

module.exports = { publicNameOf, readProfile };
