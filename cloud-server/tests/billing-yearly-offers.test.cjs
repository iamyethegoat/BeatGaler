'use strict';

// Yearly billing: a Polar product of a yearly offer is recognised as that offer (webhooks, plan changes) and the
// subscription's interval reaches the plan the Web shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCommercialCatalog } = require('../billing-commercial-catalog');
const { resolveOffer } = require('../billing-provider-records');
const { resolveBillingAccess } = require('../billing-access-resolver');

const catalog = createCommercialCatalog({
  environment: 'sandbox',
  providerMappings: {
    paid_entry_monthly_v1: { productId: 'prod_entry', priceId: 'price_entry' },
    highest_paid_monthly_v1: { productId: 'prod_high', priceId: 'price_high' },
    paid_entry_annual_v1: { productId: 'prod_entry_year' },
    highest_paid_annual_v1: { productId: 'prod_high_year' },
  },
});

test('a yearly product resolves to its yearly offer and plan whatever price it was bought at', () => {
  for (const [record, offerId, planId] of [
    [{ product_id: 'prod_entry_year', price_id: 'price_entry_year' }, 'paid_entry_annual_v1', 'paid_entry'],
    [{ product: { id: 'prod_high_year' }, prices: [{ id: 'price_high_year' }] }, 'highest_paid_annual_v1', 'highest_paid'],
    [{ product_id: 'prod_high' }, 'highest_paid_monthly_v1', 'highest_paid'],
    // A subscriber who bought before the owner changed the yearly price keeps the old price, and keeps their plan.
    [{ product_id: 'prod_entry_year', price_id: 'price_entry_year_archived' }, 'paid_entry_annual_v1', 'paid_entry'],
  ]) {
    const offer = resolveOffer(catalog, record);
    assert.equal(offer.id, offerId);
    assert.equal(offer.planId, planId);
  }
  // A monthly offer still needs its own price: another one on its product is not that offer.
  assert.throws(() => resolveOffer(catalog, { product_id: 'prod_entry', price_id: 'price_other' }),
    { code: 'BILLING_LIFECYCLE_OFFER_MAPPING_AMBIGUOUS' });
});

test('the billed interval follows the offer the subscription was bought with', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  const paidThrough = '2027-12-01T00:00:00Z';
  const access = (offerId) => resolveBillingAccess({
    now,
    subscription: { plan_id: 'highest_paid', offer_id: offerId, status: 'active', paid_through: paidThrough, current_period_end: paidThrough },
    grants: [],
  });
  assert.equal(access('highest_paid_annual_v1').billing.interval, 'year');
  assert.equal(access('highest_paid_annual_v1').effectivePlanId, 'highest_paid');
  assert.equal(access('highest_paid_monthly_v1').billing.interval, 'month');
  assert.equal(access('retired_offer').billing.interval, null);
});
