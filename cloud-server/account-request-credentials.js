'use strict';

// The only reader and writer of what identifies an account request: the Host, Bearer and BeatGaler headers, and the
// cookies of the session, of its CSRF token, of a pending signup and of an OAuth flow.

const { pgText } = require('./identity-input');
const { FLOW_ID } = require('./oauth-flow-primitives');

const SESSION_COOKIE = '__Host-beatgaler_session';
const CSRF_COOKIE = '__Host-beatgaler_csrf';
const SIGNUP_COOKIE = '__Host-beatgaler_signup';
const FLOW_COOKIE_PREFIX = '__Host-beatgaler_oauth_';
const WEB_CLIENT = 'web';
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

// ---- Headers ----

function bearerToken(req) {
  const raw = String(req?.headers?.authorization || '');
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

// The Host header only. X-Forwarded-Host is never trusted (no allow-list exists); nginx forwards Host $host, and every
// decision compares this value with an exact configured host (fail-closed otherwise).
function requestHost(req) {
  return String(req?.headers?.host || '').trim().toLowerCase();
}

function hasWebHeader(req) {
  return String(req?.headers?.['x-beatgaler-client'] || '').trim().toLowerCase() === WEB_CLIENT;
}

function isWebClient(req) {
  return hasWebHeader(req) || Boolean(parseCookies(req)[SESSION_COOKIE]);
}

// ---- Cookies ----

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

function browserCookie(name, value, req, maxAge, flags) {
  return `${name}=${encodeURIComponent(String(value || ''))}; Path=/; Max-Age=${Math.max(0, Number(maxAge) || 0)}; ` +
    `${flags}; SameSite=${cookieSameSite(req)}`;
}

// The Web reads the CSRF token from its cookie, so only the session cookie is HttpOnly.
function setBrowserCookies(req, res, { token, csrf, maxAge = SESSION_COOKIE_MAX_AGE_SECONDS }) {
  appendSetCookie(res, browserCookie(SESSION_COOKIE, token, req, maxAge, 'HttpOnly; Secure'));
  appendSetCookie(res, browserCookie(CSRF_COOKIE, csrf, req, maxAge, 'Secure'));
}

function clearBrowserCookies(req, res) {
  setBrowserCookies(req, res, { token: '', csrf: '', maxAge: 0 });
}

// ---- Pending signup: `<signup id>.<continuation>` ----

function signupCookie(req) {
  if (!isWebClient(req)) return null;
  const part = String(req?.headers?.cookie || '').split(';').map(value => value.trim())
    .find(value => value.startsWith(`${SIGNUP_COOKIE}=`));
  if (!part) return null;
  let raw;
  try { raw = decodeURIComponent(part.slice(SIGNUP_COOKIE.length + 1)); }
  catch { return null; }
  const separator = raw.indexOf('.');
  if (separator < 1) return null;
  return { signupId: raw.slice(0, separator), continuationSecret: raw.slice(separator + 1) };
}

function signupInput(req) {
  if (isWebClient(req)) return signupCookie(req) || { signupId: '', continuationSecret: '' };
  return {
    signupId: req?.body?.signup_id ?? '',
    continuationSecret: req?.body?.continuation_secret ?? '',
  };
}

function setSignupCookie(res, result) {
  const expires = new Date(result.expires_at).getTime();
  const seconds = Number.isFinite(expires)
    ? Math.max(60, Math.min(86_400, Math.ceil((expires - Date.now()) / 1000)))
    : 86_400;
  const value = encodeURIComponent(`${result.signup_id}.${result.continuation}`);
  appendSetCookie(res, `${SIGNUP_COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`);
}

function clearSignupCookie(res) {
  appendSetCookie(res, `${SIGNUP_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
}

// ---- OAuth: one cookie per flow ----

// Flow ID → its cookie, or undefined when it is repeated or malformed.
function flowCookies(header) {
  const cookies = new Map();
  for (const part of (header ?? '').split(';')) {
    const pair = part.trim();
    if (!pair.startsWith(FLOW_COOKIE_PREFIX)) continue;
    const [id, value, suffix] = pair.slice(FLOW_COOKIE_PREFIX.length).split('=');
    if (FLOW_ID.test(id)) cookies.set(id, !cookies.has(id) && suffix === undefined &&
      typeof value === 'string' && FLOW_ID.test(value) ? value : undefined);
  }
  return cookies;
}

function setFlowCookie(res, id, value, ttl) {
  res.append('Set-Cookie', `${FLOW_COOKIE_PREFIX}${id}=${value}; Path=/; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Lax`);
}

// ---- The credential fields every account route validates before anything else ----

const field = (name, max, read) => ({ read, decode: value => pgText(value, { field: name, max }) });
const credentialFields = Object.freeze({
  authorization: field('authorization', 512, req => req.headers.authorization ?? ''),
  clientHeader: field('client', 64, req => req.headers['x-beatgaler-client'] ?? ''),
  csrfHeader: field('csrf', 512, req => req.headers['x-beatgaler-csrf'] ?? ''),
  installationHeader: field('installationId', 2000, req => {
    const value = req.headers['x-beatgaler-installation-id'] ?? '';
    return typeof value === 'string' ? value.trim() : value;
  }),
  sessionCookie: field('sessionCookie', 512, req => parseCookies(req)[SESSION_COOKIE] ?? ''),
  csrfCookie: field('csrfCookie', 512, req => parseCookies(req)[CSRF_COOKIE] ?? ''),
});

module.exports = {
  CSRF_COOKIE, SESSION_COOKIE, bearerToken, clearBrowserCookies, clearSignupCookie, credentialFields, flowCookies,
  hasWebHeader, isWebClient, parseCookies, requestHost, setBrowserCookies, setFlowCookie, setSignupCookie, signupCookie,
  signupInput,
};
