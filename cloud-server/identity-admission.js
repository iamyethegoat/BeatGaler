'use strict';

// E5 · P9-B. Admission rules of the account authority (contract §1.3, §2 rule 2, §3.2, §4.3 and §8), without callbacks.
// - `createSealedCommand`: one command = one transaction; `ev` (evidence of this attempt) or the seal decides a lost COMMIT.
// - `admitBegin`: the closed admission that creating a vault requires (account, signup or provider), inside the caller's
//   transaction (identity-vaults.create).
// - `admitSession`: `U FOR SHARE` and a fresh read of the actor session (Direct, checkout and portal; wired in PD/P10).
// - `lockAssignment`: the two-integer advisory key `(3,0)` of §3.2 (direct-vault-assignment.js). The capacity key `(2,0)`
//   left with the MASTER group per account (Ola 2): creating a vault no longer counts anything.

const { failure } = require('./identity-command');
const { requireRowCount } = require('./identity-transaction');
const { stableUserId } = require('./identity-primitives');
const { lockUser, requireProof, requireSession, requireOAuthEpoch, requirePublicOAuthProof } = require('./identity-account-auth');

const ASSIGNMENT_LOCK = Object.freeze([3, 0]);
const TWO_KEY_LOCK = 'SELECT pg_advisory_xact_lock($1::integer, $2::integer)';
// How long an admission renews the reservation of an installation or the concession of a signup.
const LEASE_MS = 120_000;
const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const PROVIDER_PROVISIONAL = /^oauth:(?:google|x):[0-9a-f]{64}$/;
// What creating a vault may answer about its admission. Everything else stays SESSION_AUTHORITY_UNAVAILABLE.
const ADMISSION_ERRORS = Object.freeze(['IDENTITY_INPUT_INVALID', 'IDENTITY_PROOF_INVALID', 'SESSION_INVALID',
  'SIGNUP_CONCESSION_LOST', 'OAUTH_INSTALLATION_INVALID', 'OAUTH_EPOCH_INVALID', 'OAUTH_EPOCH_UNAVAILABLE']);

function lockAssignment(client) {
  return client.query(TWO_KEY_LOCK, [...ASSIGNMENT_LOCK]);
}

// The witness takes U NO KEY UPDATE (the writer's lock) in a fresh transaction. Evidence of this attempt confirms the whole
// transaction even if another command moved the seal since; without evidence, only this command's seal does (§2 rule 2).
function createSealedCommand(transactions, options = {}) {
  return function command({ user, seal = true, evidence = null, beforeCommit = null }, work) {
    let value;
    let settled = false;
    const userOf = () => (typeof user === 'function' ? user(value) : user);
    const witness = {
      async lock(tx) {
        const userId = settled ? userOf() : null;
        return typeof userId === 'string' && await lockUser(tx, userId);
      },
      async read(tx) {
        if (evidence && await evidence(tx, value) === true) return tx.commandId;
        if (!seal) return null;
        const { rows } = await tx.query('SELECT identity_command_id FROM users WHERE id = $1', [userOf()]);
        return rows[0]?.identity_command_id ?? null;
      },
    };
    return transactions.run(async tx => {
      settled = false;
      value = await work(tx);
      settled = true;
      const userId = userOf();
      if (seal && typeof userId === 'string') {
        requireRowCount(await tx.query('UPDATE users SET identity_command_id = $2 WHERE id = $1', [userId, tx.commandId]), 1);
      }
      // Synchronous admission hook: it runs after the last statement and before COMMIT, so a throw rolls everything back.
      beforeCommit?.();
      return value;
    }, { ...options, witness });
  };
}

function plain(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  return Object.entries(value).every(([key, item]) => keys.includes(key) && (typeof item === 'string' ||
    (key === 'proof' && plain(item, ['sessionHash', 'generation', 'startSnapshot']))));
}

function checkAdmission(admission) {
  const keys = { account: ['kind', 'proof', 'authorityEpoch'], signup: ['kind', 'signupId', 'activationId'],
    provider: ['kind', 'provisionalId', 'installationId', 'token', 'authorityEpoch'] }[admission?.kind];
  if (!keys || !plain(admission, keys)) throw failure('IDENTITY_INPUT_INVALID');
  if (admission.kind === 'account') {
    const { sessionHash, generation, startSnapshot } = admission.proof ?? {};
    if ((sessionHash === undefined) === (generation === undefined) || (sessionHash !== undefined && !HASH.test(sessionHash)) ||
        (startSnapshot !== undefined && (generation === undefined || admission.authorityEpoch === undefined))) {
      throw failure('IDENTITY_INPUT_INVALID');
    }
  }
  if (admission.kind === 'signup' && (!admission.signupId || !UUID.test(admission.activationId ?? ''))) {
    throw failure('IDENTITY_INPUT_INVALID');
  }
  if (admission.kind === 'provider' && (!PROVIDER_PROVISIONAL.test(admission.provisionalId ?? '') ||
      !admission.installationId || !/^oauth:\S+$/.test(admission.token ?? '') || admission.authorityEpoch === undefined)) {
    throw failure('IDENTITY_INPUT_INVALID');
  }
}

async function requireProvisional(tx, userId, provisionalId) {
  const { rowCount } = await tx.query(`SELECT 1 FROM users u WHERE u.id = $1 AND u.provisional_id = $2
    AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`, [userId, provisionalId]);
  if (rowCount !== 1) throw failure('IDENTITY_PROOF_INVALID');
}

async function lockReservation(tx, installationId) {
  await tx.query('SELECT 1 FROM account_installations WHERE installation_id = $1 FOR NO KEY UPDATE', [installationId]);
}

// Renews the reservation of exactly this token, or accepts an installation the user already owns. Clock after the lock.
async function renewReservation(tx, { installationId, userId, token, until, code }) {
  const { rows } = await tx.query(`WITH renewed AS (UPDATE account_installations SET reserved_until = $4::timestamptz
      WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $3 AND reserved_until > clock_timestamp()
      RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM renewed) OR EXISTS (SELECT 1 FROM account_installations
      WHERE installation_id = $1 AND user_id = $2) AS held`, [installationId, userId, token, until]);
  if (rows[0]?.held !== true) throw failure(code);
}

async function leaseUntil(tx, lease, signupId = null) {
  const { rows } = await tx.query(`SELECT CASE WHEN $2::text IS NULL THEN clock_timestamp() + interval '1 millisecond' * $1
      ELSE (SELECT LEAST(expires_at, clock_timestamp() + interval '1 millisecond' * $1) FROM pending_signups WHERE id = $2)
    END AS until`, [lease, signupId]);
  if (!(rows[0]?.until instanceof Date)) throw failure('SIGNUP_CONCESSION_LOST');
  return rows[0].until;
}

// §4.3: called by identity-vaults.create after `U NO KEY UPDATE` and the tombstone check. Order inside:
// reservation or link → concession (signups) → renew both. The caller repeats its own final check later.
async function admitBegin(tx, { userId, admission }) {
  checkAdmission(admission);
  if (admission.kind === 'account') {
    const { sessionHash, generation, startSnapshot } = admission.proof;
    if (sessionHash !== undefined) await requireSession(tx, { userId, sessionHash });
    else if (startSnapshot !== undefined) {
      await requirePublicOAuthProof(tx, { kind: 'provider', userId, generation }, startSnapshot);
    } else await requireProof(tx, { kind: 'password', userId, generation });
    if (admission.authorityEpoch !== undefined) await requireOAuthEpoch(tx.query, admission.authorityEpoch);
    return { kind: 'account' };
  }
  if (admission.kind === 'provider') {
    await requireProvisional(tx, userId, admission.provisionalId);
    await lockReservation(tx, admission.installationId);
    // §1.5: the epoch is checked before the first write.
    await requireOAuthEpoch(tx.query, admission.authorityEpoch);
    await renewReservation(tx, { installationId: admission.installationId, userId, token: admission.token,
      until: await leaseUntil(tx, LEASE_MS), code: 'OAUTH_INSTALLATION_INVALID' });
    return { kind: 'provider' };
  }
  const { signupId, activationId } = admission;
  if (userId !== stableUserId(signupId)) throw failure('SIGNUP_CONCESSION_LOST');
  await requireProvisional(tx, userId, `signup:${signupId}`);
  const before = (await tx.query('SELECT installation_id FROM pending_signups WHERE id = $1', [signupId])).rows[0];
  if (!before) throw failure('SIGNUP_CONCESSION_LOST');
  if (before.installation_id) await lockReservation(tx, before.installation_id);
  const { rows } = await tx.query('SELECT installation_id FROM pending_signups WHERE id = $1 FOR UPDATE', [signupId]);
  if (rows[0]?.installation_id !== before.installation_id) throw failure('SIGNUP_CONCESSION_LOST');
  // Fresh statement after the locks: same UUID, verified, not archived, 120 s before expires_at and a live concession.
  const live = await tx.query(`SELECT 1 FROM pending_signups WHERE id = $1 AND status = 'PROVISIONING'
    AND activation_id = $2::uuid AND verified_at IS NOT NULL AND archived_at IS NULL AND activated_user_id IS NULL
    AND expires_at > clock_timestamp() + interval '1 millisecond' * $3 AND activation_until > clock_timestamp()`,
  [signupId, activationId, LEASE_MS]);
  if (live.rowCount !== 1) throw failure('SIGNUP_CONCESSION_LOST');
  const until = await leaseUntil(tx, LEASE_MS, signupId);
  if (before.installation_id) {
    await renewReservation(tx, { installationId: before.installation_id, userId, until,
      token: `signup:${signupId}:${activationId}`, code: 'SIGNUP_CONCESSION_LOST' });
  }
  requireRowCount(await tx.query(`UPDATE pending_signups SET activation_until = $3::timestamptz,
    updated_at = statement_timestamp() WHERE id = $1 AND activation_id = $2::uuid`, [signupId, activationId, until]), 1);
  return { kind: 'signup' };
}

// §8: in the caller's transaction. FOR SHARE waits for any account command and admits the foreign keys; a fresh
// statement then reads the live session, without tombstone or provisional, and the current email of this admission.
async function admitSession(query, { userId, sessionHash }) {
  if (typeof userId !== 'string' || !userId || !HASH.test(String(sessionHash))) throw failure('SESSION_INVALID');
  if ((await query('SELECT id FROM users WHERE id = $1 FOR SHARE', [userId])).rowCount !== 1) throw failure('SESSION_INVALID');
  const { rows } = await query(`SELECT u.email FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = $1 AND s.session_key_hash = $2 AND s.expires_at > statement_timestamp()
      AND u.provisional_id IS NULL AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`,
  [userId, sessionHash]);
  if (rows.length !== 1) throw failure('SESSION_INVALID');
  return { userId, sessionHash, email: rows[0].email ?? null };
}

module.exports = { ADMISSION_ERRORS, ASSIGNMENT_LOCK, admitBegin, admitSession, createSealedCommand, lockAssignment };
