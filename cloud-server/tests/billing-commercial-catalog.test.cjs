'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BILLING_CURRENCY,
  BILLING_PROVIDER,
  OFFER_DEFINITIONS,
  BillingCatalogConfigError,
  createCommercialCatalog,
  getCheckoutReadyOffer,
} = require('../billing-commercial-catalog');

test('V1 offers use USD prices: monthly approved, yearly proposed and on sale once mapped', () => {
  assert.equal(BILLING_PROVIDER, 'polar');
  assert.equal(BILLING_CURRENCY, 'usd');
  assert.equal(OFFER_DEFINITIONS.paid_entry_monthly_v1.amountMinor, 699);
  assert.equal(OFFER_DEFINITIONS.highest_paid_monthly_v1.amountMinor, 1199);
  assert.equal(OFFER_DEFINITIONS.paid_entry_monthly_v1.salesEnabled, true);
  assert.equal(OFFER_DEFINITIONS.highest_paid_monthly_v1.salesEnabled, true);
  assert.equal(OFFER_DEFINITIONS.paid_entry_annual_v1.amountMinor, 6999);
  assert.equal(OFFER_DEFINITIONS.highest_paid_annual_v1.amountMinor, 11999);
  assert.equal(OFFER_DEFINITIONS.paid_entry_annual_v1.interval, 'year');
  assert.equal(OFFER_DEFINITIONS.highest_paid_annual_v1.interval, 'year');
  // A year costs less than twelve months, or the yearly price is pointless.
  for (const plan of ['paid_entry', 'highest_paid']) {
    assert.ok(OFFER_DEFINITIONS[`${plan}_annual_v1`].amountMinor < 12 * OFFER_DEFINITIONS[`${plan}_monthly_v1`].amountMinor);
  }
});

test('provider mapping is server-side: an offer is checkout-ready only once it is mapped', () => {
  const catalog = createCommercialCatalog({
    provider: 'polar',
    environment: 'sandbox',
    providerMappings: {
      paid_entry_monthly_v1: { productId: 'prod_paid_sandbox', priceId: 'price_paid_sandbox' },
      paid_entry_annual_v1: { productId: 'prod_paid_annual_sandbox', priceId: 'price_paid_annual_sandbox' },
    },
  });

  assert.equal(catalog.providerEnvironment, 'sandbox');
  assert.equal(catalog.offers.paid_entry_monthly_v1.providerConfigured, true);
  assert.equal(catalog.offers.paid_entry_monthly_v1.checkoutReady, true);
  assert.equal(catalog.offers.paid_entry_annual_v1.providerConfigured, true);
  assert.equal(catalog.offers.paid_entry_annual_v1.checkoutReady, true);
  assert.equal(catalog.offers.highest_paid_annual_v1.providerConfigured, false);
  assert.equal(catalog.offers.highest_paid_annual_v1.checkoutReady, false);
});

test('approved offer without provider mapping is not checkout-ready', () => {
  const catalog = createCommercialCatalog({ environment: 'sandbox' });
  assert.equal(catalog.offers.highest_paid_monthly_v1.salesEnabled, true);
  assert.equal(catalog.offers.highest_paid_monthly_v1.providerConfigured, false);
  assert.equal(catalog.offers.highest_paid_monthly_v1.checkoutReady, false);
  assert.throws(
    () => getCheckoutReadyOffer(catalog, 'highest_paid_monthly_v1'),
    error => error instanceof BillingCatalogConfigError && error.code === 'BILLING_OFFER_PROVIDER_UNCONFIGURED',
  );
});

test('an unmapped yearly offer cannot be bought', () => {
  const catalog = createCommercialCatalog({ environment: 'production' });
  assert.equal(catalog.offers.highest_paid_annual_v1.salesEnabled, true);
  assert.equal(catalog.offers.highest_paid_annual_v1.checkoutReady, false);
  assert.throws(
    () => getCheckoutReadyOffer(catalog, 'highest_paid_annual_v1'),
    error => error instanceof BillingCatalogConfigError && error.code === 'BILLING_OFFER_PROVIDER_UNCONFIGURED',
  );
});

test('unknown provider mappings and invalid environment fail closed', () => {
  assert.throws(
    () => createCommercialCatalog({
      environment: 'sandbox',
      providerMappings: { attacker_offer: { productId: 'prod_x', priceId: 'price_x' } },
    }),
    error => error instanceof BillingCatalogConfigError,
  );
  assert.throws(
    () => createCommercialCatalog({ environment: 'test' }),
    error => error instanceof BillingCatalogConfigError,
  );
});
