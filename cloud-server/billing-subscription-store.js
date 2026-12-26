'use strict';

// The two rows a payment provider event writes for a user: the provider customer (`billing_customers`) and the subscription
// (`billing_subscription_state`). Each is written in one place only. Every function runs in the caller's transaction or client.

const { billingId } = require('./billing-safe-log');
const { BillingLifecycleError } = require('./billing-provider-records');

/** Whose customer this is at the provider. A user has one per provider and environment; the external id is always the user id. */
async function saveCustomer(client, { provider, environment, userId, providerCustomerId }) {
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

// The columns `saveSubscription` writes, and the field each one comes from.
const COLUMNS = Object.freeze({
  user_id: 'userId',
  provider: 'provider',
  provider_environment: 'environment',
  provider_customer_id: 'providerCustomerId',
  provider_subscription_id: 'providerSubscriptionId',
  offer_id: 'offerId',
  provider_product_id: 'providerProductId',
  provider_price_id: 'providerPriceId',
  plan_id: 'planId',
  status: 'status',
  cancel_at_period_end: 'cancelAtPeriodEnd',
  current_period_start: 'currentPeriodStart',
  current_period_end: 'currentPeriodEnd',
  paid_through: 'paidThrough',
  past_due_at: 'pastDueAt',
  grace_until: 'graceUntil',
  ended_at: 'endedAt',
  next_plan_id: 'nextPlanId',
  next_interval: 'nextInterval',
  next_plan_effective_at: 'nextPlanEffectiveAt',
  access_invalidated_at: 'accessInvalidatedAt',
  invalidation_reason: 'invalidationReason',
});
const NAMES = Object.keys(COLUMNS);
// Only a paid order says until when the user has paid: without `paidThrough`, what was already paid stays.
const assignment = name => (name === 'paid_through'
  ? 'paid_through=COALESCE(EXCLUDED.paid_through,billing_subscription_state.paid_through)'
  : `${name}=EXCLUDED.${name}`);
const SAVE_SUBSCRIPTION_SQL = `
  INSERT INTO billing_subscription_state(${NAMES.join(',')},last_synced_at,local_version,updated_at)
  VALUES (${NAMES.map((_, index) => `$${index + 1}`).join(',')},now(),1,now())
  ON CONFLICT(user_id) DO UPDATE SET
    ${NAMES.filter(name => name !== 'user_id').map(assignment).join(',\n    ')},
    last_synced_at=now(),
    local_version=billing_subscription_state.local_version+1,
    updated_at=now()`;

/** Writes the whole subscription of a user. A field left out is saved as NULL, except `paidThrough`, which keeps its value. */
async function saveSubscription(client, subscription) {
  await client.query(SAVE_SUBSCRIPTION_SQL, Object.values(COLUMNS).map(field => subscription[field] ?? null));
}

module.exports = { saveCustomer, readSubscriptionForUpdate, assertReplaceableSubscription, saveSubscription };
