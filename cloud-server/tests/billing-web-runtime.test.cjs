'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createWebBillingRuntime, WebBillingUnavailableError } = require('../billing-web-runtime');
const { createPlanCatalogHandler } = require('../billing-plan-catalog-route');

function env() {
  return {
    BILLING_PROVIDER_ENVIRONMENT: 'sandbox',
    POLAR_SANDBOX_ACCESS_TOKEN: 'polar_oat_private_test',
    POLAR_SANDBOX_WEBHOOK_SECRET: 'whsec_private_test',
    POLAR_SANDBOX_ORGANIZATION_ID: 'org_test',
    POLAR_SANDBOX_PAID_ENTRY_MONTHLY_PRODUCT_ID: 'prod_entry',
    POLAR_SANDBOX_PAID_ENTRY_MONTHLY_PRICE_ID: 'price_entry',
    POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRODUCT_ID: 'prod_high',
    POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRICE_ID: 'price_high',
  };
}

function yearlyEnv() {
  return {
    ...env(),
    POLAR_SANDBOX_PAID_ENTRY_ANNUAL_PRODUCT_ID: 'prod_entry_year',
    POLAR_SANDBOX_HIGHEST_PAID_ANNUAL_PRODUCT_ID: 'prod_high_year',
  };
}

// `yearly`: the yearly prices Polar has now, by offer (a missing one cannot be read). The real adapter's price cache is
// tested in billing-polar-sandbox.test.cjs.
function fakeAdapter({ catalog }, { mismatch = null, calls = [], yearly = {} } = {}) {
  const read = new Map();
  return {
    provider: 'polar',
    environment: catalog.providerEnvironment,
    catalog,
    getCheckoutOffer: offerId => {
      const offer = catalog.offers[offerId];
      if (!offer.priceFromProvider) return offer;
      if (!read.has(offerId)) throw Object.assign(new Error('unknown'), { code: 'BILLING_OFFER_PRICE_UNKNOWN' });
      return { ...offer, amountMinor: read.get(offerId).amountMinor };
    },
    offerPrice: offerId => read.get(offerId) || null,
    refreshOfferPrices: async () => {
      for (const offer of Object.values(catalog.offers)) {
        if (!offer.priceFromProvider || !offer.checkoutReady) continue;
        calls.push(offer.id);
        const price = yearly[offer.id];
        if (price) read.set(offer.id, typeof price === 'number' ? { priceId: `${offer.id}_price`, amountMinor: price, listMinor: price }
          : { priceId: `${offer.id}_price`, ...price });
        else read.delete(offer.id);
      }
    },
    createCheckout: async () => ({ id: 'unused' }),
    validateOfferMapping: async offerId => {
      calls.push(offerId);
      const offer = catalog.offers[offerId];
      return {
        offerId,
        productId: offer.providerMapping.productId,
        priceId: offer.providerMapping.priceId,
        currency: offer.currency,
        amountMinor: mismatch === offerId ? 1 : offer.amountMinor,
        interval: offer.interval,
      };
    },
  };
}

test('Web catalog publishes the exact V1 prices and quotas without provider configuration or secrets', async () => {
  const runtime = createWebBillingRuntime({ env: {} });
  const result = await runtime.initialize();
  assert.equal(result.ready, false);
  const plans = runtime.planCatalog();
  assert.deepEqual(plans.map(plan => [plan.id, plan.price.amount_minor, plan.quotas.max_beats]), [
    ['free', 0, 20], ['paid_entry', 699, 100], ['highest_paid', 1199, null],
  ]);
  assert.deepEqual(plans.map(plan => plan.price.interval), [null, 'month', 'month']);
  assert.deepEqual(plans.map(plan => plan.checkout_available), [false, false, false]);
  assert.equal(JSON.stringify(plans).includes('productId'), false);
  assert.equal(JSON.stringify(plans).includes('priceId'), false);
  // The plan cards announce these from the plan definitions.
  assert.deepEqual(plans.map(({ quotas }) => [quotas.max_quick_packs, quotas.youtube_uploads_per_month]), [[3, 31], [20, 60], [50, null]]);
  assert.throws(() => runtime.provider(), WebBillingUnavailableError);
});

test('one validated sandbox adapter serves both monthly offers and cannot sell an unmapped yearly offer or arbitrary product IDs', async () => {
  const calls = [];
  let constructions = 0;
  const runtime = createWebBillingRuntime({
    env: env(),
    adapterFactory: input => { constructions += 1; return fakeAdapter(input, { calls }); },
  });
  assert.deepEqual(await runtime.initialize(), { ready: true, failureCode: null });
  assert.deepEqual(calls, ['paid_entry_monthly_v1', 'highest_paid_monthly_v1']);
  assert.equal(constructions, 1);
  assert.strictEqual(runtime.provider(), runtime.provider());
  assert.equal(runtime.getCheckoutOffer('paid_entry_monthly_v1').providerMapping.productId, 'prod_entry');
  assert.equal(runtime.getCheckoutOffer('highest_paid_monthly_v1').providerMapping.productId, 'prod_high');
  assert.throws(() => runtime.getCheckoutOffer('paid_entry_annual_v1'), { code: 'BILLING_OFFER_PROVIDER_UNCONFIGURED' });
  assert.throws(() => runtime.getCheckoutOffer('unknown'), { code: 'BILLING_OFFER_UNKNOWN' });
  assert.throws(() => runtime.getCheckoutOffer({ offerId: 'paid_entry_monthly_v1', productId: 'attacker' }),
    { code: 'WEB_BILLING_OFFER_INVALID' });
  const plans = runtime.planCatalog();
  assert.deepEqual(plans.map(plan => plan.checkout_available), [false, true, true]);
  // Without yearly products only the monthly prices show.
  assert.deepEqual(plans.map(plan => plan.prices.map(price => price.interval)), [[], ['month'], ['month']]);
  assert.equal(JSON.stringify(plans).includes('polar_oat_private_test'), false);
  assert.equal(JSON.stringify(plans).includes('prod_entry'), false);
  assert.equal(JSON.stringify(plans).includes('price_entry'), false);
});

test('yearly prices come from Polar at startup and are sold next to the monthly ones', async () => {
  const calls = [];
  const yearly = { paid_entry_annual_v1: 4900, highest_paid_annual_v1: 9900 };
  const runtime = createWebBillingRuntime({ env: yearlyEnv(), adapterFactory: input => fakeAdapter(input, { calls, yearly }) });
  assert.deepEqual(await runtime.initialize(), { ready: true, failureCode: null });
  assert.deepEqual(calls, ['paid_entry_monthly_v1', 'highest_paid_monthly_v1', 'paid_entry_annual_v1', 'highest_paid_annual_v1']);
  assert.equal(runtime.getCheckoutOffer('paid_entry_annual_v1').amountMinor, 4900);
  const plans = runtime.planCatalog();
  assert.deepEqual(plans.map(plan => plan.prices.map(price => [price.interval, price.amount_minor, price.offer_id])), [
    [],
    [['month', 699, 'paid_entry_monthly_v1'], ['year', 4900, 'paid_entry_annual_v1']],
    [['month', 1199, 'highest_paid_monthly_v1'], ['year', 9900, 'highest_paid_annual_v1']],
  ]);
  // `price` stays the monthly one for pages loaded before yearly billing.
  assert.deepEqual(plans.map(plan => plan.price.offer_id), [null, 'paid_entry_monthly_v1', 'highest_paid_monthly_v1']);
  assert.equal(JSON.stringify(plans).includes('prod_entry_year'), false);
  assert.equal(JSON.stringify(plans).includes('_price'), false);
});

test('a yearly price changed in Polar shows once the cached one is old; one that cannot be read stops only yearly', async () => {
  let clock = 0;
  const yearly = { paid_entry_annual_v1: 4900, highest_paid_annual_v1: 9900 };
  const runtime = createWebBillingRuntime({ env: yearlyEnv(), now: () => clock, adapterFactory: input => fakeAdapter(input, { yearly }) });
  await runtime.initialize();
  const yearPrices = () => runtime.planCatalog().map(plan => plan.prices.find(price => price.interval === 'year')?.amount_minor ?? null);
  yearly.paid_entry_annual_v1 = 3900;
  delete yearly.highest_paid_annual_v1;
  clock += 60_000;
  assert.deepEqual(yearPrices(), [null, 4900, 9900]);
  await runtime.settled();
  clock += 5 * 60_000;
  yearPrices();
  await runtime.settled();
  assert.deepEqual(yearPrices(), [null, 3900, null]);
  assert.deepEqual(runtime.planCatalog().map(plan => plan.prices.map(price => price.interval)), [[], ['month', 'year'], ['month']]);
});

test('a Polar discount reaches the catalog with its full price, so the card shows what the payment page shows', async () => {
  const yearly = { paid_entry_annual_v1: { amountMinor: 4900, listMinor: 8388, firstYearOnly: true }, highest_paid_annual_v1: 11999 };
  const runtime = createWebBillingRuntime({ env: yearlyEnv(), adapterFactory: input => fakeAdapter(input, { yearly }) });
  await runtime.initialize();
  const year = runtime.planCatalog().map(plan => plan.prices.find(price => price.interval === 'year') ?? null);
  assert.deepEqual(year[1], { amount_minor: 4900, currency: 'usd', interval: 'year', offer_id: 'paid_entry_annual_v1', list_amount_minor: 8388, discount_first_year: true });
  assert.deepEqual(year[2], { amount_minor: 11999, currency: 'usd', interval: 'year', offer_id: 'highest_paid_annual_v1' });
});

test('the beta price of an offer reaches the catalog beside its normal price; an offer without one is unchanged', async () => {
  const yearly = { paid_entry_annual_v1: { amountMinor: 4900, listMinor: 8388, firstYearOnly: true }, highest_paid_annual_v1: 11999 };
  const beta = { paid_entry_annual_v1: { amountMinor: 2516, listMinor: 8388 }, highest_paid_annual_v1: { amountMinor: 3600, listMinor: 11999 } };
  const runtime = createWebBillingRuntime({ env: yearlyEnv(), adapterFactory: input => ({ ...fakeAdapter(input, { yearly }), betaPrice: offerId => beta[offerId] || null }) });
  // Before Polar is verified nothing of the provider shows, the beta price included.
  assert.equal(runtime.planCatalog().some(plan => plan.prices.some(price => 'beta_amount_minor' in price)), false);
  await runtime.initialize();
  const [, entry, highest] = runtime.planCatalog();
  assert.deepEqual(entry.prices, [
    { amount_minor: 699, currency: 'usd', interval: 'month', offer_id: 'paid_entry_monthly_v1' },
    { amount_minor: 4900, currency: 'usd', interval: 'year', offer_id: 'paid_entry_annual_v1', list_amount_minor: 8388, discount_first_year: true, beta_amount_minor: 2516 },
  ]);
  assert.deepEqual(highest.prices.map(price => [price.interval, price.beta_amount_minor]), [['month', undefined], ['year', 3600]]);
});

test('a half-configured or duplicate yearly product stops billing; a yearly price that cannot be read only hides yearly', async () => {
  for (const [testEnv, code] of [
    [{ ...yearlyEnv(), POLAR_SANDBOX_PAID_ENTRY_ANNUAL_PRODUCT_ID: 'prod_entry' }, 'POLAR_SANDBOX_MAPPING_DUPLICATE'],
  ]) {
    const runtime = createWebBillingRuntime({ env: testEnv, adapterFactory: fakeAdapter });
    assert.deepEqual(await runtime.initialize(), { ready: false, failureCode: code });
  }
  const runtime = createWebBillingRuntime({ env: yearlyEnv(), adapterFactory: input => fakeAdapter(input, { yearly: { paid_entry_annual_v1: 4900 } }) });
  assert.deepEqual(await runtime.initialize(), { ready: true, failureCode: null });
  assert.deepEqual(runtime.planCatalog().map(plan => plan.prices.map(price => price.interval)), [[], ['month', 'year'], ['month']]);
  assert.throws(() => runtime.getCheckoutOffer('highest_paid_annual_v1'), { code: 'BILLING_OFFER_PRICE_UNKNOWN' });
});

test('organization filter is optional for Web startup', async () => {
  const runtime = createWebBillingRuntime({
    env: { ...env(), POLAR_SANDBOX_ORGANIZATION_ID: '' },
    adapterFactory: fakeAdapter,
  });
  assert.equal((await runtime.initialize()).ready, true);
});

test('Web commerce startup does not require the STEP 9 webhook secret', async () => {
  const runtime = createWebBillingRuntime({
    env: { ...env(), POLAR_SANDBOX_WEBHOOK_SECRET: '' },
    adapterFactory: fakeAdapter,
  });
  assert.equal((await runtime.initialize()).ready, true);
});

test('incomplete, duplicate, production, and mismatched sandbox mapping all fail closed', async () => {
  for (const testEnv of [
    { ...env(), POLAR_SANDBOX_ACCESS_TOKEN: '' },
    { ...env(), POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRODUCT_ID: '' },
    { ...env(), POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRODUCT_ID: 'prod_entry' },
    { ...env(), BILLING_PROVIDER_ENVIRONMENT: 'production' },
    { ...env(), BILLING_PROVIDER_ENVIRONMENT: '' },
  ]) {
    const runtime = createWebBillingRuntime({ env: testEnv, adapterFactory: fakeAdapter });
    assert.equal((await runtime.initialize()).ready, false);
    assert.throws(() => runtime.provider(), WebBillingUnavailableError);
  }
  const runtime = createWebBillingRuntime({
    env: env(),
    adapterFactory: input => fakeAdapter(input, { mismatch: 'highest_paid_monthly_v1' }),
  });
  assert.deepEqual(await runtime.initialize(), { ready: false, failureCode: 'WEB_BILLING_MAPPING_MISMATCH' });
  assert.throws(() => runtime.getCheckoutOffer('paid_entry_monthly_v1'));
});

test('/plans/catalog uses the server commercial catalog and exposes no private provider fields', async () => {
  const runtime = createWebBillingRuntime({ env: env(), adapterFactory: fakeAdapter });
  await runtime.initialize();
  const app = express();
  app.get('/plans/catalog', createPlanCatalogHandler({
    usesPostgresAccess: () => true,
    webPlanCatalog: runtime.planCatalog,
    legacyPlanCatalog: () => { throw new Error('legacy catalog must not serve Web PostgreSQL'); },
    codePolicy: { existing_user_default_days: 7, welcome: {}, code_types: [] },
  }));
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/plans/catalog`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.plans.map(plan => plan.price.amount_minor), [0, 699, 1199]);
    assert.deepEqual(body.plans.map(plan => plan.quotas.max_beats), [20, 100, null]);
    for (const forbidden of ['polar_oat_private_test', 'whsec_private_test', 'prod_entry', 'price_entry', 'providerMapping']) {
      assert.equal(JSON.stringify(body).includes(forbidden), false);
    }
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
