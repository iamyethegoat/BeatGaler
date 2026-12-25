'use strict';

const { sha256String: sha256, bearerTokenOptionalRequest: bearerToken } = require('./auth-helpers');
const { actorFromRequest, requestSession, sendAuthorityFailure, sendSessionInvalid, sendSessionUnavailable } = require('./session-authority');
const crypto = require('node:crypto');

const SESSION_COOKIE = '__Host-beatgaler_session';
const CSRF_COOKIE = '__Host-beatgaler_csrf';
const WEB_CLIENT = 'web';
const BROWSER_SESSION_SENTINEL = 'browser-cookie-session';
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const PUBLIC_LOGIN_ROUTES = new Set(['/auth/login', '/auth/register', '/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status',
  '/auth/password/reset/request', '/auth/password/reset/complete']);
const CSRF_EXEMPT_ROUTES = new Set(['/auth/session']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function routePath(req) {
  return String(req.path || req.url || '').split('?')[0].toLowerCase().replace(/\/$/, '');
}

function timingSafeTextEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const raw = String(req?.headers?.cookie || '');
  const out = Object.create(null);
  for (const pair of raw.split(';')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (!name) continue;
    try { out[name] = decodeURIComponent(value); }
    catch { out[name] = value; }
  }
  return out;
}

function appendSetCookie(res, value) {
  const previous = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  const items = previous == null ? [] : (Array.isArray(previous) ? previous.slice() : [String(previous)]);
  items.push(value);
  res.setHeader('Set-Cookie', items);
}

// X80-C policy: the Host header only. X-Forwarded-Host is never trusted (no allow-list exists); nginx forwards
// Host $host, and every decision compares this value with an exact configured host (fail-closed otherwise).
function requestHost(req) {
  return String(req?.headers?.host || '').trim().toLowerCase();
}

function cookieSameSite(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return 'Strict';
  try {
    const host = requestHost(req);
    const originHost = new URL(origin).host.toLowerCase();
    return host && originHost === host ? 'Strict' : 'None';
  } catch {
    return 'None';
  }
}

function sessionCookie(token, req, maxAge = SESSION_COOKIE_MAX_AGE_SECONDS) {
  return `${SESSION_COOKIE}=${encodeURIComponent(String(token || ''))}; Path=/; Max-Age=${Math.max(0, Number(maxAge) || 0)}; HttpOnly; Secure; SameSite=${cookieSameSite(req)}`;
}

function csrfCookie(token, req, maxAge = SESSION_COOKIE_MAX_AGE_SECONDS) {
  return `${CSRF_COOKIE}=${encodeURIComponent(String(token || ''))}; Path=/; Max-Age=${Math.max(0, Number(maxAge) || 0)}; Secure; SameSite=${cookieSameSite(req)}`;
}

function clearBrowserCookies(req, res) {
  appendSetCookie(res, sessionCookie('', req, 0));
  appendSetCookie(res, csrfCookie('', req, 0));
}

function isWebClient(req) {
  const explicit = String(req?.headers?.['x-beatgaler-client'] || '').trim().toLowerCase();
  if (explicit === WEB_CLIENT) return true;
  const cookies = parseCookies(req);
  return Boolean(cookies[SESSION_COOKIE]);
}

function publicSessionId(sessionHash) {
  return `ses_${String(sessionHash || '').slice(0, 24)}`;
}

function createSessionSecurityRuntime({ sessions, randomBytes = crypto.randomBytes } = {}) {
  if (typeof sessions?.resolve !== 'function') throw new TypeError('Session security requires the account authority.');

  function augmentCorsHeaders(res) {
    if (!res || res.__beatgalerSessionCorsWrapped || typeof res.setHeader !== 'function') return;
    res.__beatgalerSessionCorsWrapped = true;
    const originalSetHeader = res.setHeader.bind(res);
    res.setHeader = (name, value) => {
      const lower = String(name || '').toLowerCase();
      if (lower === 'access-control-allow-headers') {
        const requested = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
        for (const extra of ['X-BeatGaler-Client', 'X-BeatGaler-CSRF']) {
          if (!requested.some(item => item.toLowerCase() === extra.toLowerCase())) requested.push(extra);
        }
        return originalSetHeader(name, requested.join(', '));
      }
      const result = originalSetHeader(name, value);
      if (lower === 'access-control-allow-origin' && String(value || '') && String(value || '') !== '*') {
        originalSetHeader('Access-Control-Allow-Credentials', 'true');
      }
      return result;
    };
  }

  function reject(res, status, code, message) {
    return res.status(status).json({ error: message, code });
  }

  function rejectedCredential(source, cookies, code = 'SESSION_INVALID', message = 'Session invalid. Sign in again.') {
    return { ok: false, code, message, source, cookies };
  }

  // Order: the authority answers, then the session must be live. The middleware checks CSRF last.
  // On public sign-in routes only a Bearer is a credential. Cookies and rotated aliases are ignored there.
  async function resolvePresentedCredential(req, { publicRoute = false } = {}) {
    const cookies = parseCookies(req);
    const cookieToken = publicRoute ? '' : String(cookies[SESSION_COOKIE] || '').trim();
    const presentedToken = cookieToken || bearerToken(req);
    const source = cookieToken ? 'cookie' : 'bearer';
    if (!cookieToken && presentedToken === BROWSER_SESSION_SENTINEL) return rejectedCredential(source, cookies);

    const innerHash = sha256(presentedToken);
    const record = await sessions.resolve(innerHash);
    if (!record) return rejectedCredential(source, cookies);
    return { ok: true, source, cookies, presentedToken, innerToken: presentedToken, innerHash,
      userId: String(record.user_id), record };
  }

  function csrfRequired(req, credential) {
    if (!credential?.ok || credential.source !== 'cookie') return false;
    const method = String(req?.method || 'GET').toUpperCase();
    if (SAFE_METHODS.has(method)) return false;
    return !CSRF_EXEMPT_ROUTES.has(routePath(req));
  }

  function validCsrf(req, credential) {
    const header = String(req?.headers?.['x-beatgaler-csrf'] || '').trim();
    const cookie = String(credential?.cookies?.[CSRF_COOKIE] || '').trim();
    return timingSafeTextEqual(header, cookie);
  }

  // The only session resolver: one authority query per request with a credential. Every later consumer reads the result
  // with requestSession(). `null` means there is no credential to resolve; `undefined` means this has not run.
  async function requestMiddleware(req, res, next) {
    const route = routePath(req);
    if (req.beatgalerSessionSecurity !== undefined) return next();
    const web = isWebClient(req);
    const publicRoute = PUBLIC_LOGIN_ROUTES.has(route);
    req.beatgalerSessionSecurity = null;

    // Polar delivery is authenticated by its signature over the raw body.
    // Browser cookies or Bearer headers must neither grant nor block it.
    if (route === '/webhooks/polar' && String(req?.method || '').toUpperCase() === 'POST') return next();

    const hasCredential = Boolean((!publicRoute && parseCookies(req)[SESSION_COOKIE]) || bearerToken(req));
    if (!hasCredential) return next();

    let credential;
    try {
      credential = await resolvePresentedCredential(req, { publicRoute });
    } catch (error) {
      return sendSessionUnavailable(res, error);
    }
    if (!credential.ok) {
      if (web && !publicRoute) clearBrowserCookies(req, res);
      return reject(res, 401, credential.code, credential.message);
    }

    if (csrfRequired(req, credential) && !validCsrf(req, credential)) {
      return reject(res, 403, 'CSRF_REQUIRED', 'CSRF validation failed. Refresh the session and retry.');
    }

    req.beatgalerSessionSecurity = credential;
    req.headers.authorization = `Bearer ${credential.innerToken}`;
    return next();
  }

  // The cookies keep main's fixed Max-Age (2592000). PostgreSQL alone decides when the session ends (a later request
  // answers 401 and clears them); deriving Max-Age from this process's clock would drop a valid session when the clock
  // runs ahead of PostgreSQL, or keep the cookie a second longer than the session when it lags.
  function sendSession(req, res, payload, token, { status = 200 } = {}) {
    if (!isWebClient(req)) return res.status(status).json({ ...payload, token });
    const csrf = randomBytes(24).toString('base64url');
    const seconds = SESSION_COOKIE_MAX_AGE_SECONDS;
    appendSetCookie(res, sessionCookie(token, req, seconds));
    appendSetCookie(res, csrfCookie(csrf, req, seconds));
    const { token: _token, ...body } = payload;
    if (body.account && typeof body.account === 'object') {
      const { token: _nestedToken, ...account } = body.account;
      body.account = account;
    }
    return res.status(status).json({ ...body, csrf_token: csrf, session_transport: 'cookie' });
  }

  async function listSessions(req, res) {
    const actor = actorFromRequest(req);
    let rows;
    try { rows = await sessions.list(actor.userId); }
    catch (error) { return sendSessionUnavailable(res, error); }
    return res.json({ ok: true, sessions: rows.map(row => ({
      id: publicSessionId(row.session_key_hash),
      current: row.session_key_hash === actor.sessionHash,
      created_at: new Date(row.created_at).toISOString(),
      expires_at: new Date(row.expires_at).toISOString(),
      last_seen_at: row.last_seen_at == null ? null : new Date(row.last_seen_at).toISOString(),
      client_name: row.client_name ?? null,
    })) });
  }

  async function revokeOne(req, res) {
    const actor = actorFromRequest(req);
    const targetId = req.accountInput.sessionId;
    try {
      const rows = await sessions.list(actor.userId);
      const target = rows.find(row => publicSessionId(row.session_key_hash) === targetId)?.session_key_hash;
      if (!target || !await sessions.revoke({ actor, target })) {
        return reject(res, 404, 'SESSION_NOT_FOUND', 'Session was not found.');
      }
      const currentRevoked = target === actor.sessionHash;
      if (currentRevoked && isWebClient(req)) clearBrowserCookies(req, res);
      return res.json({ ok: true, revoked_session_id: targetId, current_revoked: currentRevoked });
    } catch (error) {
      return respondAuthorityError(req, res, error);
    }
  }

  async function revokeAll(req, res) {
    try {
      const revoked = await sessions.revokeAll({ actor: actorFromRequest(req) });
      if (isWebClient(req)) clearBrowserCookies(req, res);
      return res.json({ ok: true, revoked_count: revoked, current_revoked: true });
    } catch (error) {
      return respondAuthorityError(req, res, error);
    }
  }

  function respondAuthorityError(req, res, error) {
    if (error?.code === 'SESSION_INVALID' && isWebClient(req)) clearBrowserCookies(req, res);
    if (!sendAuthorityFailure(res, error)) return sendSessionUnavailable(res, error);
  }

  function requireSession(req, res, next) {
    if (!requestSession(req)) return sendSessionInvalid(res);
    return next();
  }

  return { requestMiddleware, requireSession, listSessions, revokeOne, revokeAll, sendSession, respondAuthorityError,
    cors(req, res, next) { augmentCorsHeaders(res); return next(); } };
}

module.exports = {
  isWebClient, parseCookies, requestHost, clearBrowserCookies, createSessionSecurityRuntime, SESSION_COOKIE, CSRF_COOKIE,
};
