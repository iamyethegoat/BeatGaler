"use strict";

const { requiredEnv } = require('./runtime-env');
const { normalized, opaque, requestIp } = require('./auth-durable-abuse-controls');

const AUTH_ROUTES = new Set([
  "/auth/login",
  "/auth/register",
  "/auth/signup/verify",
  "/auth/signup/resend",
  "/auth/password/change",
]);

// Marks a field that was sent but is not text.
const INVALID = Symbol("invalid");

function createAuthAbuseControls(options = {}) {
  const env = options.env || requiredEnv();
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const windowMs = Math.max(1_000, Number(env.BEATGALER_AUTH_RATE_WINDOW_MS || 60_000));
  const ipMax = Math.max(1, Number(env.BEATGALER_AUTH_RATE_IP_MAX || 30));
  const accountMax = Math.max(1, Number(env.BEATGALER_AUTH_RATE_ACCOUNT_MAX || 12));
  const tenantMax = Math.max(1, Number(env.BEATGALER_AUTH_RATE_TENANT_MAX || 60));
  const baseDelayMs = Math.max(0, Number(env.BEATGALER_AUTH_FAILURE_DELAY_MS || 125));
  const maxDelayMs = Math.max(baseDelayMs, Number(env.BEATGALER_AUTH_FAILURE_DELAY_MAX_MS || 2_000));
  const buckets = new Map();
  const failures = new Map();

  function consume(key, limit) {
    if (!key) return { allowed: true, remaining: limit };
    const stamp = now();
    let bucket = buckets.get(key);
    if (!bucket || stamp - bucket.startedAt >= windowMs) {
      // Oldest first, so the expired ones do not pile up.
      for (const [oldKey, old] of buckets) {
        if (stamp - old.startedAt < windowMs) break;
        buckets.delete(oldKey);
      }
      bucket = { startedAt: stamp, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    return { allowed: bucket.count <= limit, remaining: Math.max(0, limit - bucket.count) };
  }

  function dimensions(req) {
    const body = req.accountInput ?? req.body ?? {};
    // The first field that is text. If none is but one was sent, it shares one key: its attempts still count (X139).
    const first = values => values.map(normalized).find(Boolean) || (values.some(value => value != null && value !== "" && typeof value !== "string") ? INVALID : "");
    const account = req.beatgalerSessionSecurity?.userId || first([body.email, body.identifier, body.username, body.beatgalerUserId]);
    const tenant = first([body.installationId, body.tenantId, body.tenant_id, body.beatgalerUserId,
      body.installationHeader, req.accountInput ? null : req.headers?.["x-beatgaler-installation-id"]]);
    // Anyone can sign up with someone else's email, so it must not be limited by email alone (N4).
    const from = /^\/auth\/register\/?$/i.test(String(req.path || "")) ? `|ip:${requestIp(req)}` : "";
    return {
      ip: `ip:${opaque(requestIp(req))}`,
      account: account === INVALID ? "account:invalid" : account ? `account:${opaque(account + from)}` : "",
      tenant: tenant === INVALID ? "tenant:invalid" : tenant ? `tenant:${opaque(tenant)}` : "",
    };
  }

  function failureKey(req) {
    const dims = dimensions(req);
    return dims.account || dims.ip;
  }

  function tooMany(res) {
    res.setHeader?.("Retry-After", String(Math.max(1, Math.ceil(windowMs / 1000))));
    return res.status(429).json({ error: "Too many authentication attempts. Please retry later." });
  }

  function ip(route, req, res, next) {
    if (!AUTH_ROUTES.has(route)) return next();
    if (!consume(`ip:${opaque(requestIp(req))}`, ipMax).allowed) return tooMany(res);
    return next();
  }

  async function target(route, req, res, next) {
    if (!AUTH_ROUTES.has(route)) return next();
    const dims = dimensions(req);
    if (![[dims.account, accountMax], [dims.tenant, tenantMax]].every(([key, limit]) => consume(key, limit).allowed)) {
      return tooMany(res);
    }

    const key = failureKey(req);
    const streak = Number(failures.get(key) || 0);
    if (streak > 0 && baseDelayMs > 0) {
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(streak - 1, 8)));
      await sleep(delay);
    }

    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      const code = Number(res.statusCode || 0);
      if (code === 401 || code === 403) failures.set(key, Math.min(16, streak + 1));
      else if (code >= 200 && code < 400) failures.delete(key);
    };
    res.once?.("finish", record);
    res.once?.("close", record);
    return next();
  }

  return { ip, target };
}

module.exports = { createAuthAbuseControls };
