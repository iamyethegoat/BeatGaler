'use strict';

const { recordError } = require('./error-log');

// A session lasts SESSION_TTL_MS from its last restore (/auth/session), and never past SESSION_MAX_AGE_MS from its sign-in.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const INSTALLATION_REFUSALS = new Map([
  ['INSTALLATION_CONFLICT', { status: 403, message: 'This installation belongs to another BeatGaler account.' }],
  ['INSTALLATION_CLAIM_BUSY', {
    status: 403, message: 'This installation is already being claimed by another authenticated flow. Try again.',
  }],
  ['INSTALLATION_NOT_AUTHORIZED', {
    status: 403, message: 'This installation is not authorized for the signed-in account.',
  }],
  ['INSTALLATION_LIMIT', { status: 403, message: 'This account has reached its installation limit.' }],
  ['INSTALLATION_ID_INVALID', { status: 400, message: 'installationId is invalid.' }],
]);

function failure(code, cause) {
  return Object.assign(new Error(code, { cause }), { code });
}

// The session that the single request resolver (session-security) accepted.
function requestSession(req) {
  const session = req?.beatgalerSessionSecurity;
  return session?.ok ? session : null;
}

// The vault in the same row as the session, as `vaults.read` returns it, or null if its user has none.
function sessionVault(record) {
  if (!record?.vault_id) return null;
  return { id: record.vault_id, title: record.vault_title ?? null, created_at: record.vault_created_at ?? null };
}

function sendSessionInvalid(res) {
  return res.status(401).json({ error: 'Session invalid. Sign in again.', code: INVALID });
}

// The answer hides the reason; `error` goes to the log.
function sendSessionUnavailable(res, error) {
  if (error) recordError('session', error);
  return res.status(503).json({ error: 'Session validation is temporarily unavailable.', code: UNAVAILABLE });
}

// To a consumer, a lost reservation is an installation that another flow is claiming.
// Any other failure, including an indeterminate COMMIT, is not "no session", "no owner" or an authorization.
function authorityFailure(error) {
  const code = error?.code === 'INSTALLATION_RESERVATION_LOST' ? 'INSTALLATION_CLAIM_BUSY' : error?.code;
  return failure(code === INVALID || INSTALLATION_REFUSALS.has(code) ? code : UNAVAILABLE, error);
}

// { status, message } if the authority refused the installation, or null for any other error.
function installationRefusal(error) {
  return INSTALLATION_REFUSALS.get(error?.code) ?? null;
}

// Answers a failed installation or session command. Returns false, without answering, for any other error.
function sendAuthorityFailure(res, error) {
  const refusal = installationRefusal(error);
  if (refusal) res.status(refusal.status).json({ error: refusal.message });
  else if (error?.code === INVALID) sendSessionInvalid(res);
  else if (error?.code === UNAVAILABLE) sendSessionUnavailable(res, error);
  else return false;
  return true;
}

function actorFromRequest(req) {
  const session = requestSession(req);
  return session ? { userId: session.userId, sessionHash: session.innerHash } : null;
}

// The port owns session and installation decisions. Local watchers revalidate after potential changes.
function createSessionAuthority(port, { accounts = port.accounts, installations = port.installations, vaults = port.vaults } = {}) {
  const watchers = new Set();

  async function call(target, operation, input) {
    try {
      return await target[operation](input);
    } catch (error) {
      if (error?.code === 'ACCOUNT_PROOF_STALE') throw error;
      throw authorityFailure(error);
    }
  }

  function forward(names, target) {
    return Object.fromEntries(names.map(name => [name, input => call(target, name, input)]));
  }

  // `change` (only from the writes below) says which session and installation a write touched; without it a watcher
  // must assume anything of the user changed.
  function notifyRevoked(userId, change = null) {
    for (const watcher of watchers) watcher(userId == null ? null : String(userId), change);
  }

  async function changing(target, operation, input) {
    try {
      return await target[operation](input);
    } finally {
      // A missing COMMIT acknowledgement can still leave sessions or installations changed.
      notifyRevoked(input.actor?.userId ?? input.userId ?? null, Object.freeze({ operation,
        sessionHash: input.actor?.sessionHash ?? null,
        installationId: input.installationId ?? input.installation?.installationId ?? null }));
    }
  }

  return Object.freeze({
    ...forward(['resolve', 'list'], port),
    accounts,
    installations,
    vaults,
    issue: input => changing(port, 'issue', input),
    revoke: input => changing(port, 'revoke', input),
    revokeAll: input => changing(port, 'revokeAll', input),
    link: input => changing(port, 'link', input),
    unlink: input => changing(port, 'unlink', input),
    notifyRevoked,
    watchRevocations(watcher) {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  });
}

module.exports = {
  SESSION_MAX_AGE_MS, SESSION_TTL_MS, createSessionAuthority, actorFromRequest, requestSession, sendAuthorityFailure,
  sendSessionInvalid, sendSessionUnavailable, sessionVault,
};
