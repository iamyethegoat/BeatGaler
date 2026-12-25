'use strict';

const { optionalText } = require('./billing-safe-log');
const {
  BillingLifecycleError,
  requiredText,
  isoTime,
  normalizeProviderStatus,
  resolveOffer,
  eventTime,
  pendingPlanFromSubscription,
} = require('./billing-provider-records');
const { upsertOrderProjection } = require('./billing-order-projection');
const { saveCustomer, readSubscriptionForUpdate, assertReplaceableSubscription, saveSubscription } = require('./billing-subscription-store');

const DEFAULT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const SUBSCRIPTION_EVENT_TYPES = Object.freeze([
  'subscription.created',
  'subscription.updated',
  'subscription.active',
  'subscription.canceled',
  'subscription.uncanceled',
  'subscription.past_due',
  'subscription.revoked',
]);

const ORDER_EVENT_TYPES = Object.freeze([
  'order.created',
  'order.updated',
  'order.paid',
  'order.refunded',
]);

function plusMs(iso, ms) {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

async function applySubscriptionSnapshot(client, context, subscription, { catalog, graceMs }) {
  const userId = requiredText(context.resolvedUserId, 'resolved billing user');
  const provider = requiredText(context.provider, 'provider');
  const environment = requiredText(context.environment, 'provider environment');
  const eventAt = eventTime(context);
  const providerSubscriptionId = requiredText(subscription?.id, 'provider subscription id');
  const providerCustomerId = optionalText(subscription?.customer_id);
  const currentOffer = resolveOffer(catalog, subscription, 'subscription');

  await saveCustomer(client, { provider, environment, userId, providerCustomerId });
  const current = await readSubscriptionForUpdate(client, userId);
  assertReplaceableSubscription(current, providerSubscriptionId, eventAt);

  const replacing = Boolean(current?.provider_subscription_id && current.provider_subscription_id !== providerSubscriptionId);
  const status = normalizeProviderStatus(subscription?.status);
  const currentPeriodStart = isoTime(subscription?.current_period_start, 'subscription current period start');
  const currentPeriodEnd = isoTime(subscription?.current_period_end, 'subscription current period end');
  const endedAt = isoTime(subscription?.ended_at ?? subscription?.ends_at, 'subscription ended at');
  const providerPastDueAt = isoTime(subscription?.past_due_at, 'subscription past_due_at');

  let planId = current?.plan_id || currentOffer.planId;
  if (!current || replacing || (!current.paid_through && current.plan_id === 'free')) {
    planId = currentOffer.planId;
  }

  let pastDueAt = current?.past_due_at ? new Date(current.past_due_at).toISOString() : null;
  let graceUntil = current?.grace_until ? new Date(current.grace_until).toISOString() : null;
  if (status === 'past_due') {
    if (!pastDueAt) pastDueAt = providerPastDueAt || eventAt;
    const hasPreviouslyPaidTier = planId !== 'free' && Boolean(current?.paid_through);
    if (hasPreviouslyPaidTier && !graceUntil) graceUntil = plusMs(pastDueAt, graceMs);
  }

  const pending = pendingPlanFromSubscription(catalog, subscription, current, currentOffer);
  let invalidatedAt = current?.access_invalidated_at ? new Date(current.access_invalidated_at).toISOString() : null;
  let invalidationReason = current?.invalidation_reason || null;
  if (context.event.eventType === 'subscription.revoked') {
    invalidatedAt = invalidatedAt || eventAt;
    invalidationReason = invalidationReason || 'PROVIDER_SUBSCRIPTION_REVOKED';
    pastDueAt = null;
    graceUntil = null;
  }

  await saveSubscription(client, {
    userId,
    provider,
    environment,
    providerCustomerId,
    providerSubscriptionId,
    offerId: currentOffer.id,
    providerProductId: currentOffer.planId === planId ? currentOffer.providerMapping?.productId : optionalText(subscription?.product_id),
    providerPriceId: optionalText(subscription?.price_id) || optionalText(subscription?.prices?.[0]?.id),
    planId,
    status,
    cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
    currentPeriodStart,
    currentPeriodEnd,
    pastDueAt,
    graceUntil,
    endedAt,
    ...pending,
    accessInvalidatedAt: invalidatedAt,
    invalidationReason,
  });
}

// A deleted account never keeps a subscription: one that shows up after the deletion (a checkout left open, a late event) is canceled too (0117).
const stopDeletedAccount = (client, context) => client.query('SELECT billing_stop_deleted_account($1)', [context.resolvedUserId]);

function createBillingLifecycle({ adapter, graceMs = DEFAULT_GRACE_MS } = {}) {
  if (!adapter || typeof adapter.getSubscription !== 'function' || typeof adapter.getOrder !== 'function') {
    throw new BillingLifecycleError(
      'Billing lifecycle requires provider subscription and order lookups.',
      'BILLING_LIFECYCLE_CONFIG_INVALID',
    );
  }
  if (!adapter.catalog?.offers) {
    throw new BillingLifecycleError('Billing lifecycle requires a commercial catalog.', 'BILLING_LIFECYCLE_CONFIG_INVALID');
  }
  if (!Number.isInteger(graceMs) || graceMs <= 0) {
    throw new BillingLifecycleError('graceMs must be a positive integer.', 'BILLING_LIFECYCLE_CONFIG_INVALID');
  }

  const provider = requiredText(adapter.provider, 'provider');
  const environment = requiredText(adapter.environment, 'provider environment');
  const catalog = adapter.catalog;

  const subscriptionHandler = Object.freeze({
    async prepare(context) {
      return adapter.getSubscription(requiredText(context.event.subjectId, 'subscription subject id'));
    },
    async apply(client, context, prepared) {
      await applySubscriptionSnapshot(client, context, prepared, { catalog, graceMs });
      await stopDeletedAccount(client, context);
    },
  });

  const orderHandler = Object.freeze({
    async prepare(context) {
      const order = await adapter.getOrder(requiredText(context.event.subjectId, 'order subject id'));
      const subscription = order?.subscription_id
        ? await adapter.getSubscription(String(order.subscription_id))
        : null;
      return Object.freeze({ order, subscription });
    },
    async apply(client, context, prepared) {
      const projected = await upsertOrderProjection(client, context, prepared.order, prepared.subscription, { catalog });
      await stopDeletedAccount(client, context);
      return projected;
    },
  });

  const handlers = {};
  for (const type of SUBSCRIPTION_EVENT_TYPES) handlers[type] = subscriptionHandler;
  for (const type of ORDER_EVENT_TYPES) handlers[type] = orderHandler;

  return Object.freeze({
    provider,
    environment,
    graceMs,
    handlers: Object.freeze(handlers),
  });
}

module.exports = {
  DEFAULT_GRACE_MS,
  SUBSCRIPTION_EVENT_TYPES,
  createBillingLifecycle,
};
