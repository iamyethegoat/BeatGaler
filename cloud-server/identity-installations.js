'use strict';

const { MAX_INSTALLATIONS_PER_ACCOUNT, MAX_NEW_INSTALLATION_ID_LENGTH, isStorableText } = require('./postgres-storable');
const { createIdentityTransactions } = require('./identity-transaction');

const RESERVATION_TTL_MS = 5 * 60 * 1000;
const ID_INVALID = 'INSTALLATION_ID_INVALID';
const RESERVATION_INVALID = 'INSTALLATION_RESERVATION_INVALID';
const RESERVATION_LOST = 'INSTALLATION_RESERVATION_LOST';
const UNAVAILABLE = 'INSTALLATION_AUTHORITY_UNAVAILABLE';
const TX_ERRORS = ['IDENTITY_TX_ABORTED', 'IDENTITY_TX_TIMEOUT', 'IDENTITY_TX_UNAVAILABLE'];
const COMMAND_ERRORS = new Set([...TX_ERRORS, 'IDENTITY_COMMIT_INDETERMINATE', RESERVATION_LOST, ID_INVALID]);
// Inside the caller's transaction, its executor still has to recognize the retryable errors.
const STATEMENT_ERRORS = new Set([...TX_ERRORS, '40P01', '40001']);
// The key exceeds the index row limit, or contains a character that PostgreSQL text cannot store.
const REJECTED_KEY = new Set(['54000', '22021']);

// A tombstone is never removed, so missing a recent one can only cause a safe refusal. A missing user proves
// nothing: after waiting on a conflict, this subquery still reads the snapshot taken before the wait.
const TOMBSTONED = 'EXISTS (SELECT 1 FROM account_tombstones AS t WHERE t.user_id = i.user_id)';
// ON CONFLICT checks this after locking the row, so the clock also covers any wait.
const FREE = `(i.user_id IS NULL AND i.reserved_until <= clock_timestamp())
    OR ${TOMBSTONED}`;
const EXPIRY = "clock_timestamp() + interval '1 millisecond' * $2::double precision";

const OWNER = `SELECT i.user_id FROM account_installations AS i WHERE i.installation_id = $1 AND NOT ${TOMBSTONED}`;
const LIST = `SELECT i.installation_id FROM account_installations AS i
  WHERE i.user_id = $1 AND NOT ${TOMBSTONED} ORDER BY i.installation_id`;
const BIND = `INSERT INTO account_installations AS i (installation_id, user_id, linked_at) VALUES ($1, $2, now())
  ON CONFLICT (installation_id) DO UPDATE SET user_id = EXCLUDED.user_id, linked_at = EXCLUDED.linked_at,
    reserved_by = NULL, reserved_until = NULL
  WHERE i.user_id = EXCLUDED.user_id OR ${FREE}`;
// Fencing: a token only turns its own reservation into a link, even after it expires. It never creates a row or
// takes a free installation. The same user's existing link lets a signup resume.
const BIND_RESERVED = `UPDATE account_installations
  SET user_id = $2, linked_at = now(), reserved_by = NULL, reserved_until = NULL
  WHERE installation_id = $1 AND (user_id = $2 OR (user_id IS NULL AND reserved_by = $3))`;
const UNBIND = 'DELETE FROM account_installations WHERE installation_id = $1 AND user_id = $2';
const RESERVE = `INSERT INTO account_installations AS i (installation_id, reserved_until, reserved_by)
  VALUES ($1, ${EXPIRY}, $3)
  ON CONFLICT (installation_id) DO UPDATE SET user_id = NULL, linked_at = NULL,
    reserved_by = EXCLUDED.reserved_by, reserved_until = ${EXPIRY}
  WHERE (i.user_id IS NULL AND i.reserved_by = $3) OR ${FREE}`;
// After waiting on a transaction that rolls back, PostgreSQL does not evaluate a condition or a value again. Lock the
// row first, so the next statement reads the clock after the wait.
const LOCK = 'SELECT 1 FROM account_installations WHERE installation_id = $1 FOR NO KEY UPDATE';
const START = `UPDATE account_installations SET reserved_until = ${EXPIRY}
  WHERE installation_id = $1 AND reserved_by = $3`;
const RENEW = `UPDATE account_installations SET reserved_until = ${EXPIRY}
  WHERE installation_id = $1 AND reserved_by = $3 AND reserved_until > clock_timestamp()`;
const RELEASE = `DELETE FROM account_installations
  WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $2`;

function failure(code) {
  // PostgreSQL details can contain installation IDs and reservation tokens.
  return Object.assign(new Error(code), { code });
}

function stableFailure(error, allowed) {
  if (REJECTED_KEY.has(error?.code)) return failure(ID_INVALID);
  return failure(allowed.has(error?.code) ? error.code : UNAVAILABLE);
}

function requireId(id) {
  if (typeof id !== 'string' || !id || id !== id.trim() || !isStorableText(id)) throw failure(ID_INVALID);
  return id;
}

function requireToken(token) {
  if (typeof token !== 'string' || !/^(?:signup|oauth):\S+$/.test(token)) throw failure(RESERVATION_INVALID);
  return token;
}

function requireTtl(ttlMs) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw failure(RESERVATION_INVALID);
  return ttlMs;
}

async function statement(query, sql, values) {
  try {
    return await query(sql, values);
  } catch (error) {
    throw stableFailure(error, STATEMENT_ERRORS);
  }
}

async function readOwner(query, id) {
  return (await statement(query, OWNER, [id])).rows[0]?.user_id ?? null;
}

// Takes `tx.query` from a transaction that has locked and revalidated the user. Any failure must abort it.
async function bindInstallation(query, { installationId, userId, token = null }) {
  const id = requireId(installationId);
  if (token !== null) requireToken(token);
  await checkNewInstallation(query, id, userId);
  const { rowCount } = token === null
    ? await statement(query, BIND, [id, userId])
    : await statement(query, BIND_RESERVED, [id, userId, token]);
  if (rowCount === 1) return;
  // This read only classifies the refusal. A refused upsert keeps the row locked; a refused token may not.
  if (await readOwner(query, id)) throw failure('INSTALLATION_CONFLICT');
  throw failure(token === null ? 'INSTALLATION_CLAIM_BUSY' : RESERVATION_LOST);
}

// The final bind repeats this under the user's transaction lock, so concurrent binds cannot overrun the cap.
async function checkNewInstallation(query, id, userId) {
  const owner = await readOwner(query, requireId(id));
  if (owner && owner === userId) return false;
  if (id.length > MAX_NEW_INSTALLATION_ID_LENGTH) throw failure(ID_INVALID);
  if (userId) {
    const { rows } = await statement(query, 'SELECT count(*)::int AS total FROM account_installations WHERE user_id=$1', [userId]);
    if (rows[0]?.total >= MAX_INSTALLATIONS_PER_ACCOUNT) throw failure('INSTALLATION_LIMIT');
  }
  return true;
}

// Same transaction contract. Keeps the installation locked before its session, so a command can decide about the link
// after it changes the session.
async function lockInstallation(query, installationId) {
  await statement(query, LOCK, [requireId(installationId)]);
}

// Same transaction contract. Returns false when the installation is not linked to this user.
async function unbindInstallation(query, { installationId, userId }) {
  return (await statement(query, UNBIND, [requireId(installationId), userId])).rowCount === 1;
}

// Returns false when this token no longer holds the reservation.
async function releaseInstallation(query, { installationId, token }) {
  return (await query(RELEASE, [requireId(installationId), requireToken(token)])).rowCount === 1;
}

function createIdentityInstallations({ pool, transactions = createIdentityTransactions({ pool }) }) {
  // A reservation has no user row to act as witness: an uncertain COMMIT stays indeterminate.
  async function command(work) {
    try {
      return await transactions.run(work);
    } catch (error) {
      throw stableFailure(error, COMMAND_ERRORS);
    }
  }

  // The result never authorizes a write: only bindInstallation decides the owner.
  async function owner(installationId) {
    return readOwner((sql, values) => pool.query(sql, values), requireId(installationId));
  }

  async function check({ installationId, userId }) {
    return checkNewInstallation((sql, values) => pool.query(sql, values), installationId, userId);
  }

  async function list(userId) {
    const { rows } = await statement((sql, values) => pool.query(sql, values), LIST, [userId]);
    return rows.map(row => row.installation_id);
  }

  // 'reserved', 'owned' (by userId), 'conflict' (another owner, permanent) or 'busy' (another reservation, retryable).
  async function reserve({ installationId, token, userId, ttlMs = RESERVATION_TTL_MS }) {
    const id = requireId(installationId);
    const values = [id, requireTtl(ttlMs), requireToken(token)];
    return command(async tx => {
      if (id.length > MAX_NEW_INSTALLATION_ID_LENGTH && !(userId && await readOwner(tx.query, id) === userId)) throw failure(ID_INVALID);
      if ((await tx.query(RESERVE, values)).rowCount === 1) {
        if ((await tx.query(START, values)).rowCount !== 1) throw failure(RESERVATION_LOST);
        return 'reserved';
      }
      const current = await readOwner(tx.query, id);
      if (!current) return 'busy';
      return current === userId ? 'owned' : 'conflict';
    });
  }

  // Throws if the reservation was lost, unless userId already owns the installation and so needs none. That owner needs
  // no row lock: it would end with this COMMIT, before the caller's external effect. The final link checks again.
  async function renew({ installationId, token, userId, ttlMs = RESERVATION_TTL_MS }) {
    const values = [requireId(installationId), requireTtl(ttlMs), requireToken(token)];
    await command(async tx => {
      // Without a locked row, RENEW could wait on one that appeared later and revive it after it expires.
      const locked = (await tx.query(LOCK, [values[0]])).rowCount === 1;
      if (locked && (await tx.query(RENEW, values)).rowCount === 1) return;
      if (!userId || await readOwner(tx.query, values[0]) !== userId) throw failure(RESERVATION_LOST);
    });
  }

  async function release(reservation) {
    requireId(reservation.installationId);
    requireToken(reservation.token);
    return command(tx => releaseInstallation(tx.query, reservation));
  }

  return { owner, check, list, reserve, renew, release };
}

// identity-installations turns an unexpected SQL error into INSTALLATION_AUTHORITY_UNAVAILABLE without its SQLSTATE.
// The port keeps the raw error of the call and rethrows it, so 55P03 is IDENTITY_TX_UNAVAILABLE and the rest alerts.
async function viaInstallations(tx, call) {
  let raw = null;
  const query = (sql, values) => tx.query(sql, values).catch(error => {
    raw = error;
    throw error;
  });
  try {
    return await call(query);
  } catch (error) {
    if (error?.code === 'INSTALLATION_AUTHORITY_UNAVAILABLE' && raw) throw raw;
    throw error;
  }
}

module.exports = { bindInstallation, createIdentityInstallations, lockInstallation, readOwner, unbindInstallation, viaInstallations };
