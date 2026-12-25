'use strict';

const { requiredEnv } = require('./runtime-env');
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const { signupInput } = require('./account-request-credentials');
const { recordError } = require('./error-log');

const APP_LINK_ROUTE = '/auth/email/app-link';
const SEND_ROUTES = new Set([
  '/auth/register',
  '/auth/signup/resend',
  '/auth/email/verification/request',
  '/auth/password/reset/request',
  '/auth/email/change/start',
  '/auth/email/change/resend',
  APP_LINK_ROUTE,
]);

// Anyone can send these with someone else's email, so a limit by email alone would let them lock out its owner (N4).
// Their target is the email from each address. The ones that always send a message to an existing account also have a
// quota by email, which only stops new messages: the owner already has the ones that used it up, and they still work.
const ANONYMOUS_EMAIL_ROUTES = new Set(['/auth/register', '/auth/password/reset/request', '/auth/email/verification/request']);
const SIGNUP_ROUTES = new Set(['/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status']);

// Anything but text counts as missing: turning it into text could throw, and skip the limits.
function normalized(value) {
  return (typeof value === 'string' ? value : '').trim().toLowerCase().slice(0, 320);
}

function opaque(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

// Express' resolved IP (or the socket's). A client-controlled X-Forwarded-For is not trusted unless Express is configured
// with an explicit trusted-proxy policy.
function requestIp(req) {
  const ip = req?.ip || req?.socket?.remoteAddress;
  return typeof ip === 'string' && isIP(ip) ? ip : 'invalid';
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function routePolicy(routePath, env = requiredEnv()) {
  const route = String(routePath || '');
  const minute = positiveInt(env.BEATGALER_AUTH_DURABLE_WINDOW_MS, 60_000);
  const sendWindow = positiveInt(env.BEATGALER_AUTH_SEND_WINDOW_MS, 10 * 60_000);
  const globalWindow = positiveInt(env.BEATGALER_AUTH_GLOBAL_SEND_WINDOW_MS, 60 * 60_000);
  const genericIp = positiveInt(env.BEATGALER_AUTH_DURABLE_IP_MAX, 60);
  const genericTarget = positiveInt(env.BEATGALER_AUTH_DURABLE_TARGET_MAX, 20);

  if (route === '/auth/login' || route === '/auth/reauth') {
    return { windowMs: minute, ipMax: positiveInt(env.BEATGALER_AUTH_LOGIN_IP_MAX, 30), targetMax: positiveInt(env.BEATGALER_AUTH_LOGIN_TARGET_MAX, 12) };
  }
  if (route === '/auth/signup/verify') {
    // Each code allows five attempts; this limits trying the codes of many signups. Ten minutes is how long a code lasts.
    return { windowMs: sendWindow, ipMax: positiveInt(env.BEATGALER_AUTH_SEND_IP_MAX, 30), targetMax: genericTarget };
  }
  if (SEND_ROUTES.has(route)) {
    // The link to the app never changes: three a day per account are plenty.
    const appLink = route === APP_LINK_ROUTE;
    return {
      windowMs: appLink ? 24 * 60 * 60_000 : sendWindow,
      ipMax: positiveInt(env.BEATGALER_AUTH_SEND_IP_MAX, 30),
      targetMax: appLink ? 3 : positiveInt(env.BEATGALER_AUTH_SEND_TARGET_MAX, 5),
      globalWindowMs: globalWindow,
      globalMax: positiveInt(env.BEATGALER_AUTH_GLOBAL_SEND_MAX, 1000),
    };
  }
  if (route.startsWith('/auth/oauth/')) {
    return { windowMs: sendWindow, ipMax: positiveInt(env.BEATGALER_AUTH_OAUTH_IP_MAX, 40), targetMax: positiveInt(env.BEATGALER_AUTH_OAUTH_ACCOUNT_MAX, 20) };
  }
  return { windowMs: minute, ipMax: genericIp, targetMax: genericTarget };
}

function targetIdentity(req, runtime) {
  const userId = req.beatgalerSessionSecurity?.userId;
  if (userId) return `user:${userId}`;
  try {
    const info = runtime?.api?.session?.sessionInfoFromRequest?.(req);
    if (info?.userId) return `user:${info.userId}`;
  } catch {}
  const body = req.accountInput ?? req.body ?? {};
  // The routers publish the installation as `installationId`. `provider` is never a target: every anonymous OAuth start
  // shares it, so 20 starts in ten minutes would close Google or X sign-in to everyone (corte-accounts-load, 3).
  const values = [body.email, body.identifier, body.username, body.beatgalerUserId, body.installationId, body.flowId];
  const value = values.map(normalized).find(Boolean);
  // X139: a field that is not text, when none is, shares one key: its attempts count there and by IP.
  if (!value && values.some(item => item != null && item !== '' && typeof item !== 'string')) return 'invalid-input';
  return value ? `input:${value}` : '';
}

// By signup and address. Whoever starts it again (N5) gets the same ID, and could otherwise use up the owner's limit.
// Code guessing is also limited by email (identity-signups.js, EMAIL_FAILURES).
function signupTarget(req) {
  try {
    const { signupId } = req.accountInput ?? signupInput(req);
    return signupId ? `signup:${normalized(signupId)}|ip:${requestIp(req)}` : '';
  } catch {
    return '';
  }
}

// Who these routes write to, or ''. It reads the email as their handlers do, which also accept other types: otherwise
// those would escape the quota. If it throws here, it also throws there, before sending anything.
function quotaEmail(route, req, runtime) {
  const body = req.accountInput ?? req.body ?? {};
  try {
    if (route === '/auth/password/reset/request') return String(body.email || body.identifier || '').trim().toLowerCase();
    // N5: replacing someone else's pending signup sends a new message to the same address.
    if (route === '/auth/register') return typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const anonymous = !targetIdentity(req, runtime).startsWith('user:');
    return route === '/auth/email/verification/request' && anonymous ? String(body.email || '').trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

function routeTarget(route, req, runtime) {
  if (SIGNUP_ROUTES.has(route)) return signupTarget(req);
  const target = targetIdentity(req, runtime);
  return target.startsWith('input:') && ANONYMOUS_EMAIL_ROUTES.has(route) ? `${target}|ip:${requestIp(req)}` : target;
}

function createDurableRateLimitStore(pool, { now = () => Date.now() } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new Error('Durable auth abuse controls require PostgreSQL.');

  async function consume(scope, key, limit, windowMs) {
    const keyHash = opaque(key);
    const result = await pool.query(`
      INSERT INTO auth_rate_limit_buckets(scope,key_hash,window_started_at,request_count,expires_at,updated_at)
      VALUES($1,$2,now(),1,now() + ($3::bigint * interval '1 millisecond'),now())
      ON CONFLICT(scope,key_hash) DO UPDATE SET
        window_started_at = CASE
          WHEN auth_rate_limit_buckets.window_started_at <= now() - ($3::bigint * interval '1 millisecond') THEN now()
          ELSE auth_rate_limit_buckets.window_started_at
        END,
        request_count = CASE
          WHEN auth_rate_limit_buckets.window_started_at <= now() - ($3::bigint * interval '1 millisecond') THEN 1
          ELSE auth_rate_limit_buckets.request_count + 1
        END,
        expires_at = CASE
          WHEN auth_rate_limit_buckets.window_started_at <= now() - ($3::bigint * interval '1 millisecond') THEN now() + ($3::bigint * interval '1 millisecond')
          ELSE auth_rate_limit_buckets.window_started_at + ($3::bigint * interval '1 millisecond')
        END,
        updated_at = now()
      RETURNING request_count,window_started_at,expires_at
    `, [String(scope), keyHash, Number(windowMs)]);
    const row = result.rows[0];
    const count = Number(row?.request_count || 0);
    const retryAt = new Date(row?.expires_at || now() + windowMs).getTime();
    return {
      allowed: count <= Number(limit),
      count,
      remaining: Math.max(0, Number(limit) - count),
      retryAfterMs: Math.max(1000, retryAt - now()),
    };
  }

  async function cleanupExpired() {
    await pool.query('DELETE FROM auth_rate_limit_buckets WHERE expires_at < now() - interval \'1 hour\'');
  }

  return { consume, cleanupExpired };
}

function createDurableAuthAbuseControls({ pool, runtime = null, env = requiredEnv(), now = () => Date.now(),
  store = createDurableRateLimitStore(pool, { now }) } = {}) {
  let cleanupCounter = 0;

  async function stage(routePath, req, res, next, check) {
    const policy = routePolicy(routePath, env);
    let blocked = null;
    try {
      // In order, and only while allowed: a rejected request must not use up the limits that others share (N4).
      blocked = await check(routePath, req, policy);
      cleanupCounter += 1;
      if (cleanupCounter % 500 === 0) void store.cleanupExpired().catch(error => recordError('auth-limits', error));
    } catch (error) {
      recordError('auth-limits', error);
      return res.status(503).json({ error: 'Authentication service is temporarily unavailable.', code: 'AUTH_RATE_LIMIT_STORE_UNAVAILABLE' });
    }
    if (blocked) {
      res.setHeader?.('Retry-After', String(Math.max(1, Math.ceil(blocked.retryAfterMs / 1000))));
      return res.status(429).json({ error: 'Too many authentication attempts. Please retry later.', code: 'AUTH_RATE_LIMITED' });
    }
    return next();
  }

  async function blockedIp(routePath, req, policy) {
    const ip = await store.consume(`${routePath}:ip`, `ip:${requestIp(req)}`, policy.ipMax, policy.windowMs);
    return ip.allowed ? null : ip;
  }

  async function blockedTarget(routePath, req, policy) {
    const target = routeTarget(routePath, req, runtime);
    if (target) {
      const result = await store.consume(`${routePath}:target`, target, policy.targetMax, policy.windowMs);
      if (!result.allowed) return result;
    }
    const email = quotaEmail(routePath, req, runtime);
    if (email) {
      const quota = await store.consume(`${routePath}:email`, email, policy.targetMax, policy.windowMs);
      if (!quota.allowed) {
        req.beatgalerEmailQuotaUsedUp = true;
        return null;
      }
    }
    if (!policy.globalMax) return null;
    const total = await store.consume('auth-email-send:global', 'global', policy.globalMax, policy.globalWindowMs);
    return total.allowed ? null : total;
  }

  const ip = (path, req, res, next) => stage(path, req, res, next, blockedIp);
  const target = (path, req, res, next) => stage(path, req, res, next, blockedTarget);
  return { ip, target };
}

// R1 (X80-C corte): at most `max` requests of one target (the key of its quota: account, email or signup) go past this
// stage at once; the others wait here, in memory and without a PostgreSQL client, up to `queueMs` and then get 503.
// One account whose rows are locked or whose connections hang then holds at most `max` clients of the pool, and the
// rest of the accounts keep theirs (corte-accounts-load.integration.cjs, 2a-2c).
function withTargetConcurrency(controls, { runtime = null, max = 3, queueMs = 2000, queueMax = 64 } = {}) {
  const lanes = new Map();
  function busy(res) {
    res.setHeader?.('Retry-After', '1');
    return res.status(503).json({ error: 'This account is busy. Please retry.', code: 'ACCOUNT_BUSY' });
  }
  function leave(key, lane) {
    const waiter = lane.waiting.shift();
    if (waiter) return waiter.admit();
    lane.active -= 1;
    if (lane.active === 0 && lanes.get(key) === lane) lanes.delete(key);
  }
  function target(path, req, res, next) {
    const key = routeTarget(String(path || ''), req, runtime);
    if (!key) return controls.target(path, req, res, next);
    let lane = lanes.get(key);
    if (!lane) lanes.set(key, lane = { active: 0, waiting: [] });
    const enter = () => {
      let left = false;
      const release = () => {
        if (left) return;
        left = true;
        leave(key, lane);
      };
      res.once('finish', release);
      res.once('close', release);
      return controls.target(path, req, res, next);
    };
    if (lane.active < max) {
      lane.active += 1;
      return enter();
    }
    if (lane.waiting.length >= queueMax) return busy(res);
    const waiter = {};
    const drop = () => {
      const index = lane.waiting.indexOf(waiter);
      if (index < 0) return false;
      lane.waiting.splice(index, 1);
      clearTimeout(waiter.timer);
      return true;
    };
    waiter.timer = setTimeout(() => { if (drop()) busy(res); }, queueMs);
    // The slot passes from the request that left to this one: `active` does not change.
    waiter.admit = () => {
      clearTimeout(waiter.timer);
      void Promise.resolve(enter()).catch(error => next(error));
    };
    res.once('close', drop);
    lane.waiting.push(waiter);
    return undefined;
  }
  return Object.freeze({ ...controls, target, inFlight: key => lanes.get(key)?.active ?? 0 });
}

module.exports = {
  normalized,
  opaque,
  requestIp,
  targetIdentity,
  createDurableAuthAbuseControls,
  createDurableRateLimitStore,
  withTargetConcurrency,
};
