'use strict';
// Ola 7 · HTTP de la tienda (contrato: docs/plans/tienda/CONTRATO.md). Solo pegamento sobre store.js, delivery.js y webhooks.js.
// Dos routers, los dos apagados con BEATGALER_STORE_ENABLED (services.store null → toda ruta responde 404):
//  - público (createStorePublicRouter), montado ANTES del resolutor de sesión, como /share/v1: sin cookie ni CSRF, siempre POST con JSON y
//    X-BeatGaler-Share: 1, Origin de la Web, parser propio de 16 KiB. Lleva también los avisos de Stripe Connect y de PayPal, que leen el cuerpo crudo.
//  - con sesión (createStoreRouter): /store/v1, la misma sesión y CSRF que /catalog/v1.
// El enlace de un pedido solo viaja en el cuerpo: nunca en la ruta ni en un log.

const crypto = require('crypto');
const express = require('express');
const { CatalogAuthorityError } = require('../catalog/authority');
const { PaymentError } = require('./payment-error');
const { MAX_BODY_BYTES } = require('./webhooks');

const STORE_PREFIX = '/store/v1';
const PUBLIC_PREFIX = `${STORE_PREFIX}/public`;
const WEBHOOK_PATH = '/webhooks/stripe-connect';
const PAYPAL_WEBHOOK_PATH = '/webhooks/paypal';
const BODY_LIMIT_BYTES = 16 * 1024;
const NOT_FOUND = Object.freeze({ error: 'Not found', code: 'NOT_FOUND', detail: {} });

const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
function respondError(res, error, log) {
  if (!(error instanceof CatalogAuthorityError)) {
    log(`[store] unexpected error code=${String((error && (error.code || error.name)) || 'ERROR').slice(0, 40)}`);
    return res.status(500).json({ error: 'store request failed', code: 'STORE_INTERNAL_ERROR', detail: {} });
  }
  if (error.status === 404) return res.status(404).json(NOT_FOUND);
  const retryMs = Number(error.detail?.retryAfterMs);
  if (error.status === 429 && retryMs > 0) res.setHeader('Retry-After', String(Math.ceil(retryMs / 1000)));
  return res.status(error.status).json({ error: error.message, code: error.code, detail: error.detail || {} });
}
function sameHost(origin, host) {
  try { return Boolean(host) && new URL(origin).host === host; } catch { return false; }
}

// services: { store, delivery, webhooks, sessions } o null. sessions: share-public.sessionsFor(pedido → puerta) o null sin Direct B.
function createStorePublicRouter({ services = null, isAllowedOrigin = () => false, log = () => {} } = {}) {
  const router = express.Router();
  if (!services) {
    router.use([PUBLIC_PREFIX, WEBHOOK_PATH, PAYPAL_WEBHOOK_PATH], (_req, res) => res.status(404).json(NOT_FOUND));
    return router;
  }
  const { store, delivery, webhooks, paypal, taxes, sessions } = services;
  // El origen de una petición sin cuenta, para sus cupos: un HMAC de la IP con una clave que solo vive en este proceso.
  const originSecret = crypto.randomBytes(32);
  const originKeyOf = (req) => crypto.createHmac('sha256', originSecret).update(String(req.ip ?? '')).digest('hex');

  // Avisos: 2xx solo con el evento guardado; el proveedor reintenta lo demás. El efecto se aplica después (bandeja), sin hacerlo esperar.
  const hook = (receive) => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const r = await receive(req);
      if (r.handled && !r.duplicate) webhooks.drain().catch(() => {});
      return res.status(200).json({ received: true });
    } catch (error) {
      if (error instanceof PaymentError && !error.retryable) return res.status(error.status === 413 ? 413 : 400).json({ error: 'webhook rejected', code: 'WEBHOOK_REJECTED', detail: {} });
      if (error && error.code === 'RATE_LIMITED') return res.status(429).json({ error: 'too many requests', code: 'RATE_LIMITED', detail: {} });
      if (error && error.code === 'WEBHOOK_UNAVAILABLE') return res.status(503).json({ error: 'webhooks are not configured', code: 'WEBHOOK_UNAVAILABLE', detail: {} });
      log(`[store] webhook receive failed code=${String((error && (error.code || error.name)) || 'ERROR').slice(0, 40)}`);
      return res.status(500).json({ error: 'webhook failed', code: 'STORE_INTERNAL_ERROR', detail: {} });
    }
  };
  const raw = express.raw({ type: () => true, limit: MAX_BODY_BYTES });
  router.post(WEBHOOK_PATH, raw, hook((req) => webhooks.receive({ rawBody: req.body, signatureHeader: req.get('stripe-signature') })));
  if (paypal) router.post(PAYPAL_WEBHOOK_PATH, raw, hook((req) => webhooks.receivePaypal({ rawBody: req.body, headers: req.headers, originKey: originKeyOf(req) })));
  else router.use(PAYPAL_WEBHOOK_PATH, (_req, res) => res.status(404).json(NOT_FOUND));
  router.use([WEBHOOK_PATH, PAYPAL_WEBHOOK_PATH], (error, _req, res, _next) => res.status(error && error.type === 'entity.too.large' ? 413 : 400).json({ error: 'webhook rejected', code: 'WEBHOOK_REJECTED', detail: {} }));

  router.use(PUBLIC_PREFIX, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'POST') return res.status(404).json(NOT_FOUND);
    const origin = req.get('origin');
    if (origin !== undefined && !isAllowedOrigin(origin) && !sameHost(origin, req.get('host'))) return res.status(403).json({ error: 'origin is not allowed', code: 'ORIGIN_FORBIDDEN', detail: {} });
    if (req.get('x-beatgaler-share') !== '1' || !/^application\/json\s*(;|$)/i.test(req.get('content-type') || '')) {
      return res.status(400).json({ error: 'store requests need JSON and the X-BeatGaler-Share header', code: 'INPUT_INVALID', detail: { reason: 'SHARE_HEADERS' } });
    }
    return next();
  }, express.json({ limit: BODY_LIMIT_BYTES, type: () => true, strict: true }));

  const handle = (fn) => async (req, res) => {
    try {
      res.status(200).json(await fn(bodyOf(req), originKeyOf(req), req));
    } catch (error) {
      if (!res.headersSent) respondError(res, error, log);
    }
  };
  const session = (operation) => (b, _key, req) => {
    if (!sessions) throw new CatalogAuthorityError('CATALOG_UNAVAILABLE', 503, 'downloads are unavailable', { reason: 'DIRECT' });
    return sessions[operation]({ ...b, ip: req.ip });
  };
  // Pagar en la página del pedido (compra con impuesto, Stripe): dar una tarjeta, o seguir tras confirmar con el banco y ver cómo va.
  const paying = (limit, run) => async (b, key) => {
    if (!taxes) throw new CatalogAuthorityError('STORE_PAYMENTS_UNAVAILABLE', 503, 'payments are not configured', {});
    return run(await delivery.orderToPay({ token: b.token, originKey: key, limit }), b);
  };
  const ops = {
    prices: (b, key) => store.prices({ handle: b.handle, beatIds: b.beatIds, limitKey: key }),
    offer: (b, key) => store.offer({ handle: b.handle, beatId: b.beatId, limitKey: key }),
    terms: (b, key) => store.termsPreview({ handle: b.handle, beatId: b.beatId, tier: b.tier, limitKey: key }),
    checkout: (b, key, req) => store.checkout({ ...checkoutInput(b), email: b.email, ip: req.ip, ua: req.get('user-agent'), limitKey: key }),
    'orders/open': async (b, key) => {
      const opened = await delivery.open({ token: b.token, originKey: key });
      if (paypal && opened.order.status === 'PENDING') paypal.nudge(opened.order.orderId); // vuelve de PayPal: se cobra ahora
      return opened;
    },
    'orders/pay': paying('pay', (orderId, b) => taxes.pay({ orderId, cardId: b.cardId })),
    'orders/pay/status': paying('payStatus', (orderId) => taxes.resume({ orderId })),
    'orders/access': (b, key, req) => delivery.access({ token: b.token, slots: b.slots, originKey: key, ip: req.ip, ua: req.get('user-agent') }),
    'orders/session': session('session'),
    'orders/session/stop': session('stop'),
    'orders/session/report': session('report'),
  };
  for (const [route, fn] of Object.entries(ops)) router.post(`${PUBLIC_PREFIX}/${route}`, handle(fn));
  router.use(PUBLIC_PREFIX, (_req, res) => res.status(404).json(NOT_FOUND));
  // Errores del parser: su mensaje puede citar el cuerpo (y el enlace): no se registra ni se responde.
  router.use(PUBLIC_PREFIX, (error, _req, res, _next) => {
    if (res.headersSent) return undefined;
    if (error && error.type === 'entity.too.large') return res.status(413).json({ error: 'store request body is too large', code: 'PAYLOAD_TOO_LARGE', detail: { max: BODY_LIMIT_BYTES } });
    return res.status(400).json({ error: 'store request body is not valid JSON', code: 'INPUT_INVALID', detail: { reason: 'BODY' } });
  });
  return router;
}

// Lo que el comprador eligió y lo que vio; el importe y los archivos los fija store.checkout, que se niega si no son los que vio.
const checkoutInput = (b) => ({ handle: b.handle, beatId: b.beatId, tier: b.tier, priceMinor: b.priceMinor, files: b.files, samples: b.samples, termsVersion: b.termsVersion, accept: b.accept, legalName: b.legalName, country: b.country, deliverNow: b.deliverNow });
const fence = (req) => ({ era: req.get('x-catalog-era'), epoch: req.get('x-catalog-epoch') });

// [method, path bajo /store/v1, (req, userId) → cuerpo]
function storeRoutes({ store, delivery }) {
  return [
    ['get', '/seller', (_req, userId) => store.sellerStatus({ userId })],
    ['post', '/seller/onboarding', (req, userId) => store.startOnboarding({ userId, country: bodyOf(req).country, legalName: bodyOf(req).legalName, accept: bodyOf(req).accept, termsVersion: bodyOf(req).termsVersion, ip: req.ip, ua: req.get('user-agent') })],
    ['post', '/seller/paypal', (_req, userId) => store.finishPaypal({ userId })],
    ['post', '/seller/refresh', (_req, userId) => store.refreshSeller({ userId })],
    ['get', '/seller/sales', (_req, userId) => store.sales({ userId })],
    ['get', '/listings', (_req, userId) => store.myListings({ userId })],
    ['get', '/beats/:beatId/listing', (req, userId) => store.getListing({ userId, beatId: req.params.beatId })],
    ['put', '/beats/:beatId/listing', (req, userId) => store.putListing({ userId, ...fence(req), beatId: req.params.beatId, tiers: bodyOf(req).tiers, includeProject: bodyOf(req).includeProject ?? false, samples: bodyOf(req).samples })],
    ['post', '/checkout', (req, userId) => store.checkout({ ...checkoutInput(bodyOf(req)), buyerUserId: userId, ip: req.ip, ua: req.get('user-agent'), limitKey: `user:${userId}` })],
    ['get', '/orders', (_req, userId) => store.myOrders({ userId })],
    ['get', '/orders/:orderId/license', (req, userId) => store.license({ userId, orderId: req.params.orderId })],
    ['post', '/orders/claim', (req, userId) => delivery.claim({ userId, ...fence(req), token: bodyOf(req).token })],
  ];
}

// services: { store, delivery } o null (bandera apagada). authenticate y getActor: los mismos del catálogo.
function createStoreRouter({ services = null, authenticate, getActor, log = () => {} } = {}) {
  if (typeof authenticate !== 'function' || typeof getActor !== 'function') throw new Error('createStoreRouter requires authenticate and getActor');
  const router = express.Router();
  router.use(STORE_PREFIX, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  if (!services) {
    router.use(STORE_PREFIX, (_req, res) => res.status(404).json(NOT_FOUND));
    return router;
  }
  const handle = (fn) => async (req, res) => {
    const user = authenticate(req, res);
    if (!user) return undefined;
    const actor = getActor(req, user);
    if (!actor || actor.userId !== String(user.id) || !/^[0-9a-f]{64}$/.test(String(actor.sessionHash))) {
      return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'UNAUTHENTICATED' });
    }
    try {
      return res.status(200).json(await fn(req, actor.userId));
    } catch (error) {
      if (!res.headersSent) respondError(res, error, log);
      return undefined;
    }
  };
  for (const [method, path, fn] of storeRoutes(services)) router[method](`${STORE_PREFIX}${path}`, handle(fn));
  router.use(STORE_PREFIX, (_req, res) => res.status(404).json(NOT_FOUND));
  return router;
}

module.exports = { BODY_LIMIT_BYTES, createStorePublicRouter, createStoreRouter };
