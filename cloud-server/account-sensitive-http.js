'use strict';

const { asyncRoute, createAccountRequestAdapter } = require('./account-request-adapter');
const { pgText } = require('./identity-input');
const { sha256String } = require('./auth-helpers');
const { recordError } = require('./error-log');

const unavailableCodes = new Set([
  'SESSION_AUTHORITY_UNAVAILABLE', 'INSTALLATION_AUTHORITY_UNAVAILABLE',
  'IDENTITY_TX_UNAVAILABLE', 'IDENTITY_TX_TIMEOUT', 'IDENTITY_COMMIT_INDETERMINATE',
]);
const sessionInvalid = [401, 'SESSION_INVALID', 'Session expired. Sign in again.'];
const authorityUnavailable = [503, 'SESSION_AUTHORITY_UNAVAILABLE', 'Session validation is temporarily unavailable.'];
const recentReauth = [401, 'REAUTH_REQUIRED', 'Recent reauthentication is required.'];
const identityConflict = [409, 'IDENTITY_CONFLICT', 'The requested account change conflicts with an existing account.'];

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function sendError(res, [status, code, error]) {
  return res.status(status).json(code ? { error, code } : { error });
}

function textInput(read, field, max, { optional = false, normalize = value => value } = {}) {
  return {
    read,
    decode(value) {
      if (optional && value === undefined) return undefined;
      return normalize(pgText(value, { field, max }));
    },
  };
}

const permitHeader = textInput(req => req.get('x-beatgaler-reauth'), 'reauthToken', 512, { optional: true });
const permitBody = textInput(req => req.body?.reauthToken, 'reauthToken', 512, { optional: true });

function actorWithPermit(req) {
  const token = req.accountInput.reauthToken || req.accountInput.permitHeader;
  if (!token) throw failure('REAUTH_REQUIRED');
  return { ...req.accountActor, permitHash: sha256String(token) };
}

const bodyShape = {
  read: req => req.body,
  decode(value) {
    if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
      throw failure('IDENTITY_INPUT_INVALID');
    }
  },
};

// Factories return Express middleware. The session factory puts only the authoritative
// { userId, sessionHash } (or null for optional mode) in req.accountActor.
function addRoute(router, deps, spec, handler) {
  const { method = 'post', path, session = 'none', early = {}, body = {}, errors = {},
    invalid = [400, null, 'Invalid request.'], earlyGuards = [], rejectInput, parseBody = method === 'post',
    clearOnSessionInvalid = session === 'required' } = spec;
  const { ipQuota, sessionGuard, csrfGuard, bodyGuards, parseJson, clearSession, credentialFields } = deps;
  const adapter = createAccountRequestAdapter({
    early: { ...credentialFields(path), ...early }, body: { bodyShape, ...body },
    reject: rejectInput ?? ((_req, res, error) => sendError(res, typeof invalid === 'function' ? invalid(error) : invalid)),
  });
  const middleware = [ipQuota(path), adapter.phaseA, ...earlyGuards];
  if (session !== 'none') middleware.push(sessionGuard(session));
  if (parseBody) middleware.push(csrfGuard(path), parseJson(path), adapter.phaseB, bodyGuards(path));
  middleware.push(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const priorCookies = res.getHeader('Set-Cookie');
    try {
      return await handler(req, res);
    } catch (error) {
      if (res.headersSent || res.destroyed) throw error;
      if (priorCookies === undefined) res.removeHeader('Set-Cookie');
      else res.setHeader('Set-Cookie', priorCookies);
      const code = error?.code;
      let response = Object.hasOwn(errors, code) ? errors[code] : null;
      if (code === 'SESSION_INVALID' && clearOnSessionInvalid) {
        clearSession(req, res);
        response = sessionInvalid;
      } else if (unavailableCodes.has(code)) response = authorityUnavailable;
      else if (code === 'IDENTITY_CONFLICT') response ??= identityConflict;
      if (response?.[0] === 429 && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
        res.set('Retry-After', String(Math.ceil(error.retryAfterMs / 1000)));
      }
      response ??= authorityUnavailable;
      if (response[0] >= 500) recordError('account', error);
      return sendError(res, response);
    }
  });
  router[method](path, ...middleware.map(asyncRoute));
}

module.exports = { addRoute, actorWithPermit, authorityUnavailable, failure, permitBody, permitHeader,
  recentReauth, sendError, textInput, unavailableCodes };
