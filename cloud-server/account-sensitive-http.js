'use strict';

const { sendCommandFailure, sendError } = require('./account-errors');
const { asyncRoute, createAccountRequestAdapter } = require('./account-request-adapter');
const { failure } = require('./identity-command');
const { pgText } = require('./identity-input');
const { sha256String } = require('./auth-helpers');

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
      return sendCommandFailure(res, error, { errors,
        onSessionInvalid: clearOnSessionInvalid ? () => clearSession(req, res) : null });
    }
  });
  router[method](path, ...middleware.map(asyncRoute));
}

module.exports = { addRoute, actorWithPermit, permitBody, permitHeader, textInput };
