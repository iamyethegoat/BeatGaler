'use strict';

// The Web origins (outside production, also localhost). CORS and the public share API use this same rule.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const ALLOWED_HEADERS = ['Content-Type', 'Authorization', 'Idempotency-Key', 'If-Match', 'If-None-Match', 'X-Catalog-Era',
  'X-Catalog-Epoch', 'X-BeatGaler-Installation-Id', 'X-BeatGaler-CSRF', 'X-BeatGaler-Share'].join(', ');

function createWebCors(env) {
  const allowed = new Set(String(env.BEATGALER_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean));
  const isAllowedOrigin = origin => allowed.has(origin) || (env.NODE_ENV !== "production" && LOCAL_ORIGIN.test(origin));
  function webCors(req, res, next) {
    const origin = String(req.headers.origin || "");
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  }
  return { isAllowedOrigin, webCors };
}

module.exports = { createWebCors };
