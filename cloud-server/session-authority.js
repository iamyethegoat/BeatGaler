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

// The port owns session and installation decisions.
function createSessionAuthority(port, { accounts = port.accounts, installations = port.installations, vaults = port.vaults } = {}) {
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

  return Object.freeze({
    ...forward(['resolve', 'list', 'issue', 'revoke', 'revokeAll', 'link'], port),
    accounts,
    installations,
    vaults,
  });
}

module.exports = {
  SESSION_MAX_AGE_MS, SESSION_TTL_MS, createSessionAuthority, actorFromRequest, requestSession, sendAuthorityFailure,
  sendSessionInvalid, sendSessionUnavailable,
};
