'use strict';

// What a plan purchase asks for and what is answered: addresses, the fingerprint that recognizes the same request, the errors,
// and what a refusal from Polar means. Nothing here touches the database.

const crypto = require('crypto');
const { textRequirer } = require('./billing-safe-log');

class PersistentCheckoutError extends Error {
  constructor(message, code = 'BILLING_CHECKOUT_FAILED', details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PersistentCheckoutError';
    this.code = code;
    this.details = details;
    if (cause && this.cause == null) this.cause = cause;
  }
}

const requiredText = textRequirer(message => new PersistentCheckoutError(message, 'BILLING_CHECKOUT_INVALID_REQUEST'));

function normalizeCallbackUrl(value, label, allowedOrigins) {
  let url;
  try {
    url = new URL(requiredText(value, label));
  } catch (error) {
    if (error instanceof PersistentCheckoutError) throw error;
    throw new PersistentCheckoutError(`${label} must be an absolute URL.`, 'BILLING_CHECKOUT_CALLBACK_INVALID');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new PersistentCheckoutError(`${label} is not allowed.`, 'BILLING_CHECKOUT_CALLBACK_INVALID');
  }
  if (!allowedOrigins.has(url.origin)) {
    throw new PersistentCheckoutError(`${label} origin is not allowed.`, 'BILLING_CHECKOUT_CALLBACK_NOT_ALLOWED');
  }
  url.hash = '';
  return url.toString();
}

function normalizeProviderCheckoutUrl(value) {
  let url;
  try {
    url = new URL(requiredText(value, 'provider checkout url'));
  } catch (error) {
    if (error instanceof PersistentCheckoutError) throw error;
    throw new PersistentCheckoutError(
      'Provider checkout URL is invalid.',
      'BILLING_CHECKOUT_PROVIDER_RESPONSE_INVALID',
    );
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new PersistentCheckoutError(
      'Provider checkout URL is invalid.',
      'BILLING_CHECKOUT_PROVIDER_RESPONSE_INVALID',
    );
  }
  url.hash = '';
  return url.toString();
}

// `amountMinor` is the price the buyer saw: a request reused after the price changed is a different request.
function checkoutRequestHash({ offerId, amountMinor = null, successUrl, returnUrl }) {
  const payload = JSON.stringify({
    offerId: requiredText(offerId, 'offerId', /^[a-z0-9_]+$/),
    ...(amountMinor == null ? {} : { amountMinor }),
    successUrl: requiredText(successUrl, 'successUrl'),
    returnUrl: requiredText(returnUrl, 'returnUrl'),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function safeProviderErrorCode(error) {
  const code = String(error?.code || 'BILLING_CHECKOUT_PROVIDER_FAILED').trim();
  return /^[A-Z0-9_:-]{1,128}$/.test(code) ? code : 'BILLING_CHECKOUT_PROVIDER_FAILED';
}

// What to tell the buyer when Polar answered with a refusal (4xx): nothing was created. Null for anything else (an outage, a
// timeout or a 5xx never says whether it was).
function providerRejection(error) {
  const { statusCode, error: body } = error?.cause ?? {};
  if (!(statusCode >= 400 && statusCode < 500)) return null;
  if (statusCode === 429) return 'BILLING_CHECKOUT_RATE_LIMITED';
  const fields = Array.isArray(body?.detail) ? body.detail : [];
  return fields.some(item => item?.loc?.includes?.('customer_email')) ? 'BILLING_CHECKOUT_EMAIL_REJECTED' : 'BILLING_CHECKOUT_PROVIDER_REJECTED';
}

function providerFailureCouldHaveCreatedCheckout(error) {
  if (providerRejection(error)) return false;
  const code = safeProviderErrorCode(error);
  if (code === 'POLAR_SANDBOX_PRODUCT_GET_FAILED') return false;
  if (code === 'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH') return false;
  if (code === 'BILLING_OFFER_UNKNOWN') return false;
  if (code === 'BILLING_OFFER_DISABLED') return false;
  if (code === 'BILLING_OFFER_PROVIDER_UNCONFIGURED') return false;
  if (code === 'BILLING_OFFER_PRICE_CHANGED') return false;
  if (code === 'BILLING_OFFER_PRICE_UNKNOWN') return false;
  if (code === 'POLAR_SANDBOX_CONFIG_INVALID') return false;
  return true;
}

function publicRow(row, { recovered = false } = {}) {
  return Object.freeze({
    requestId: row.request_id,
    state: row.state,
    offerId: row.offer_id,
    checkoutId: row.provider_checkout_id || null,
    url: row.checkout_url || null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    recovered,
    entitlementGranted: false,
  });
}

module.exports = {
  PersistentCheckoutError,
  requiredText,
  normalizeCallbackUrl,
  normalizeProviderCheckoutUrl,
  checkoutRequestHash,
  safeProviderErrorCode,
  providerRejection,
  providerFailureCouldHaveCreatedCheckout,
  publicRow,
};
