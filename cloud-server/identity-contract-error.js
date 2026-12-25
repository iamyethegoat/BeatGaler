'use strict';

// The errors that leave the account port: one closed list of codes, and an alert for whatever nobody expected.

const { failure } = require('./identity-command');

const SQLSTATE = /^[0-9A-Z]{5}$/;

// Module codes stay inside; the port answers with the contract names of §10 and a closed list of current codes.
const CONTRACT_CODES = Object.freeze({
  IDENTITY_PROOF_INVALID: 'ACCOUNT_PROOF_STALE', // stale G or S-bound proof; HTTP keeps each route's credential rejection
  EMAIL_VERIFICATION_REQUIRED: 'PASSWORD_VERIFIED_EMAIL_REQUIRED',
  SIGNUP_ACTIVATION_INVALID: 'SIGNUP_CONCESSION_LOST',
  '40P01': 'IDENTITY_TX_UNAVAILABLE', '40001': 'IDENTITY_TX_UNAVAILABLE', '55P03': 'IDENTITY_TX_UNAVAILABLE',
  '57014': 'IDENTITY_TX_UNAVAILABLE', // §15.2: only the executor's own statement_timeout can cancel these statements
  IDENTITY_SET_CHANGED: 'IDENTITY_TX_UNAVAILABLE',
  IDENTITY_ACCOUNT_RESTART: 'IDENTITY_TX_UNAVAILABLE',
});
// What may leave the port as it is. Anything else (driver codes, ERR_*, other SQLSTATE, internal codes) becomes
// SESSION_AUTHORITY_UNAVAILABLE and raises an alert with the SQLSTATE and the constraint name only.
const PASS_CODES = new Set(['ACCOUNT_PROOF_STALE', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_RETENTION_POLICY_REQUIRED',
  'IDENTITY_CONFLICT', 'IDENTITY_INPUT_INVALID', 'IDENTITY_TX_UNAVAILABLE', 'IDENTITY_TX_TIMEOUT',
  'IDENTITY_COMMIT_INDETERMINATE', 'LAST_SIGNIN_METHOD_REQUIRED', 'PASSWORD_VERIFIED_EMAIL_REQUIRED', 'PASSWORD_POLICY',
  'PUBLIC_REGISTRATION_CLOSED', 'REAUTH_REQUIRED', 'REAUTH_SCOPE_DENIED', 'SESSION_AUTHORITY_UNAVAILABLE',
  'SESSION_INVALID', 'EMAIL_INVALID', 'USERNAME_BASE_INVALID', 'X_HANDLE_NOT_RECLAIMABLE']);
// Passes with its name but still alerts: identity-installations hides the SQLSTATE (the port rethrows it when it can).
const ALERTED_CODES = new Set(['INSTALLATION_AUTHORITY_UNAVAILABLE']);
const PASS_PREFIX = /^(?:INSTALLATION|SIGNUP|EMAIL_CHANGE|OAUTH|GOOGLE|PROVIDER|MFA)_[A-Z0-9_]+$/;
// 23505 → IDENTITY_CONFLICT with the field of the natural key (§2 rule 3 and §10).
const CONFLICT_FIELDS = [[/email/, 'email'], [/username|name/, 'name'], [/provider/, 'provider']];

async function contractError(error, permitElsewhere = async () => false, alert = () => {}) {
  const code = typeof error?.code === 'string' ? error.code : null;
  let next = CONTRACT_CODES[code] ?? code;
  let field;
  if (code === 'REAUTH_REQUIRED' && await permitElsewhere().catch(() => false) === true) next = 'REAUTH_SCOPE_DENIED';
  else if (code === '23505') {
    next = 'IDENTITY_CONFLICT';
    field = CONFLICT_FIELDS.find(([pattern]) => pattern.test(String(error.constraint ?? '')))?.[1];
  } else if (ALERTED_CODES.has(next) || (!PASS_CODES.has(next) && !PASS_PREFIX.test(next ?? ''))) {
    if (!ALERTED_CODES.has(next)) next = 'SESSION_AUTHORITY_UNAVAILABLE';
    if (code !== 'SESSION_AUTHORITY_UNAVAILABLE') {
      try {
        const sqlState = [code, error?.sqlState].find(value => SQLSTATE.test(value ?? '')) ?? null; // COMMIT rejections
        alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState,
          constraint: typeof error?.constraint === 'string' ? error.constraint : null });
      } catch { /* an alert never changes the answer */ }
    }
  }
  const translated = failure(next);
  translated.cause = error; // for the error log only (error-log.js); the answer never carries it
  if (field) translated.field = field;
  // The executor wraps work errors (cause = the module error): keep the module's retry hint.
  const retryAfterMs = error?.retryAfterMs ?? (code && error?.cause?.code === code ? error.cause.retryAfterMs : undefined);
  if (retryAfterMs !== undefined) translated.retryAfterMs = retryAfterMs;
  throw translated;
}

module.exports = { CONTRACT_CODES, contractError };
