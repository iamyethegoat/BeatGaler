'use strict';

// What a Polar order or subscription says, in BeatGaler's terms: its offer, the period it covers and what was paid or
// refunded. Pure: no SQL and no calls. Used when an event is applied (billing-lifecycle.js) and when it is reconciled.

const { optionalText, textRequirer } = require('./billing-safe-log');

class BillingLifecycleError extends Error {
  constructor(message, code = 'BILLING_LIFECYCLE_FAILED', details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'BillingLifecycleError';
    this.code = code;
    this.details = details;
    if (cause && this.cause == null) this.cause = cause;
  }
}

const requiredText = textRequirer(message => new BillingLifecycleError(message, 'BILLING_LIFECYCLE_INVALID_INPUT'));

function integerMinor(value, label, { defaultValue = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (defaultValue !== null) return defaultValue;
    throw new BillingLifecycleError(`${label} is required.`, 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new BillingLifecycleError(`${label} must be a non-negative integer.`, 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
  }
  return number;
}

function isoTime(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new BillingLifecycleError(`${label} is required.`, 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
    return null;
  }
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) {
    throw new BillingLifecycleError(`${label} must be a valid timestamp.`, 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
  }
  return date.toISOString();
}

function normalizeProviderStatus(status) {
  const value = String(status || '').trim().toLowerCase();
  if (['inactive','trialing','active','past_due','canceled','unpaid','incomplete','incomplete_expired','paused'].includes(value)) {
    return value;
  }
  if (value === 'revoked') return 'canceled';
  return 'inactive';
}

function providerIds(record) {
  const priceId = optionalText(record?.product_price_id)
    || optionalText(record?.price_id)
    || optionalText(record?.prices?.[0]?.id)
    || optionalText(record?.items?.find(item => item?.product_price_id)?.product_price_id);
  return {
    productId: optionalText(record?.product_id) || optionalText(record?.product?.id),
    priceId,
  };
}

function mappedOffers(catalog) {
  return Object.values(catalog?.offers || {}).filter(offer => offer?.providerMapping);
}

function resolveOffer(catalog, record, label = 'provider object') {
  const ids = providerIds(record);
  const candidates = mappedOffers(catalog).filter(offer => {
    const mapping = offer.providerMapping;
    if (ids.productId && mapping.productId !== ids.productId) return false;
    // A provider-priced (yearly) offer has no fixed price: its product names it, whatever price the subscriber is on.
    if (ids.priceId && mapping.priceId && mapping.priceId !== ids.priceId) return false;
    return Boolean(ids.productId || ids.priceId);
  });
  if (candidates.length !== 1) {
    throw new BillingLifecycleError(
      `${label} does not map to exactly one BeatGaler offer.`,
      'BILLING_LIFECYCLE_OFFER_MAPPING_AMBIGUOUS',
      { productId: ids.productId, priceId: ids.priceId },
    );
  }
  return candidates[0];
}

function resolveOfferByProduct(catalog, productId, label = 'provider product') {
  const id = requiredText(productId, label);
  const candidates = mappedOffers(catalog).filter(offer => offer.providerMapping.productId === id);
  if (candidates.length !== 1) {
    throw new BillingLifecycleError(
      `${label} does not map to exactly one BeatGaler offer.`,
      'BILLING_LIFECYCLE_OFFER_MAPPING_AMBIGUOUS',
      { productId: id },
    );
  }
  return candidates[0];
}

function currentOrderPeriod(order, subscription = null) {
  const ids = providerIds(order);
  const matching = Array.isArray(order?.items)
    ? order.items.find(item => {
        if (!item?.start_timestamp || !item?.end_timestamp) return false;
        if (ids.priceId && item.product_price_id && String(item.product_price_id) !== ids.priceId) return false;
        return true;
      })
    : null;
  const periodStart = isoTime(
    matching?.start_timestamp ?? subscription?.current_period_start,
    'order period start',
  );
  const periodEnd = isoTime(
    matching?.end_timestamp ?? subscription?.current_period_end,
    'order period end',
  );
  if (periodStart && periodEnd && new Date(periodEnd) <= new Date(periodStart)) {
    throw new BillingLifecycleError('Order coverage period is invalid.', 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
  }
  return { periodStart, periodEnd };
}

function orderProjection(order) {
  const amountMinor = integerMinor(
    order?.net_amount ?? order?.amount ?? order?.subtotal_amount ?? order?.total_amount,
    'order amount',
    { defaultValue: 0 },
  );
  const refundedAmountMinor = integerMinor(order?.refunded_amount, 'order refunded amount', { defaultValue: 0 });
  const providerStatus = String(order?.status || '').trim().toLowerCase();
  const fullRefund = refundedAmountMinor > 0
    && (providerStatus === 'refunded' || (amountMinor > 0 && refundedAmountMinor >= amountMinor));
  let status = 'pending';
  if (fullRefund) status = 'refunded';
  else if (refundedAmountMinor > 0) status = 'partially_refunded';
  else if (order?.paid === true || providerStatus === 'paid') status = 'succeeded';
  else if (['void','canceled','cancelled'].includes(providerStatus)) status = 'void';
  else if (['failed','uncollectible'].includes(providerStatus)) status = 'failed';

  return {
    status,
    amountMinor,
    refundedAmountMinor,
    fullRefund,
    currency: String(order?.currency || '').trim().toLowerCase(),
  };
}

/** When the event that carries this record happened (or, in a reconciliation, when the record last changed). */
function eventTime(context) {
  return isoTime(context?.event?.validatedPayload?.timestamp, 'webhook timestamp', { required: true });
}

/** The plan this subscription moves to later, if any: { nextPlanId, nextInterval, nextPlanEffectiveAt }, all null without one. */
function pendingPlanFromSubscription(catalog, subscription, currentRow, currentOffer) {
  if (subscription?.pending_update?.product_id) {
    const pendingOffer = resolveOfferByProduct(catalog, subscription.pending_update.product_id, 'pending subscription product');
    return {
      nextPlanId: pendingOffer.planId,
      nextInterval: pendingOffer.interval,
      nextPlanEffectiveAt: isoTime(subscription.pending_update.applies_at, 'pending update applies_at', { required: true }),
    };
  }

  if (
    currentRow?.plan_id
    && currentRow.plan_id !== 'free'
    && currentOffer?.planId
    && currentOffer.planId !== currentRow.plan_id
    && currentRow.paid_through
  ) {
    return {
      nextPlanId: currentOffer.planId,
      nextInterval: currentOffer.interval,
      nextPlanEffectiveAt: isoTime(subscription?.current_period_start, 'subscription current period start'),
    };
  }

  if (normalizeProviderStatus(subscription?.status) === 'past_due' && currentRow?.next_plan_id) {
    return {
      nextPlanId: currentRow.next_plan_id,
      nextInterval: currentRow.next_interval,
      nextPlanEffectiveAt: currentRow.next_plan_effective_at
        ? new Date(currentRow.next_plan_effective_at).toISOString()
        : null,
    };
  }

  return { nextPlanId: null, nextInterval: null, nextPlanEffectiveAt: null };
}

module.exports = {
  BillingLifecycleError,
  requiredText,
  isoTime,
  normalizeProviderStatus,
  providerIds,
  resolveOffer,
  resolveOfferByProduct,
  currentOrderPeriod,
  orderProjection,
  eventTime,
  pendingPlanFromSubscription,
};
