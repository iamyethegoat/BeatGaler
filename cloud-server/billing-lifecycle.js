'use strict';

const { optionalText, billingId } = require('./billing-safe-log');
const {
  BillingLifecycleError,
  requiredText,
  isoTime,
  normalizeProviderStatus,
  providerIds,
  resolveOffer,
  resolveOfferByProduct,
  currentOrderPeriod,
  orderProjection,
} = require('./billing-provider-records');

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

function eventTime(context) {
  return isoTime(context?.event?.validatedPayload?.timestamp, 'webhook timestamp', { required: true });
}

function plusMs(iso, ms) {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

async function upsertCustomer(client, { provider, environment, userId, providerCustomerId }) {
  if (!providerCustomerId) return;
  await client.query(`
    INSERT INTO billing_customers(
      id,user_id,provider,provider_environment,provider_customer_id,external_id,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,$2,now(),now())
    ON CONFLICT(user_id,provider,provider_environment) DO UPDATE SET
      provider_customer_id=EXCLUDED.provider_customer_id,
      external_id=EXCLUDED.external_id,
      updated_at=now()
  `, [
    billingId('billing_customer', provider, environment, providerCustomerId),
    userId,
    provider,
    environment,
    providerCustomerId,
  ]);
}

async function readSubscriptionForUpdate(client, userId) {
  return (await client.query(
    'SELECT * FROM billing_subscription_state WHERE user_id=$1 FOR UPDATE',
    [userId],
  )).rows[0] || null;
}

function activePaidThrough(row, atIso) {
  if (!row?.paid_through) return false;
  if (new Date(row.paid_through).getTime() <= new Date(atIso).getTime()) return false;
  if (row.access_invalidated_at && new Date(row.access_invalidated_at).getTime() <= new Date(atIso).getTime()) return false;
  return true;
}

function assertReplaceableSubscription(row, providerSubscriptionId, atIso) {
  if (!row?.provider_subscription_id || row.provider_subscription_id === providerSubscriptionId) return;
  if (activePaidThrough(row, atIso)) {
    throw new BillingLifecycleError(
      'A different paid subscription is already active for this user.',
      'BILLING_LIFECYCLE_MULTIPLE_SUBSCRIPTIONS',
      {
        existingSubscriptionId: row.provider_subscription_id,
        incomingSubscriptionId: providerSubscriptionId,
      },
    );
  }
}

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

async function applySubscriptionSnapshot(client, context, subscription, { catalog, graceMs }) {
  const userId = requiredText(context.resolvedUserId, 'resolved billing user');
  const provider = requiredText(context.provider, 'provider');
  const environment = requiredText(context.environment, 'provider environment');
  const eventAt = eventTime(context);
  const providerSubscriptionId = requiredText(subscription?.id, 'provider subscription id');
  const providerCustomerId = optionalText(subscription?.customer_id);
  const currentOffer = resolveOffer(catalog, subscription, 'subscription');

  await upsertCustomer(client, { provider, environment, userId, providerCustomerId });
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

  const params = [
    userId, provider, environment, providerCustomerId, providerSubscriptionId,
    currentOffer.id, currentOffer.planId === planId ? currentOffer.providerMapping?.productId : optionalText(subscription?.product_id),
    optionalText(subscription?.price_id) || optionalText(subscription?.prices?.[0]?.id),
    planId, status, Boolean(subscription?.cancel_at_period_end),
    currentPeriodStart, currentPeriodEnd, pastDueAt, graceUntil, endedAt,
    pending.nextPlanId, pending.nextInterval, pending.nextPlanEffectiveAt,
    invalidatedAt, invalidationReason,
  ];

  await client.query(`
    INSERT INTO billing_subscription_state(
      user_id,provider,provider_environment,provider_customer_id,provider_subscription_id,
      offer_id,provider_product_id,provider_price_id,plan_id,status,cancel_at_period_end,
      current_period_start,current_period_end,paid_through,past_due_at,grace_until,ended_at,
      next_plan_id,next_interval,next_plan_effective_at,access_invalidated_at,invalidation_reason,
      last_synced_at,local_version,updated_at
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
      $12,$13,NULL,$14,$15,$16,$17,$18,$19,$20,$21,
      now(),1,now()
    )
    ON CONFLICT(user_id) DO UPDATE SET
      provider=EXCLUDED.provider,
      provider_environment=EXCLUDED.provider_environment,
      provider_customer_id=EXCLUDED.provider_customer_id,
      provider_subscription_id=EXCLUDED.provider_subscription_id,
      offer_id=EXCLUDED.offer_id,
      provider_product_id=EXCLUDED.provider_product_id,
      provider_price_id=EXCLUDED.provider_price_id,
      plan_id=EXCLUDED.plan_id,
      status=EXCLUDED.status,
      cancel_at_period_end=EXCLUDED.cancel_at_period_end,
      current_period_start=EXCLUDED.current_period_start,
      current_period_end=EXCLUDED.current_period_end,
      past_due_at=EXCLUDED.past_due_at,
      grace_until=EXCLUDED.grace_until,
      ended_at=EXCLUDED.ended_at,
      next_plan_id=EXCLUDED.next_plan_id,
      next_interval=EXCLUDED.next_interval,
      next_plan_effective_at=EXCLUDED.next_plan_effective_at,
      access_invalidated_at=EXCLUDED.access_invalidated_at,
      invalidation_reason=EXCLUDED.invalidation_reason,
      last_synced_at=now(),
      local_version=billing_subscription_state.local_version+1,
      updated_at=now()
  `, params);
}

async function upsertOrderProjection(client, context, order, subscription, { catalog }) {
  const userId = requiredText(context.resolvedUserId, 'resolved billing user');
  const provider = requiredText(context.provider, 'provider');
  const environment = requiredText(context.environment, 'provider environment');
  const eventAt = eventTime(context);
  const providerOrderId = requiredText(order?.id, 'provider order id');
  const providerCustomerId = optionalText(order?.customer_id);
  const providerSubscriptionId = optionalText(order?.subscription_id);
  const providerCheckoutId = optionalText(order?.checkout_id);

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
  if ((projection.status === 'succeeded' || projection.status === 'partially_refunded') && !periodEnd) {
    throw new BillingLifecycleError(
      'Confirmed recurring payment lacks a coverage end.',
      'BILLING_LIFECYCLE_MISSING_PAID_COVERAGE',
    );
  }
  if (!/^[a-z]{3}$/.test(projection.currency)) {
    throw new BillingLifecycleError('Order currency is invalid.', 'BILLING_LIFECYCLE_INVALID_PROVIDER_STATE');
  }

  await upsertCustomer(client, { provider, environment, userId, providerCustomerId });
  const current = await readSubscriptionForUpdate(client, userId);
  assertReplaceableSubscription(current, providerSubscriptionId, eventAt);

  const existingPayment = (await client.query(`
    SELECT * FROM billing_payments
    WHERE provider=$1 AND provider_environment=$2 AND provider_order_id=$3
    FOR UPDATE
  `, [provider, environment, providerOrderId])).rows[0] || null;

  const invalidatedAt = projection.fullRefund
    ? (existingPayment?.invalidated_at ? new Date(existingPayment.invalidated_at).toISOString() : eventAt)
    : null;
  const invalidationReason = projection.fullRefund ? 'FULL_REFUND' : null;
  const paymentId = existingPayment?.id || billingId('billing_order', provider, environment, providerOrderId);

  if (existingPayment) {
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
    `, [
      provider, environment, providerOrderId,
      optionalText(order?.payment_id), optionalText(order?.invoice_number), userId, providerSubscriptionId,
      offer.id, periodStart, periodEnd, projection.amountMinor, projection.currency, projection.status,
      projection.refundedAmountMinor, invalidatedAt, invalidationReason,
    ]);
  } else {
    await client.query(`
      INSERT INTO billing_payments(
        id,provider,provider_environment,provider_payment_id,provider_order_id,provider_invoice_id,
        user_id,provider_subscription_id,offer_id,period_start,period_end,
        amount_minor,currency,status,refunded_amount_minor,invalidated_at,invalidation_reason,
        created_at,updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now(),now()
      )
    `, [
      paymentId, provider, environment, optionalText(order?.payment_id), providerOrderId,
      optionalText(order?.invoice_number), userId, providerSubscriptionId, offer.id,
      periodStart, periodEnd, projection.amountMinor, projection.currency, projection.status,
      projection.refundedAmountMinor, invalidatedAt, invalidationReason,
    ]);
  }

  // Meses gratis por invitar (0115): el primer pedido pagado con importe de una cuenta invitada premia a quien la invitó.
  // Idempotente en SQL (una fila por invitada), así que reentregas y eventos en desorden no dan otro mes.
  if (projection.status === 'succeeded' && projection.amountMinor > 0) {
    await client.query('SELECT referral_order_paid($1,$2)', [userId, providerOrderId]);
  } else if (projection.fullRefund) {
    // Un reembolso total quita el mes: el no aplicado no se concede y la concesión ya dada se revoca si no ha vencido.
    // Si el proveedor ya movió el cobro de quien paga, se queda como está (no se le vuelve a llamar).
    await client.query('SELECT referral_refunded($1)', [userId]);
  }

  // A replaced checkout (EXPIRED here) can still be paid from its old page: its payment completes it too.
  if (providerCheckoutId && ['succeeded','partially_refunded','refunded'].includes(projection.status)) {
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

  if (projection.status === 'succeeded' || projection.status === 'partially_refunded') {
    const currentPaidThroughMs = current?.paid_through ? new Date(current.paid_through).getTime() : -1;
    const incomingPaidThroughMs = periodEnd ? new Date(periodEnd).getTime() : -1;
    const replacing = Boolean(current?.provider_subscription_id && current.provider_subscription_id !== providerSubscriptionId);
    const shouldAdvance = replacing || !current || incomingPaidThroughMs >= currentPaidThroughMs;

    if (shouldAdvance) {
      const subStatus = normalizeProviderStatus(subscription?.status || 'active');
      const subPeriodStart = isoTime(subscription?.current_period_start, 'subscription current period start') || periodStart;
      const subPeriodEnd = isoTime(subscription?.current_period_end, 'subscription current period end') || periodEnd;
      // A late update/replay of the already paid Order must not consume a change
      // scheduled for coverage that this Order has not paid for. The fresh provider
      // subscription is authoritative; an applied or canceled pending update clears it.
      const pending = subscription?.pending_update?.product_id
        && new Date(subscription.pending_update.applies_at).getTime() >= incomingPaidThroughMs
        ? pendingPlanFromSubscription(catalog, subscription, null, offer)
        : { nextPlanId: null, nextInterval: null, nextPlanEffectiveAt: null };
      await client.query(`
        INSERT INTO billing_subscription_state(
          user_id,provider,provider_environment,provider_customer_id,provider_subscription_id,
          offer_id,provider_product_id,provider_price_id,plan_id,status,cancel_at_period_end,
          current_period_start,current_period_end,paid_through,past_due_at,grace_until,ended_at,
          next_plan_id,next_interval,next_plan_effective_at,access_invalidated_at,invalidation_reason,
          last_synced_at,local_version,updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,NULL,$15,
          $16,$17,$18,NULL,NULL,now(),1,now()
        )
        ON CONFLICT(user_id) DO UPDATE SET
          provider=EXCLUDED.provider,
          provider_environment=EXCLUDED.provider_environment,
          provider_customer_id=EXCLUDED.provider_customer_id,
          provider_subscription_id=EXCLUDED.provider_subscription_id,
          offer_id=EXCLUDED.offer_id,
          provider_product_id=EXCLUDED.provider_product_id,
          provider_price_id=EXCLUDED.provider_price_id,
          plan_id=EXCLUDED.plan_id,
          status=EXCLUDED.status,
          cancel_at_period_end=EXCLUDED.cancel_at_period_end,
          current_period_start=EXCLUDED.current_period_start,
          current_period_end=EXCLUDED.current_period_end,
          paid_through=EXCLUDED.paid_through,
          past_due_at=NULL,
          grace_until=NULL,
          ended_at=EXCLUDED.ended_at,
          next_plan_id=EXCLUDED.next_plan_id,
          next_interval=EXCLUDED.next_interval,
          next_plan_effective_at=EXCLUDED.next_plan_effective_at,
          access_invalidated_at=NULL,
          invalidation_reason=NULL,
          last_synced_at=now(),
          local_version=billing_subscription_state.local_version+1,
          updated_at=now()
      `, [
        userId, provider, environment, providerCustomerId, providerSubscriptionId,
        offer.id, offer.providerMapping.productId, offer.providerMapping.priceId || providerIds(order).priceId,
        offer.planId, subStatus, Boolean(subscription?.cancel_at_period_end),
        subPeriodStart || periodStart, subPeriodEnd || periodEnd, periodEnd,
        isoTime(subscription?.ended_at ?? subscription?.ends_at, 'subscription ended at'),
        pending.nextPlanId, pending.nextInterval, pending.nextPlanEffectiveAt,
      ]);
    }
  }

  if (projection.fullRefund && current?.provider_subscription_id === providerSubscriptionId) {
    const currentPaidThroughMs = current?.paid_through ? new Date(current.paid_through).getTime() : -1;
    const refundPeriodEndMs = periodEnd ? new Date(periodEnd).getTime() : -1;
    const currentCoverageInvalidated = refundPeriodEndMs >= currentPaidThroughMs && currentPaidThroughMs > -1;

    if (currentCoverageInvalidated) {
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
      `, [userId, eventAt]);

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
  }

  return { offer, projection, periodStart, periodEnd };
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
