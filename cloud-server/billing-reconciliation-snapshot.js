'use strict';

// The two pictures a reconciliation compares: what Polar says (its subscriptions and orders, checked and reduced) and what
// BeatGaler has stored.

const { BillingLifecycleError, resolveOffer, providerIds, currentOrderPeriod, orderProjection } = require('./billing-provider-records');
const { optionalText, textRequirer, sanitizeState } = require('./billing-safe-log');

const LIVE = new Set(['trialing','active','past_due','unpaid','incomplete','paused']);

class BillingReconciliationError extends Error {
  constructor(message, code = 'BILLING_RECONCILIATION_FAILED', cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'BillingReconciliationError';
    this.code = code;
    if (cause && this.cause == null) this.cause = cause;
  }
}

const requiredText = textRequirer(message => new BillingReconciliationError(message, 'BILLING_RECONCILIATION_INVALID'));
function iso(value) {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function normalizeListResult(raw, label) {
  if (Array.isArray(raw)) return { items: raw, truncated: false };
  const items = raw?.items || raw?.result?.items || raw?.data?.items;
  if (Array.isArray(items)) return { items, truncated: raw.truncated === true };
  throw new BillingReconciliationError(`${label} list response is invalid.`, 'BILLING_PROVIDER_SNAPSHOT_INVALID');
}
function subId(row) { return optionalText(row?.id || row?.subscription_id); }
function customerId(row) { return optionalText(row?.customer_id || row?.customerId); }
function status(row) { return String(row?.status || '').trim().toLowerCase(); }
function isCurrent(row, nowIso) {
  const ended = iso(row?.ended_at || row?.ends_at);
  if (['canceled','revoked'].includes(status(row)) && ended && new Date(ended) <= new Date(nowIso)) return false;
  if (LIVE.has(status(row))) return true;
  const end = iso(row?.current_period_end || row?.ends_at);
  return Boolean(end && new Date(end) > new Date(nowIso));
}
function selectSubscription(rows, localId, nowIso) {
  const valid = rows.filter(row => subId(row));
  const current = valid.filter(row => isCurrent(row, nowIso));
  if (current.length > 1) return { ambiguous: true, reason: 'MULTIPLE_SUBSCRIPTIONS_UNEXPECTED', subscription: null };
  if (current.length === 1) return { ambiguous: false, subscription: current[0] };
  if (localId) {
    const exact = valid.filter(row => subId(row) === localId);
    if (exact.length > 1) return { ambiguous: true, reason: 'MULTIPLE_SUBSCRIPTIONS_UNEXPECTED', subscription: null };
    if (exact.length === 1) return { ambiguous: false, subscription: exact[0] };
  }
  if (valid.length === 1) return { ambiguous: false, subscription: valid[0] };
  return { ambiguous: false, subscription: null, historicalOnly: valid.length > 1 };
}

function safeSubscriptionSnapshot(row, catalog) {
  if (!row) return null;
  const ids = providerIds(row);
  if (!ids.productId || !ids.priceId) throw new BillingLifecycleError('Subscription mapping is incomplete.', 'BILLING_LIFECYCLE_OFFER_MAPPING_AMBIGUOUS');
  const offer = resolveOffer(catalog, row, 'reconciliation subscription');
  return {
    customerId: customerId(row), subscriptionId: subId(row), offerId: offer.id, planId: offer.planId,
    status: status(row), cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    currentPeriodStart: iso(row.current_period_start), currentPeriodEnd: iso(row.current_period_end),
    pastDueAt: iso(row.past_due_at), endedAt: iso(row.ended_at || row.ends_at),
  };
}
function safeOrderSnapshot(row, catalog) {
  const ids = providerIds(row);
  if (!ids.productId || !ids.priceId) throw new BillingLifecycleError('Order mapping is incomplete.', 'BILLING_LIFECYCLE_OFFER_MAPPING_AMBIGUOUS');
  const offer = resolveOffer(catalog, row, 'reconciliation order');
  const projection = orderProjection(row);
  const rawStatus = status(row);
  if (['succeeded','partially_refunded','refunded'].includes(projection.status)) {
    // Historical discovery cannot safely borrow the current subscription period.
    const period = currentOrderPeriod(row);
    if (!period.periodStart || !period.periodEnd || projection.currency !== offer.currency) {
      throw new BillingLifecycleError('Paid Order coverage is ambiguous.', 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
    }
  }
  if (projection.refundedAmountMinor > projection.amountMinor ||
      (rawStatus === 'refunded' && projection.refundedAmountMinor !== projection.amountMinor) ||
      (projection.refundedAmountMinor > 0 && projection.amountMinor === 0)) {
    throw new BillingReconciliationError('Provider refund state is ambiguous.', 'BILLING_RECONCILIATION_REFUND_AMBIGUOUS');
  }
  return {
    customerId: customerId(row), subscriptionId: optionalText(row.subscription_id), checkoutId: optionalText(row.checkout_id),
    orderId: optionalText(row.id), offerId: offer.id, planId: offer.planId, status: projection.status,
    amountMinor: projection.amountMinor, refundedAmountMinor: projection.refundedAmountMinor, currency: projection.currency,
  };
}

async function readLocal(client, userId, provider, environment) {
  const customer = (await client.query(`
    SELECT provider_customer_id,external_id FROM billing_customers
    WHERE user_id=$1 AND provider=$2 AND provider_environment=$3 LIMIT 1
  `, [userId, provider, environment])).rows[0] || null;
  const subscription = (await client.query('SELECT * FROM billing_subscription_state WHERE user_id=$1', [userId])).rows[0] || null;
  const payments = (await client.query(`
    SELECT provider_order_id,provider_subscription_id,offer_id,period_start,period_end,amount_minor,currency,status,
           refunded_amount_minor,invalidated_at,invalidation_reason
    FROM billing_payments WHERE user_id=$1 AND provider=$2 AND provider_environment=$3 ORDER BY period_end NULLS FIRST,provider_order_id NULLS FIRST,id
  `, [userId, provider, environment])).rows;
  return { customer, subscription, payments };
}
function fingerprint(local) {
  if (!local.subscription) return JSON.stringify(local);
  // Projection writes refresh these bookkeeping fields even when provider facts
  // are unchanged. They cannot turn an idempotent reconciliation into a repair.
  const { local_version, updated_at, last_synced_at, ...subscription } = local.subscription;
  return JSON.stringify({ ...local, subscription });
}
function auditState(local) {
  const row = local?.subscription;
  return sanitizeState({
    customerId: local?.customer?.provider_customer_id, subscriptionId: row?.provider_subscription_id,
    offerId: row?.offer_id, planId: row?.plan_id || 'free', status: row?.status || 'inactive',
    cancelAtPeriodEnd: Boolean(row?.cancel_at_period_end), currentPeriodStart: iso(row?.current_period_start),
    currentPeriodEnd: iso(row?.current_period_end), paidThrough: iso(row?.paid_through), pastDueAt: iso(row?.past_due_at),
    graceUntil: iso(row?.grace_until), endedAt: iso(row?.ended_at), count: local?.payments?.length || 0,
    nextPlanId: row?.next_plan_id, nextPlanEffectiveAt: iso(row?.next_plan_effective_at),
    accessInvalidatedAt: iso(row?.access_invalidated_at), invalidationReason: row?.invalidation_reason,
    refundedAmountMinor: (local?.payments || []).reduce((sum, payment) => sum + Number(payment.refunded_amount_minor || 0), 0),
  });
}
function providerAudit(bundle) { return sanitizeState({ ...(bundle?.subscription || {}), count: bundle?.count ?? bundle?.orders?.length ?? 0 }); }
function eventTime(row, fallback) { return iso(row?.modified_at || row?.updated_at || row?.created_at) || fallback; }
function context(userId, provider, environment, eventType, subjectId, timestamp) {
  return { provider, environment, resolvedUserId: userId, event: { eventType, subjectId, validatedPayload: { timestamp } } };
}
function orderTime(row) {
  const item = Array.isArray(row?.items) ? row.items.find(value => value?.start_timestamp || value?.end_timestamp) : null;
  const value = iso(item?.end_timestamp || item?.start_timestamp || row?.created_at || row?.modified_at);
  return value ? new Date(value).getTime() : 0;
}
function reasonFor(error) {
  if (error?.code === 'BILLING_LIFECYCLE_OFFER_MAPPING_AMBIGUOUS') return 'UNKNOWN_OR_AMBIGUOUS_OFFER';
  if (error?.code === 'BILLING_LIFECYCLE_MULTIPLE_SUBSCRIPTIONS') return 'MULTIPLE_SUBSCRIPTIONS_UNEXPECTED';
  if (error?.code === 'BILLING_RECONCILIATION_REFUND_AMBIGUOUS') return 'REFUND_INTERPRETATION_AMBIGUOUS';
  if (error instanceof BillingLifecycleError) return 'PROVIDER_STATE_AMBIGUOUS';
  return null;
}

module.exports = {
  BillingReconciliationError,
  requiredText,
  normalizeListResult,
  subId,
  customerId,
  selectSubscription,
  safeSubscriptionSnapshot,
  safeOrderSnapshot,
  readLocal,
  fingerprint,
  auditState,
  providerAudit,
  eventTime,
  context,
  orderTime,
  reasonFor,
};
