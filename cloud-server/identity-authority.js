'use strict';

// E5 · P10 (corte, unión 1). The ONLY composition of the account authority: PostgreSQL ports P9-B (`sessions` +
// `sessions.accounts`), installations and vaults on one transaction executor, and the P5 engine created once with the
// epoch of the live single-Cloud lock. There is no JSON adapter and no fallback: a missing piece stops the boot.
//
// A and B receive `{ port, oauthFlows, actorOf }` through the boot context and never compose their own authority.
// Losing the lock calls `close(reason)`: P5 is emptied synchronously, every new read or transaction of the authority is
// refused (SESSION_AUTHORITY_UNAVAILABLE through the port translation) and nothing reconnects in place.

const { createIdentityTransactions, deadlineQuery } = require('./identity-transaction');
const { createPostgresAccounts } = require('./identity-accounts');
const { createOAuthStart, readFlowEvidence } = require('./identity-oauth-evidence');
const { createOAuthFlows } = require('./oauth-flows');
const { createIdentityInstallations } = require('./identity-installations');
const { createIdentityVaults } = require('./identity-vaults');
const { requestSession } = require('./session-authority');
const { sameHash, secretHash } = require('./oauth-flow-primitives');

const EPOCH = /^[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{64}$/;

// Contract §10: the whole port. The guards require it complete at boot.
const PORT_METHODS = Object.freeze({
  sessions: Object.freeze(['resolve', 'issue', 'revoke', 'revokeAll', 'list', 'link']),
  accounts: Object.freeze(['loginCandidate', 'profile', 'providerCandidate', 'prepareProvider', 'permitProviderLink',
    'completeProvider', 'confirmProviderDelivery', 'disconnectProvider', 'changePassword', 'requestReset', 'resetPassword',
    'requestVerification', 'verifyEmail', 'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'issueReauth',
    'setupMfa', 'inspectMfa', 'enableMfa', 'disableMfa', 'regenerateRecovery', 'exportAccount', 'deleteAccount',
    'register', 'signupGate', 'verifySignup', 'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup', 'failSignup',
    'claimDelivery', 'completeDelivery', 'cleanup']),
  installations: Object.freeze(['owner', 'check', 'list', 'reserve', 'renew', 'release']),
  vaults: Object.freeze(['read', 'create']),
});

function stop(message) {
  const error = new Error(`STOP: ${message}; refusing to start.`);
  error.code = 'IDENTITY_AUTHORITY_INCOMPLETE';
  return error;
}

// Throws unless every method of §10 is a function. `json` (the retired adapter) is refused by name too.
function assertCompletePort(port) {
  if (!port || typeof port !== 'object') throw stop('account authority port missing');
  if (port.json) throw stop('JSON account authority is retired');
  const missing = [];
  for (const name of PORT_METHODS.sessions) if (typeof port[name] !== 'function') missing.push(`sessions.${name}`);
  for (const group of ['accounts', 'installations', 'vaults']) {
    for (const name of PORT_METHODS[group]) if (typeof port[group]?.[name] !== 'function') missing.push(`${group}.${name}`);
  }
  if (missing.length) throw stop(`account authority port incomplete (${missing.join(', ')})`);
  return port;
}

// The pool every account read and transaction uses: once closed, it refuses before asking PostgreSQL. A read outside a
// transaction has the executor's deadline (deadlineQuery): a hung connection fails it and loses its client.
function gatedPool(pool, isOpen) {
  const closed = () => Object.assign(new Error('IDENTITY_AUTHORITY_CLOSED'), { code: 'IDENTITY_AUTHORITY_CLOSED' });
  const bounded = deadlineQuery(pool);
  return Object.freeze({
    connect: () => (isOpen() ? pool.connect() : Promise.reject(closed())),
    query: (...args) => (isOpen() ? bounded(...args) : Promise.reject(closed())),
  });
}

// H4 (§5.3, Web only after D-C): the flow cookie the route read from the request proves continuity if its hash is the
// one P5 kept at start. Synchronous and without state. B may inject another proof with the same signature.
function proveCookieH4({ expectedHash, proof }) {
  try {
    return typeof proof === 'string' && proof.length > 0 && sameHash(secretHash(proof), expectedHash);
  } catch {
    return false;
  }
}

// The pepper of signup challenges (P4/P2-C): required whenever the authority runs, at least 32 bytes in production.
function signupPepperFrom(env) {
  const pepper = String(env?.BEATGALER_SIGNUP_PEPPER || '').trim();
  if (!pepper) throw stop('BEATGALER_SIGNUP_PEPPER is required by the account authority');
  if (String(env?.NODE_ENV || '').trim().toLowerCase() === 'production' && Buffer.byteLength(pepper, 'utf8') < 32) {
    throw stop('BEATGALER_SIGNUP_PEPPER must contain at least 32 bytes in production');
  }
  return pepper;
}

// The actor of a request: the session that session-security resolved for it (one authority read per request), or null.
// Resolving a session, reading the profile and admitting an operation stay separate: the actor alone authorizes nothing.
function actorOf(req) {
  const session = requestSession(req);
  if (!session || typeof session.userId !== 'string' || !session.userId || !HASH.test(String(session.innerHash))) return null;
  return Object.freeze({ userId: session.userId, sessionHash: session.innerHash });
}

function createIdentityAuthority({ pool, epoch, keyring, signupPepper, proveH4 = proveCookieH4,
  providerRegistrationOpen = false, alert = () => {}, commandOptions = {}, flowNow } = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') throw stop('PostgreSQL pool missing');
  if (!EPOCH.test(String(epoch))) throw stop('single-Cloud epoch missing');
  if (typeof proveH4 !== 'function') throw stop('OAuth H4 proof missing');
  if (typeof signupPepper !== 'string' || !signupPepper) throw stop('signup pepper missing');
  if (!keyring) throw stop('secret keyring missing');

  let open = true;
  let closedReason = null;
  const gated = gatedPool(pool, () => open);
  const transactions = createIdentityTransactions({ pool: gated });
  const oauthFlows = createOAuthFlows({ proveH4, readStart: createOAuthStart(gated, epoch),
    ...(typeof flowNow === 'function' ? { now: flowNow } : {}) });
  const { sessions, accounts, mfa, completeProviderReauth, publicName } = createPostgresAccounts({ pool: gated,
    transactions, keyring, signupPepper, commandOptions,
    alert, oauthFlows, providerRegistrationOpen: providerRegistrationOpen === true });
  const installations = createIdentityInstallations({ pool: gated, transactions });
  const vaults = createIdentityVaults({ pool: gated, transactions });
  const port = assertCompletePort(Object.freeze({
    ...sessions, accounts: Object.freeze(accounts), installations: Object.freeze(installations), vaults: Object.freeze(vaults),
  }));

  // D8 (B inventory): the callback of a provider reauth only proves that the claimed subject is the one PostgreSQL holds
  // for the flow's user, at the live epoch and G; it issues nothing.
  async function verifyProviderReauth({ claim, identity }) {
    const expected = claim?.expected;
    const evidence = await readFlowEvidence((sql, values) => gated.query(sql, values), claim,
      { userId: expected?.userId ?? null, subject: identity?.id ?? null });
    if (!oauthFlows.verified(claim, { userId: expected?.userId, g: expected?.g, providerSubject: identity?.id }, evidence)) {
      throw Object.assign(new Error('OAUTH_FLOW_INVALID'), { code: 'OAUTH_FLOW_INVALID' });
    }
  }

  return Object.freeze({
    port,
    oauthFlows,
    epoch,
    actorOf,
    mfa,
    verifyProviderReauth,
    // D8: permit and admission of a verified reauth flow in one transaction (identity-accounts).
    completeProviderReauth,
    // Ola 3: userId → public name | null, without a session (identity-account-profile.publicNameOf). The catalog injects it as ownerNameOf.
    publicName,
    isOpen: () => open,
    closedReason: () => closedReason,
    // Synchronous: empties P5 and closes admission before the caller drains HTTP and exits.
    close(reason = 'CLOUD_AUTHORITY_LOCK_LOST') {
      if (!open) return;
      open = false;
      closedReason = String(reason);
      try { oauthFlows.clear(); } catch { /* the authority is closed regardless */ }
    },
  });
}

// E5 §4.3: the closed admission of a request with a live session (identity-vaults.create). Login, OAuth and signup
// admissions come from their own modules (A/B); a request without a session has none.
function sessionAdmissionOf(req) {
  const actor = actorOf(req);
  return actor ? Object.freeze({ kind: 'account', proof: Object.freeze({ sessionHash: actor.sessionHash }) }) : undefined;
}

module.exports = { sessionAdmissionOf, PORT_METHODS, actorOf, assertCompletePort, createIdentityAuthority, proveCookieH4, signupPepperFrom };
