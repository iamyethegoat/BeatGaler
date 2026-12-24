'use strict';

const { PersistentCheckoutError } = require('./billing-checkout-persistent');

function checkoutError(res, error) {
  if (error instanceof PersistentCheckoutError && error.code === 'SESSION_INVALID') {
    return res.status(401).json({ error: 'Session expired. Sign in again.' });
  }
  if (!(error instanceof PersistentCheckoutError)) {
    return res.status(503).json({ error: 'Checkout is unavailable.', code: 'BILLING_CHECKOUT_UNAVAILABLE' });
  }
  const code = error.code;
  // An offer that is not on sale here (unknown, switched off, or a yearly one without its Polar product) is the caller's error.
  const status = code === 'BILLING_CHECKOUT_INVALID_REQUEST' || code === 'BILLING_OFFER_UNKNOWN' ||
    code === 'BILLING_OFFER_DISABLED' || code === 'BILLING_OFFER_PROVIDER_UNCONFIGURED' ? 400
    : code === 'BILLING_CHECKOUT_REQUEST_CONFLICT' || code === 'BILLING_CHECKOUT_AMBIGUOUS' ||
      code === 'BILLING_CHECKOUT_UNRESOLVED_EXISTS' || code === 'BILLING_CHECKOUT_PAYMENT_PROCESSING' ||
      code === 'BILLING_CHECKOUT_EXPIRED' || code === 'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED' ||
      code === 'BILLING_CHECKOUT_CUSTOMER_OWNERSHIP_MISMATCH' || code === 'BILLING_OFFER_PRICE_CHANGED' ? 409 : 503;
  const details = error.details && typeof error.details === 'object'
    ? { requestId: error.details.requestId, state: error.details.state,
      offerId: error.details.offerId, expiresAt: error.details.expiresAt } : {};
  return res.status(status).json({ error: error.message, code, ...details });
}

// E5 §8: `getActor(req)` is the session that session-security resolved ({ userId, sessionHash }); the service admits it
// in PostgreSQL before Polar and before delivering the URL. Without an actor nothing is created.
function createCheckoutHandlers({ getUser, getActor, currentCheckout }) {
  if (typeof getActor !== 'function') throw new TypeError('Checkout requires the request actor.');
  async function create(req, res) {
    const user = getUser(req);
    const actor = getActor(req);
    if (!user || !actor || actor.userId !== String(user.id)) {
      return res.status(401).json({ error: 'Session expired. Sign in again.' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['offerId', 'requestId', 'amountMinor'].includes(key)) ||
        typeof body.offerId !== 'string' || typeof body.requestId !== 'string' ||
        (body.amountMinor !== undefined && !Number.isSafeInteger(body.amountMinor))) {
      return res.status(400).json({ error: 'Only offerId, requestId and amountMinor are accepted.', code: 'BILLING_CHECKOUT_INVALID_REQUEST' });
    }
    const runtime = currentCheckout();
    if (!runtime) return res.status(503).json({ error: 'Checkout is unavailable.', code: 'BILLING_CHECKOUT_UNAVAILABLE' });
    try {
      const result = await runtime.service.createSession({
        actor, request: body, ...runtime.callbackUrls,
      });
      return res.json({ ok: true, checkout: result });
    } catch (error) { return checkoutError(res, error); }
  }

  async function get(req, res) {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    const runtime = currentCheckout();
    if (!runtime) return res.status(503).json({ error: 'Checkout is unavailable.', code: 'BILLING_CHECKOUT_UNAVAILABLE' });
    try {
      const checkout = await runtime.service.getRequest({ userId: user.id, requestId: req.params.requestId });
      return checkout ? res.json({ ok: true, checkout }) : res.status(404).json({ error: 'Checkout not found.' });
    } catch (error) { return checkoutError(res, error); }
  }

  return Object.freeze({ create, get });
}

module.exports = { createCheckoutHandlers };
