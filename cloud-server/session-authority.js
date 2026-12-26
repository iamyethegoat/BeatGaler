'use strict';

const { authorityFailure } = require('./account-errors');

// A session lasts SESSION_TTL_MS from its last restore (/auth/session), and never past SESSION_MAX_AGE_MS from its sign-in.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

// The session that the single request resolver (session-security) accepted.
function requestSession(req) {
  const session = req?.beatgalerSessionSecurity;
  return session?.ok ? session : null;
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

module.exports = { SESSION_MAX_AGE_MS, SESSION_TTL_MS, actorFromRequest, createSessionAuthority, requestSession };
