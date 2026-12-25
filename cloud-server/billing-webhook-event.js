'use strict';

// A verified provider event reduced to what the inbox stores: its identity, the provider ids it names and the few fields that
// matter. Also the errors of the inbox. Nothing here touches the database.

const crypto = require('crypto');
const { optionalText, textRequirer, normalizeHeaders, safeErrorCode } = require('./billing-safe-log');

class DurableWebhookError extends Error {
  constructor(message, code = 'WEBHOOK_DURABLE_FAILED', details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DurableWebhookError';
    this.code = code;
    this.details = details;
    if (cause && this.cause == null) this.cause = cause;
  }
}

class DurableWebhookSignatureError extends DurableWebhookError {
  constructor(message = 'Webhook verification failed.', cause = null) {
    super(message, 'WEBHOOK_INVALID_SIGNATURE', null, cause);
    this.name = 'DurableWebhookSignatureError';
  }
}

class DurableWebhookIdentityError extends DurableWebhookError {
  constructor(message = 'Webhook event identity collision.', details = null) {
    super(message, 'WEBHOOK_IDENTITY_COLLISION', details);
    this.name = 'DurableWebhookIdentityError';
  }
}

class DurableWebhookBindingError extends DurableWebhookError {
  constructor(message = 'Trusted billing bindings disagree.', details = null) {
    super(message, 'WEBHOOK_BINDING_CONFLICT', details);
    this.name = 'DurableWebhookBindingError';
  }
}

class DurableWebhookProcessingError extends DurableWebhookError {
  constructor(message = 'Durable webhook processing failed.', code = 'WEBHOOK_PROCESSING_FAILED', cause = null) {
    super(message, code, null, cause);
    this.name = 'DurableWebhookProcessingError';
  }
}

const requiredText = textRequirer(message => new DurableWebhookError(message, 'WEBHOOK_INVALID_EVENT'));

function pickFirst(...values) {
  for (const value of values) {
    const text = optionalText(value);
    if (text) return text;
  }
  return null;
}

function requireRawBody(rawBody, maxBytes) {
  if (!Buffer.isBuffer(rawBody)) {
    throw new DurableWebhookSignatureError('Webhook raw body Buffer is required.');
  }
  if (rawBody.length > maxBytes) {
    throw new DurableWebhookError('Webhook body exceeds the configured limit.', 'WEBHOOK_BODY_TOO_LARGE');
  }
  return rawBody;
}

function rawBodyDigest(rawBody) {
  return crypto.createHash('sha256').update(rawBody).digest('hex');
}

function normalizeTimestamp(value) {
  const date = value instanceof Date ? value : new Date(String(value == null ? '' : value));
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds)) {
    throw new DurableWebhookError('Verified webhook timestamp is invalid.', 'WEBHOOK_INVALID_EVENT');
  }
  return Object.freeze({ iso: date.toISOString(), milliseconds });
}

function pickBeatGalerMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const allowed = [
    'beatgaler_user_id',
    'beatgaler_offer_id',
    'beatgaler_plan_id',
    'beatgaler_provider_product_id',
    'beatgaler_provider_price_id',
  ];
  const selected = {};
  for (const key of allowed) {
    if (value[key] != null) selected[key] = String(value[key]);
  }
  return Object.keys(selected).length ? selected : null;
}

function minimalValidatedData(data) {
  const keys = [
    'id', 'status', 'customer_id', 'subscription_id', 'checkout_id', 'order_id', 'payment_id', 'refund_id',
    'external_id', 'product_id', 'product_price_id', 'price_id', 'currency', 'amount', 'amount_minor',
    'refunded_amount', 'refunded_amount_minor', 'current_period_start', 'current_period_end',
    'cancel_at_period_end', 'canceled_at', 'ends_at', 'ended_at', 'billing_reason',
  ];
  const selected = {};
  for (const key of keys) {
    if (data[key] !== undefined) selected[key] = data[key];
  }
  const metadata = pickBeatGalerMetadata(data.metadata);
  if (metadata) selected.metadata = metadata;
  return selected;
}

function normalizeVerifiedEvent({ verified, headers, provider, environment }) {
  if (!verified || typeof verified !== 'object') {
    throw new DurableWebhookError('Verifier returned no webhook event.', 'WEBHOOK_INVALID_EVENT');
  }
  const normalizedHeaders = normalizeHeaders(headers, message => new DurableWebhookError(message, 'WEBHOOK_INVALID_HEADERS'));
  const eventId = requiredText(normalizedHeaders['webhook-id'], 'webhook-id', /^[A-Za-z0-9._:-]{1,256}$/);
  requiredText(normalizedHeaders['webhook-timestamp'], 'webhook-timestamp');
  requiredText(normalizedHeaders['webhook-signature'], 'webhook-signature');

  const eventType = requiredText(verified.type, 'webhook type', /^[A-Za-z0-9_.:-]{1,160}$/);
  const timestamp = normalizeTimestamp(verified.timestamp);
  const data = verified.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DurableWebhookError('Verified webhook data must be an object.', 'WEBHOOK_INVALID_EVENT');
  }
  const subjectId = requiredText(data.id, 'webhook data.id');
  const providerCustomerId = pickFirst(
    data.customer_id,
    data.customerId,
    data.customer?.id,
    eventType.startsWith('customer.') ? data.id : null,
  );
  const providerSubscriptionId = pickFirst(
    data.subscription_id,
    data.subscriptionId,
    data.subscription?.id,
    eventType.startsWith('subscription.') ? data.id : null,
  );
  const providerCheckoutId = pickFirst(
    data.checkout_id,
    data.checkoutId,
    data.checkout?.id,
    eventType.startsWith('checkout.') ? data.id : null,
  );

  return Object.freeze({
    eventId,
    eventType,
    subjectId,
    providerCreatedAt: timestamp.milliseconds,
    provider: requiredText(provider, 'provider'),
    environment: requiredText(environment, 'provider environment'),
    providerCustomerId,
    providerSubscriptionId,
    providerCheckoutId,
    validatedPayload: Object.freeze({
      type: eventType,
      timestamp: timestamp.iso,
      data: Object.freeze(minimalValidatedData(data)),
    }),
  });
}

const webhookErrorCode = error => safeErrorCode(error, 'WEBHOOK_PROCESSING_FAILED');

function redactedErrorMessage(error) {
  const code = webhookErrorCode(error);
  if (code === 'WEBHOOK_BINDING_CONFLICT') return 'trusted billing bindings disagree';
  if (code === 'WEBHOOK_PROCESSING_LOCK_TIMEOUT') return 'processing lock unavailable';
  if (code === 'WEBHOOK_LEASE_LOST') return 'processing lease lost';
  return 'webhook processing failed';
}

module.exports = {
  DurableWebhookError,
  DurableWebhookSignatureError,
  DurableWebhookIdentityError,
  DurableWebhookBindingError,
  DurableWebhookProcessingError,
  requiredText,
  requireRawBody,
  rawBodyDigest,
  normalizeVerifiedEvent,
  webhookErrorCode,
  redactedErrorMessage,
};
