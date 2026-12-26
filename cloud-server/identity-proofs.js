'use strict';

// What proves who is asking, read inside the caller's transaction: the locked user, a password or provider proof, the
// live session, the recent-reauthentication permit, a recovery code and the epoch of the only Cloud process.
// Each check throws a fixed code; none of them commits.

const { timingSafeEqual } = require('node:crypto');
const { failure } = require('./identity-command');
const { LIVE_USER } = require('./identity-sql');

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

async function hasSession(tx, { userId, sessionHash, installationId }) {
  const { rowCount } = await tx.query(`SELECT 1 FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = $1 AND s.session_key_hash = $2 AND s.expires_at > statement_timestamp() AND ${LIVE_USER}
      AND ($3::text IS NULL OR (s.installation_id = $3 AND EXISTS (SELECT 1 FROM account_installations i
        WHERE i.installation_id = $3 AND i.user_id = s.user_id)))`, [userId, sessionHash, installationId ?? null]);
  return rowCount === 1;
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

function sameHash(a, b) {
  if (typeof b !== 'string' || b.length !== 64 || !/^[0-9a-f]+$/.test(b)) return false;
  const expected = Buffer.from(a, 'hex');
  return expected.length === 32 && timingSafeEqual(expected, Buffer.from(b, 'hex'));
}

module.exports = { hasSession, lockUser, oauthSnapshot, permitSensitive, requireOAuthEpoch, requireProof, requirePublicOAuthProof,
  requireSession, sameHash, spendRecoveryCode };
