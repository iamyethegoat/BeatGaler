'use strict';

// An order of a plan as Polar tells it (paid, failed, refunded) written into BeatGaler: the payment, the checkout it came from,
// the coverage it buys, the month it earns whoever invited the buyer, and what a refund takes back.

const { optionalText, billingId } = require('./billing-safe-log');
const {
  BillingLifecycleError,
  requiredText,
  isoTime,
  normalizeProviderStatus,
  providerIds,
  resolveOffer,
  currentOrderPeriod,
  orderProjection,
  eventTime,
  pendingPlanFromSubscription,
} = require('./billing-provider-records');
const { saveCustomer, readSubscriptionForUpdate, assertReplaceableSubscription, saveSubscription } = require('./billing-subscription-store');

const ms = value => (value ? new Date(value).getTime() : -1);
const isPaid = projection => projection.status === 'succeeded' || projection.status === 'partially_refunded';

/** The order checked and reduced to what the steps below write. Throws when it is not a subscription order that can be read. */
function readOrder(context, order, subscription, catalog) {
  const userId = requiredText(context.resolvedUserId, 'resolved billing user');
  const provider = requiredText(context.provider, 'provider');
  const environment = requiredText(context.environment, 'provider environment');
  const eventAt = eventTime(context);
  const providerOrderId = requiredText(order?.id, 'provider order id');
  const providerSubscriptionId = optionalText(order?.subscription_id);

  if (!providerSubscriptionId) {
    throw new BillingLifecycleError(
      'A recurring billing order must reference a subscription.',
      'BILLING_LIFECYCLE_SUBSCRIPTION_REQUIRED',
    );
  }
  if (String(order?.billing_reason || '') === 'subscription_update') {
    throw new BillingLifecycleError(
      'Immediate provider proration is outside Billing V1.',
      'BILLING_LIFECYCLE_UNEXPECTED_PRORATION',
    );
  }

  const offer = resolveOffer(catalog, order, 'order');
  const projection = orderProjection(order);
  const { periodStart, periodEnd } = currentOrderPeriod(order, subscription);
  if (isPaid(projection) && !periodEnd) {
    throw new BillingLifecycleError(
      'Confirmed recurring payment lacks a coverage end.',
      'BILLING_LIFECYCLE_MISSING_PAID_COVERAGE',
    );
  }
  if (!/^[a-z]{3}$/.test(projection.currency)) {
    throw new BillingLifecycleError('Order currency is invalid.', 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
  }
  return {
    userId, provider, environment, eventAt, providerOrderId, providerSubscriptionId,
    providerCustomerId: optionalText(order?.customer_id),
    providerCheckoutId: optionalText(order?.checkout_id),
    providerPaymentId: optionalText(order?.payment_id),
    providerInvoiceId: optionalText(order?.invoice_number),
    offer, projection, periodStart, periodEnd,
  };
}

async function savePayment(client, facts) {
  const { provider, environment, providerOrderId, projection } = facts;
  const existing = (await client.query(`
    SELECT * FROM billing_payments
    WHERE provider=$1 AND provider_environment=$2 AND provider_order_id=$3
    FOR UPDATE
  `, [provider, environment, providerOrderId])).rows[0] || null;

  const invalidatedAt = projection.fullRefund
    ? (existing?.invalidated_at ? new Date(existing.invalidated_at).toISOString() : facts.eventAt)
    : null;
  const values = [
    provider, environment, providerOrderId, facts.providerPaymentId, facts.providerInvoiceId, facts.userId,
    facts.providerSubscriptionId, facts.offer.id, facts.periodStart, facts.periodEnd,
    projection.amountMinor, projection.currency, projection.status, projection.refundedAmountMinor,
    invalidatedAt, projection.fullRefund ? 'FULL_REFUND' : null,
  ];
  if (existing) {
    await client.query(`
      UPDATE billing_payments SET
        provider_payment_id=$4,
        provider_invoice_id=$5,
        user_id=$6,
        provider_subscription_id=$7,
        offer_id=$8,
        period_start=$9,
        period_end=$10,
        amount_minor=$11,
        currency=$12,
        status=$13,
        refunded_amount_minor=$14,
        invalidated_at=$15,
        invalidation_reason=$16,
        updated_at=now()
      WHERE provider=$1 AND provider_environment=$2 AND provider_order_id=$3
    `, values);
    return;
  }
  await client.query(`
    INSERT INTO billing_payments(
      provider,provider_environment,provider_order_id,provider_payment_id,provider_invoice_id,user_id,
      provider_subscription_id,offer_id,period_start,period_end,
      amount_minor,currency,status,refunded_amount_minor,invalidated_at,invalidation_reason,
      id,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now(),now())
  `, [...values, billingId('billing_order', provider, environment, providerOrderId)]);
}

// A free month for inviting (0115): the first paid order with an amount from an invited account rewards whoever invited it.
// SQL makes it idempotent (one row per invited account): events delivered again or out of order never give another month.
async function settleReferral(client, { userId, providerOrderId, projection }) {
  if (projection.status === 'succeeded' && projection.amountMinor > 0) {
    await client.query('SELECT referral_order_paid($1,$2)', [userId, providerOrderId]);
  } else if (projection.fullRefund) {
    // A full refund takes the month back: one not applied yet is not granted, and one already granted is revoked unless it has
    // ended. If Polar already moved the inviter's next charge, it stays as it is (Polar is not called again).
    await client.query('SELECT referral_refunded($1)', [userId]);
  }
}

// A replaced checkout (EXPIRED here) can still be paid from its old page: its payment completes it too.
async function completeCheckout(client, { userId, provider, environment, providerCheckoutId, projection }) {
  if (!providerCheckoutId || !['succeeded','partially_refunded','refunded'].includes(projection.status)) return;
  await client.query(`
    UPDATE billing_checkout_requests
    SET state='COMPLETED',
        completed_at=COALESCE(completed_at,now()),
        updated_at=now(),
        last_error_code=NULL
    WHERE provider=$1 AND provider_environment=$2 AND provider_checkout_id=$3
      AND user_id=$4
  `, [provider, environment, providerCheckoutId, userId]);
}

/** A paid order moves the subscription to what it paid for. An order of a period already behind the paid one moves nothing. */
async function advanceCoverage(client, facts, { current, order, subscription, catalog }) {
  const { offer, projection, periodStart, periodEnd, providerSubscriptionId } = facts;
  if (!isPaid(projection)) return;
  const replacing = Boolean(current?.provider_subscription_id && current.provider_subscription_id !== providerSubscriptionId);
  if (current && !replacing && ms(periodEnd) < ms(current.paid_through)) return;

  // A late update/replay of the already paid Order must not consume a change
  // scheduled for coverage that this Order has not paid for. The fresh provider
  // subscription is authoritative; an applied or canceled pending update clears it.
  const pending = subscription?.pending_update?.product_id
    && new Date(subscription.pending_update.applies_at).getTime() >= ms(periodEnd)
    ? pendingPlanFromSubscription(catalog, subscription, null, offer)
    : { nextPlanId: null, nextInterval: null, nextPlanEffectiveAt: null };
  // Paid: whatever was overdue, in grace or invalidated is over.
  await saveSubscription(client, {
    userId: facts.userId,
    provider: facts.provider,
    environment: facts.environment,
    providerCustomerId: facts.providerCustomerId,
    providerSubscriptionId,
    offerId: offer.id,
    providerProductId: offer.providerMapping.productId,
    providerPriceId: offer.providerMapping.priceId || providerIds(order).priceId,
    planId: offer.planId,
    status: normalizeProviderStatus(subscription?.status || 'active'),
    cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
    currentPeriodStart: isoTime(subscription?.current_period_start, 'subscription current period start') || periodStart,
    currentPeriodEnd: isoTime(subscription?.current_period_end, 'subscription current period end') || periodEnd,
    paidThrough: periodEnd,
    endedAt: isoTime(subscription?.ended_at ?? subscription?.ends_at, 'subscription ended at'),
    ...pending,
  });
}

/** A full refund of the period in use ends the access now and asks Polar to revoke the subscription (billing-provider-actions.js). */
async function withdrawRefundedCoverage(client, facts, current) {
  const { userId, provider, environment, providerSubscriptionId } = facts;
  if (!facts.projection.fullRefund || current?.provider_subscription_id !== providerSubscriptionId) return;
  const paidThroughMs = ms(current.paid_through);
  if (paidThroughMs <= -1 || ms(facts.periodEnd) < paidThroughMs) return;

  await client.query(`
    UPDATE billing_subscription_state
    SET access_invalidated_at=COALESCE(access_invalidated_at,$2),
        invalidation_reason=COALESCE(invalidation_reason,'FULL_REFUND_CURRENT_PERIOD'),
        past_due_at=NULL,
        grace_until=NULL,
        last_synced_at=now(),
        local_version=local_version+1,
        updated_at=now()
    WHERE user_id=$1
  `, [userId, facts.eventAt]);
  await client.query(`
    INSERT INTO billing_provider_actions(
      id,user_id,provider,provider_environment,action_type,provider_subscription_id,
      idempotency_key,state,attempt_count,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,'REVOKE_SUBSCRIPTION',$5,$6,'PENDING',0,now(),now())
    ON CONFLICT(provider,provider_environment,action_type,provider_subscription_id) DO NOTHING
  `, [
    billingId('billing_action', provider, environment, 'REVOKE_SUBSCRIPTION', providerSubscriptionId),
    userId, provider, environment, providerSubscriptionId,
    `refund-revoke:${provider}:${environment}:${providerSubscriptionId}`,
  ]);
}

/** Runs in the caller's transaction. The order of the steps is the order in which their rows are locked. */
async function applyOrder(client, context, order, subscription, { catalog }) {
  const facts = readOrder(context, order, subscription, catalog);
  await saveCustomer(client, facts);
  const current = await readSubscriptionForUpdate(client, facts.userId);
  assertReplaceableSubscription(current, facts.providerSubscriptionId, facts.eventAt);
  await savePayment(client, facts);
  await settleReferral(client, facts);
  await completeCheckout(client, facts);
  await advanceCoverage(client, facts, { current, order, subscription, catalog });
  await withdrawRefundedCoverage(client, facts, current);
}

module.exports = { applyOrder };
