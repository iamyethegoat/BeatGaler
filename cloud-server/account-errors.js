'use strict';

// Every account error a client can see: its status, its code and its text, and the translation from the code a command
// threw. An answer never says more than its line here; the cause of a 5xx goes to the log.

const { recordError } = require('./error-log');

// ---- Shared answers: [status, code, text] ----

// Two texts for one code: the first, when a credential was presented and no longer lives; the second, when the route
// needs a session and there is none.
const sessionInvalid = [401, 'SESSION_INVALID', 'Session invalid. Sign in again.'];
const sessionExpired = [401, 'SESSION_INVALID', 'Session expired. Sign in again.'];
const authorityUnavailable = [503, 'SESSION_AUTHORITY_UNAVAILABLE', 'Session validation is temporarily unavailable.'];
const recentReauth = [401, 'REAUTH_REQUIRED', 'Recent reauthentication is required.'];
const identityConflict = [409, 'IDENTITY_CONFLICT', 'The requested account change conflicts with an existing account.'];

function sendError(res, [status, code, error]) {
  return res.status(status).json(code ? { error, code } : { error });
}

// ---- Sessions and installations ----

const INSTALLATION_REFUSALS = new Map([
  ['INSTALLATION_CONFLICT', [403, null, 'This installation belongs to another BeatGaler account.']],
  ['INSTALLATION_CLAIM_BUSY', [403, null,
    'This installation is already being claimed by another authenticated flow. Try again.']],
  ['INSTALLATION_LIMIT', [403, null, 'This account has reached its installation limit.']],
  ['INSTALLATION_ID_INVALID', [400, null, 'installationId is invalid.']],
]);

// To a consumer, a lost reservation is an installation that another flow is claiming.
// Any other failure, including an indeterminate COMMIT, is not "no session", "no owner" or an authorization.
function authorityFailure(error) {
  const cause = error?.code === 'INSTALLATION_RESERVATION_LOST' ? 'INSTALLATION_CLAIM_BUSY' : error?.code;
  const code = cause === 'SESSION_INVALID' || INSTALLATION_REFUSALS.has(cause) ? cause : 'SESSION_AUTHORITY_UNAVAILABLE';
  return Object.assign(new Error(code, { cause: error }), { code });
}

// The answer hides the reason; `error` goes to the log.
function sendSessionUnavailable(res, error) {
  if (error) recordError('session', error);
  return sendError(res, authorityUnavailable);
}

// Answers a failed installation or session command. Returns false, without answering, for any other error.
function sendAuthorityFailure(res, error) {
  const refusal = INSTALLATION_REFUSALS.get(error?.code);
  if (refusal) sendError(res, refusal);
  else if (error?.code === 'SESSION_INVALID') sendError(res, sessionInvalid);
  else if (error?.code === 'SESSION_AUTHORITY_UNAVAILABLE') sendSessionUnavailable(res, error);
  else return false;
  return true;
}

// ---- Sensitive routes (MFA, OAuth, email, export and deletion) ----

const unavailableCodes = new Set([
  'SESSION_AUTHORITY_UNAVAILABLE', 'INSTALLATION_AUTHORITY_UNAVAILABLE',
  'IDENTITY_TX_UNAVAILABLE', 'IDENTITY_TX_TIMEOUT', 'IDENTITY_COMMIT_INDETERMINATE',
]);

// `errors` is the route's own table by code. Whatever nobody expected is a 503 that says nothing.
function sendCommandFailure(res, error, { errors = {}, onSessionInvalid = null } = {}) {
  const code = error?.code;
  let response = Object.hasOwn(errors, code) ? errors[code] : null;
  if (code === 'SESSION_INVALID' && onSessionInvalid) {
    onSessionInvalid();
    response = sessionExpired;
  } else if (unavailableCodes.has(code)) response = authorityUnavailable;
  else if (code === 'IDENTITY_CONFLICT') response ??= identityConflict;
  if (response?.[0] === 429 && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    res.set('Retry-After', String(Math.ceil(error.retryAfterMs / 1000)));
  }
  response ??= authorityUnavailable;
  if (response[0] >= 500) recordError('account', error);
  return sendError(res, response);
}

// ---- Signup ----

const SIGNUP_UNAVAILABLE = 'Account creation is temporarily unavailable.';
const SIGNUP_ERRORS = new Map([
  ['EMAIL_INVALID', [400, 'Enter a valid email address.']],
  ['USERNAME_BASE_INVALID', [400, 'Username must be 3-20 lowercase letters, digits, dots or underscores.']],
  ['PASSWORD_POLICY', [400, 'Password must be between 8 and 200 characters.']],
  ['SIGNUP_CONTINUATION_INVALID', [400, 'This signup session is no longer valid. Start again.']],
  ['SIGNUP_CHALLENGE_INVALID', [400, 'That verification code is not valid.']],
  ['SIGNUP_CODE_FORMAT_INVALID', [400,
    'Enter the six-digit code from the newest email. Refresh this page if it is already filled in.']],
  ['SIGNUP_CHALLENGE_EXPIRED', [400, 'That verification challenge expired. Request a new code.']],
  ['SIGNUP_CHALLENGE_LOCKED', [429, 'Too many verification attempts. Request a new code later.']],
  ['SIGNUP_RESEND_COOLDOWN', [429, 'Please wait before requesting another verification email.']],
  ['SIGNUP_RESEND_LIMIT', [429, 'Verification email limit reached. Try again later.']],
  ['SIGNUP_RESEND_NOT_ALLOWED', [400, 'A verification email cannot be resent in the current signup state.']],
  ['SIGNUP_EXPIRED', [410, 'This signup expired. Start again.']],
  ['SIGNUP_NOT_ACTIVE', [400, 'This signup is no longer active.']],
  ['INSTALLATION_REQUIRED', [400, 'A BeatGaler installation id is required to finish signup.']],
  ['INSTALLATION_INVALID', [400, 'installationId is invalid.']],
  ['INSTALLATION_CONFLICT', [409, 'This BeatGaler installation already belongs to another account.']],
  ['INSTALLATION_CLAIM_BUSY', [409, 'This BeatGaler installation is already being claimed. Try again.']],
  ['ACCOUNT_ACTIVATION_PENDING', [409, 'Account setup is still being completed.']],
  ['SIGNUP_ACTIVATION_PENDING', [409, 'Account setup is still being completed.']],
]);
// Answered with their status, but with the text and the code of an unavailable signup.
const SIGNUP_STATUS_ONLY = new Map([
  ['INSTALLATION_ID_INVALID', 400], ['SIGNUP_NOT_VERIFIED', 409],
  ['EMAIL_CONFLICT_DURING_ACTIVATION', 409], ['AUTH_BRIDGE_EMAIL_CONFLICT', 409],
]);

function sendSignupError(res, error) {
  const code = String(error?.code || '');
  const known = SIGNUP_ERRORS.get(code);
  if (Number(error?.retryAfterMs) > 0) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(Number(error.retryAfterMs) / 1000))));
  }
  const [status, text] = known ?? [SIGNUP_STATUS_ONLY.get(code) ?? 503, SIGNUP_UNAVAILABLE];
  return res.status(status).json({ error: text, code: known ? code : 'SIGNUP_UNAVAILABLE' });
}

module.exports = {
  authorityFailure, authorityUnavailable, recentReauth, sendAuthorityFailure, sendCommandFailure, sendError,
  sendSessionUnavailable, sendSignupError, sessionExpired, sessionInvalid, unavailableCodes,
};
