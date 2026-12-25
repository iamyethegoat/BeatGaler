'use strict';

// The guard stages that every account router shares, over one instance of the quotas and of the session resolver.

const { sendError, sessionExpired } = require('./account-errors');
const { clearBrowserCookies, credentialFields, isWebClient } = require('./account-request-credentials');
const { requestSession } = require('./session-authority');

function createAccountHttpStages({ express, durable, memory, security }) {
  const ipQuota = path => (req, res, next) => durable.ip(path, req, res, error => {
    if (error) return next(error);
    return memory.ip(path, req, res, next);
  });
  const bodyGuards = path => (req, res, next) => durable.target(path, req, res, error => {
    if (error) return next(error);
    return memory.target(path, req, res, next);
  });
  const clearSession = (req, res) => { if (isWebClient(req)) clearBrowserCookies(req, res); };
  const sessionGuard = mode => (req, res, next) => security.requestMiddleware(req, res, error => {
    if (error) return next(error);
    const session = requestSession(req);
    if (!session) {
      if (mode !== 'required') {
        req.accountActor = null;
        return next();
      }
      clearSession(req, res);
      return sendError(res, sessionExpired);
    }
    req.accountActor = Object.freeze({ userId: session.userId, sessionHash: session.innerHash,
      ...(session.record?.installation_id ? { installationId: String(session.record.installation_id) } : {}) });
    return next();
  });
  // The session resolver already checks CSRF after the session and before anything reads the body (§2.5).
  const csrfGuard = () => (_req, _res, next) => next();
  const parseJson = path => {
    const parse = express.json({ limit: path.startsWith('/auth/email/change/') ? '16kb' : '256kb' });
    return (req, res, next) => parse(req, res, error => {
      if (!error) return next();
      if (!(error.status >= 400 && error.status < 500)) return next(error);
      return error.status === 413 ? res.status(413).json({ error: 'Request body is too large.' })
        : res.status(400).json({ error: 'Malformed JSON body.' });
    });
  };
  return { express, ipQuota, sessionGuard, csrfGuard, parseJson, bodyGuards, credentialFields: () => credentialFields, clearSession };
}

module.exports = { createAccountHttpStages };
