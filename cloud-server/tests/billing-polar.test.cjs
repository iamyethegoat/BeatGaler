'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { POLAR_API_VERSION, POLAR_SDK_VERSION, PolarConfigError, PolarAdapterError, readPolarSandboxConfig } = require('../billing-polar-config');
const { activeDiscount } = require('../billing-polar-prices');
const { createPinnedSandboxClient, createPolarSandboxAdapter } = require('../billing-polar');

function env() {
  return {
    POLAR_SANDBOX_ACCESS_TOKEN: 'polar_oat_sandbox_test',
    POLAR_SANDBOX_WEBHOOK_SECRET: 'whsec_test',
    POLAR_SANDBOX_ORGANIZATION_ID: 'org_test',
    POLAR_SANDBOX_PAID_ENTRY_MONTHLY_PRODUCT_ID: 'prod_paid',
    POLAR_SANDBOX_PAID_ENTRY_MONTHLY_PRICE_ID: 'price_paid',
    POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRODUCT_ID: 'prod_high',
    POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRICE_ID: 'price_high',
  };
}

function fakeClient(calls) {
  return {
    products: {
      list: async input => (calls.products = input, { items: [] }),
      get: async id => {
        calls.productGet = id;
        const high = id === 'prod_high';
        return {
          id,
          organization_id: 'org_test',
          recurring_interval: 'month',
          recurring_interval_count: 1,
          is_archived: false,
          prices: [{
            id: high ? 'price_high' : 'price_paid',
            amount_type: 'fixed',
            price_currency: 'usd',
            price_amount: high ? 1199 : 699,
          }],
        };
      },
    },
    checkouts: { create: async input => (calls.checkout = input, { id: 'co_1', url: 'https://sandbox.polar.sh/checkout/co_1' }) },
    customerSessions: { create: async input => (calls.portal = input, { customer_portal_url: 'https://sandbox.polar.sh/portal/session' }) },
    customers: {
      get: async id => ({ id }),
      getExternal: async id => ({ external_id: id }),
    },
    subscriptions: { get: async id => ({ id }) },
    payments: { get: async id => ({ id }) },
  };
}

function adapter(calls = {}) {
  return createPolarSandboxAdapter({
    config: readPolarSandboxConfig(env()),
    client: fakeClient(calls),
    webhooks: { validateEvent: async (body, headers, secret) => (calls.webhook = { body, headers, secret }, { type: 'order.paid', data: { id: 'order_1' } }) },
  });
}

test('pins Polar SDK and API version for sandbox', () => {
  assert.equal(POLAR_SDK_VERSION, '1.0.0-alpha.20');
  assert.equal(POLAR_API_VERSION, '2026-04');
});

test('pinned client is always created against Polar sandbox and API 2026-04', () => {
  let options = null;
  const sdk = { createPolar: input => (options = input, { ok: true }) };
  const config = readPolarSandboxConfig(env());
  createPinnedSandboxClient({ config, sdk });
  assert.equal(options.environment, 'sandbox');
  assert.equal(options.version, '2026-04');
  assert.equal(options.accessToken, 'polar_oat_sandbox_test');
});

test('sandbox config uses sandbox-only credential names and requires both monthly mappings', () => {
  const config = readPolarSandboxConfig(env());
  assert.equal(config.environment, 'sandbox');
  assert.equal(config.providerMappings.paid_entry_monthly_v1.productId, 'prod_paid');
  assert.throws(() => readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_ACCESS_TOKEN: '' }), PolarConfigError);
  assert.equal(readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_WEBHOOK_SECRET: '' }).webhookSecret, null);
  assert.equal(readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_ORGANIZATION_ID: '' }).organizationId, null);
  assert.throws(() => readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_HIGHEST_PAID_MONTHLY_PRICE_ID: '' }), PolarConfigError);
});

test('checkout resolves Polar product server-side and never grants access from redirect', async () => {
  const calls = {};
  const result = await adapter(calls).createCheckout({
    offerId: 'paid_entry_monthly_v1',
    userId: 'user_123',
    email: 'user@example.com',
    successUrl: 'https://app.example.com/billing/success',
    returnUrl: 'https://app.example.com/settings',
    productId: 'attacker_product',
    priceId: 'attacker_price',
  });
  assert.equal(calls.productGet, 'prod_paid');
  assert.equal(calls.checkout.product_price_id, 'price_paid');
  assert.equal(calls.checkout.products, undefined);
  assert.equal(calls.checkout.external_customer_id, 'user_123');
  assert.equal(calls.checkout.allow_trial, false);
  assert.equal(calls.checkout.embed_origin, 'https://app.example.com');
  assert.equal(calls.checkout.metadata.beatgaler_provider_price_id, 'price_paid');
  assert.equal(result.entitlementGranted, false);
  assert.equal(result.providerProductId, 'prod_paid');
});

test('checkout fails closed when Polar sandbox price no longer matches BeatGaler catalog', async () => {
  const calls = {};
  const client = fakeClient(calls);
  client.products.get = async id => ({
    id,
    organization_id: 'org_test',
    recurring_interval: 'month',
    prices: [{ id: 'price_paid', amount_type: 'fixed', price_currency: 'usd', price_amount: 700 }],
  });
  const a = createPolarSandboxAdapter({
    config: readPolarSandboxConfig(env()),
    client,
    webhooks: { validateEvent: async () => ({ type: 'order.paid' }) },
  });
  await assert.rejects(
    () => a.createCheckout({
      offerId: 'paid_entry_monthly_v1',
      userId: 'user_123',
      successUrl: 'https://app.example.com/billing/success',
      returnUrl: 'https://app.example.com/settings',
    }),
    error => error instanceof PolarConfigError && error.code === 'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
  );
  assert.equal(calls.checkout, undefined);
});

test('monthly mapping preflight rejects wrong organization, interval and archived price', async () => {
  for (const change of [
    product => { product.organization_id = 'other_org'; },
    product => { product.recurring_interval = 'year'; },
    product => { product.prices[0].is_archived = true; },
  ]) {
    const calls = {};
    const client = fakeClient(calls);
    const getProduct = client.products.get;
    client.products.get = async id => {
      const product = await getProduct(id);
      change(product);
      return product;
    };
    const provider = createPolarSandboxAdapter({
      config: readPolarSandboxConfig(env()),
      client,
      webhooks: { validateEvent: async () => ({ type: 'order.paid' }) },
    });
    await assert.rejects(() => provider.validateOfferMapping('paid_entry_monthly_v1'),
      { code: 'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH' });
    assert.equal(calls.checkout, undefined);
  }
});

test('an unmapped yearly offer cannot be bought', async () => {
  await assert.rejects(
    () => adapter({}).createCheckout({
      offerId: 'paid_entry_annual_v1',
      userId: 'user_123',
      successUrl: 'https://app.example.com/billing/success',
      returnUrl: 'https://app.example.com/settings',
    }),
    { code: 'BILLING_OFFER_PROVIDER_UNCONFIGURED' },
  );
});

// A yearly product whose price the owner changes in Polar: the price is read from the product, never fixed here.
function yearlyAdapter(calls, product, { discounts = null, net = null } = {}) {
  const client = fakeClient(calls);
  const monthly = client.products.get;
  client.products.get = async id => (id === 'prod_entry_year' ? product() : monthly(id));
  if (discounts) client.discounts = { list: async () => { const items = discounts(); if (items instanceof Error) throw items; return { items }; } };
  if (net) client.checkouts.create = async input => (calls.checkout = input, { id: 'co_1', url: 'https://sandbox.polar.sh/checkout/co_1', net_amount: net(input) });
  return createPolarSandboxAdapter({
    config: readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_PAID_ENTRY_ANNUAL_PRODUCT_ID: 'prod_entry_year' }),
    client,
    webhooks: { validateEvent: async () => ({ type: 'order.paid' }) },
  });
}
const yearProduct = prices => ({ id: 'prod_entry_year', organization_id: 'org_test', recurring_interval: 'year', recurring_interval_count: 1, is_archived: false, prices });
const usd = (id, amount, extra = {}) => ({ id, amount_type: 'fixed', price_currency: 'usd', price_amount: amount, ...extra });
const checkoutInput = { offerId: 'paid_entry_annual_v1', userId: 'user_123', successUrl: 'https://app.example.com/billing/success', returnUrl: 'https://app.example.com/settings' };

test('a yearly offer sells the Polar product\'s one active USD price and follows a change made in Polar', async () => {
  const calls = {};
  let prices = [usd('price_old', 6900, { is_archived: true }), usd('price_year_49', 4900)];
  const a = yearlyAdapter(calls, () => yearProduct(prices));
  // Before its price is read, a yearly offer is not offered at any amount.
  assert.throws(() => a.getCheckoutOffer('paid_entry_annual_v1'), { code: 'BILLING_OFFER_PRICE_UNKNOWN' });
  await a.refreshOfferPrices();
  assert.equal(a.offerPrice('paid_entry_annual_v1').amountMinor, 4900);
  assert.equal(a.getCheckoutOffer('paid_entry_annual_v1').amountMinor, 4900);
  await a.createCheckout(checkoutInput);
  assert.equal(calls.checkout.product_price_id, 'price_year_49');
  assert.equal(calls.checkout.metadata.beatgaler_provider_price_id, 'price_year_49');

  // The owner sets a discount in Polar: a checkout started at the old price stops instead of charging the new one…
  prices = [usd('price_year_49', 4900, { is_archived: true }), usd('price_year_39', 3900)];
  calls.checkout = undefined;
  await assert.rejects(() => a.createCheckout(checkoutInput), { code: 'BILLING_OFFER_PRICE_CHANGED' });
  assert.equal(calls.checkout, undefined);
  // …and the next one is offered, and charged, at the new price.
  assert.equal(a.getCheckoutOffer('paid_entry_annual_v1').amountMinor, 3900);
  await a.createCheckout(checkoutInput);
  assert.equal(calls.checkout.product_price_id, 'price_year_39');
});

test('a yearly product with no active USD price, two of them or a monthly cadence is not sold', async () => {
  for (const product of [
    yearProduct([usd('price_a', 4900, { is_archived: true })]),
    yearProduct([usd('price_a', 4900), usd('price_b', 3900)]),
    yearProduct([{ ...usd('price_a', 4900), price_currency: 'eur' }]),
    yearProduct([usd('price_a', 0)]),
    { ...yearProduct([usd('price_a', 4900)]), recurring_interval: 'month' },
  ]) {
    const a = yearlyAdapter({}, () => product);
    await a.refreshOfferPrices();
    assert.equal(a.offerPrice('paid_entry_annual_v1'), null);
    assert.throws(() => a.getCheckoutOffer('paid_entry_annual_v1'), { code: 'BILLING_OFFER_PRICE_UNKNOWN' });
  }
});

test('portal uses BeatGaler external user id and returns provider URL', async () => {
  const calls = {};
  const result = await adapter(calls).createCustomerPortal({ userId: 'user_123', returnUrl: 'https://app.example.com/settings' });
  assert.deepEqual(calls.portal, { external_customer_id: 'user_123', return_url: 'https://app.example.com/settings' });
  assert.equal(result.url, 'https://sandbox.polar.sh/portal/session');
});

test('products are queried in sandbox organization context', async () => {
  const calls = {};
  await adapter(calls).listProducts({ page: 2, limit: 50 });
  assert.deepEqual(calls.products, { organization_id: 'org_test', page: 2, limit: 50 });
});

test('webhook verification receives raw body, normalized headers and sandbox secret', async () => {
  const calls = {};
  const raw = Buffer.from('{"type":"order.paid"}');
  const result = await adapter(calls).verifyWebhook({
    rawBody: raw,
    headers: { 'Webhook-Id': 'msg_1', 'Webhook-Timestamp': '123', 'Webhook-Signature': 'v1,abc' },
  });
  assert.ok(calls.webhook.body instanceof Uint8Array);
  assert.equal(calls.webhook.headers['webhook-id'], 'msg_1');
  assert.equal(calls.webhook.secret, 'whsec_test');
  assert.equal(result.type, 'order.paid');
});

test('invalid webhook signature is fail-closed', async () => {
  const calls = {};
  const a = createPolarSandboxAdapter({
    config: readPolarSandboxConfig(env()),
    client: fakeClient(calls),
    webhooks: { validateEvent: async () => { throw new Error('bad signature'); } },
  });
  await assert.rejects(
    () => a.verifyWebhook({ rawBody: '{}', headers: { 'webhook-id':'x','webhook-timestamp':'1','webhook-signature':'x' } }),
    error => error instanceof PolarAdapterError && error.code === 'POLAR_SANDBOX_WEBHOOK_INVALID',
  );
});

test('commerce works without webhook secret while webhook verification fails closed', async () => {
  const calls = {};
  const a = createPolarSandboxAdapter({
    config: readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_WEBHOOK_SECRET: '' }),
    client: fakeClient(calls),
  });
  const offer = await a.validateOfferMapping('paid_entry_monthly_v1');
  assert.equal(offer.amountMinor, 699);
  assert.equal(offer.interval, 'month');
  await assert.rejects(
    () => a.verifyWebhook({ rawBody: '{}', headers: {} }),
    { code: 'POLAR_SANDBOX_WEBHOOK_CONFIG_INVALID' },
  );
});

test('customer, subscription and payment lookups expose narrow provider primitives', async () => {
  const a = adapter({});
  assert.equal((await a.getCustomer('cus_1')).id, 'cus_1');
  assert.equal((await a.getCustomerByExternalId('user_123')).external_id, 'user_123');
  assert.equal((await a.getSubscription('sub_1')).id, 'sub_1');
  assert.equal((await a.getPayment('pay_1')).id, 'pay_1');
});

// Polar discounts on the yearly product: full price in Polar, an automatic discount applied at the payment, shown in the app.
const AT = Date.parse('2026-12-22T12:00:00Z');
const discount = (fields) => ({ id: 'dis_1', type: 'percentage', basis_points: 4158, duration: 'once', code: null,
  starts_at: null, ends_at: null, max_redemptions: null, redemptions_count: 0, products: [{ id: 'prod_entry_year' }], ...fields });

test('the automatic discount is the code-less, live one limited to the yearly product; the largest wins', () => {
  const pick = (items) => activeDiscount(items, { productId: 'prod_entry_year', currency: 'usd', listMinor: 8388, at: AT });
  assert.deepEqual(pick([discount()]), { id: 'dis_1', saveMinor: 3488, firstYearOnly: true });
  assert.deepEqual(pick([discount({ duration: 'forever', type: 'fixed', basis_points: undefined, amounts: { usd: 3488 } })]),
    { id: 'dis_1', saveMinor: 3488, firstYearOnly: false });
  for (const ignored of [
    discount({ code: 'XMAS' }), discount({ products: [] }), discount({ products: [{ id: 'prod_entry' }] }),
    discount({ starts_at: '2026-12-23T00:00:00Z' }), discount({ ends_at: '2026-12-22T11:00:00Z' }),
    discount({ max_redemptions: 10, redemptions_count: 10 }), discount({ type: 'fixed', basis_points: undefined, amounts: { eur: 100 }, currency: 'eur', amount: 100 }),
  ]) assert.equal(pick([ignored]), null);
  assert.equal(pick([discount({ id: 'small', basis_points: 1000 }), discount({ id: 'big', basis_points: 5000 })]).id, 'big');
  assert.equal(pick([discount({ type: 'fixed', basis_points: undefined, amounts: { usd: 99999 } })]).saveMinor, 8388);
});

test('a yearly checkout carries the Polar discount the app showed, and a discount gone or added stops it', async () => {
  const calls = {};
  let items = [discount()];
  const a = createPolarSandboxAdapter({
    config: readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_PAID_ENTRY_ANNUAL_PRODUCT_ID: 'prod_entry_year' }),
    client: Object.assign(fakeClient(calls), {
      products: { list: async () => ({ items: [] }), get: async id => (id === 'prod_entry_year' ? yearProduct([usd('price_full', 8388)]) : fakeClient({}).products.get(id)) },
      discounts: { list: async () => ({ items }) },
    }),
    webhooks: { validateEvent: async () => ({ type: 'order.paid' }) },
    now: () => AT,
  });
  await a.refreshOfferPrices();
  assert.deepEqual(pick(a.offerPrice('paid_entry_annual_v1')), { listMinor: 8388, amountMinor: 4900, discountId: 'dis_1', firstYearOnly: true });
  await a.createCheckout(checkoutInput);
  assert.equal(calls.checkout.product_price_id, 'price_full');
  assert.equal(calls.checkout.discount_id, 'dis_1');
  // The owner ends the discount in Polar: the checkout at 49 is not opened, and the full price shows next.
  items = [];
  calls.checkout = undefined;
  await assert.rejects(() => a.createCheckout(checkoutInput), { code: 'BILLING_OFFER_PRICE_CHANGED' });
  assert.equal(calls.checkout, undefined);
  assert.deepEqual(pick(a.offerPrice('paid_entry_annual_v1')), { listMinor: 8388, amountMinor: 8388, discountId: null, firstYearOnly: false });
  await a.createCheckout(checkoutInput);
  assert.equal(calls.checkout.discount_id, undefined);
});

function pick(entry) { return entry && { listMinor: entry.listMinor, amountMinor: entry.amountMinor, discountId: entry.discountId, firstYearOnly: entry.firstYearOnly }; }

test('discounts that cannot be read leave the full price; Polar\'s own rounding wins over ours', async () => {
  const calls = {};
  const failing = yearlyAdapter(calls, () => yearProduct([usd('price_full', 8388)]), { discounts: () => new Error('no scope') });
  await failing.refreshOfferPrices();
  assert.equal(failing.offerPrice('paid_entry_annual_v1').amountMinor, 8388);
  // Polar computes 4899 where we computed 4900: that payment page is not handed out, and 4899 is shown and charged next.
  const a = yearlyAdapter(calls, () => yearProduct([usd('price_full', 8388)]), {
    discounts: () => [discount()], net: input => (input.discount_id ? 4899 : 8388) });
  await a.refreshOfferPrices();
  assert.equal(a.offerPrice('paid_entry_annual_v1').amountMinor, 4900);
  await assert.rejects(() => a.createCheckout(checkoutInput), { code: 'BILLING_OFFER_PRICE_CHANGED' });
  assert.equal(a.offerPrice('paid_entry_annual_v1').amountMinor, 4899);
  await a.refreshOfferPrices();
  assert.equal(a.offerPrice('paid_entry_annual_v1').amountMinor, 4899);
  const opened = await a.createCheckout(checkoutInput);
  assert.equal(opened.id, 'co_1');
});


// Beta testers: the discount named in POLAR_BETA_DISCOUNT_ID gives a second price (betaPrice) to the offers whose product Polar
// limits it to (here, as the owner's: both yearly ones), which a checkout marked `betaTester` charges. Who is a beta tester, and when, is the checkout service's decision.
const BETA_AT = Date.parse('2027-04-02T12:00:00Z');
const betaDiscount = fields => discount({ id: 'dis_beta', basis_points: 7000, duration: 'repeating', products: [{ id: 'prod_entry_year' }, { id: 'prod_high_year' }], ...fields });
const betaAdapter = (calls, { beta = 'dis_beta', items = () => [betaDiscount()], net = () => undefined, at = () => BETA_AT } = {}) => {
  calls.created = [];
  return createPolarSandboxAdapter({
    config: readPolarSandboxConfig({ ...env(), POLAR_SANDBOX_PAID_ENTRY_ANNUAL_PRODUCT_ID: 'prod_entry_year', POLAR_SANDBOX_HIGHEST_PAID_ANNUAL_PRODUCT_ID: 'prod_high_year', ...(beta ? { POLAR_BETA_DISCOUNT_ID: beta } : {}) }),
    client: Object.assign(fakeClient(calls), {
      products: { list: async () => ({ items: [] }), get: async id => (id === 'prod_entry_year' ? yearProduct([usd('price_full', 8388)]) : id === 'prod_high_year' ? { ...yearProduct([usd('price_studio', 14388)]), id } : fakeClient({}).products.get(id)) },
      discounts: { list: async () => ({ items: items() }) },
      checkouts: { create: async input => (calls.created.push(input.discount_id ?? null), { id: `co_${calls.created.length}`, url: 'https://sandbox.polar.sh/checkout/co', net_amount: net(input) }) },
    }),
    webhooks: { validateEvent: async () => ({ type: 'order.paid' }) },
    now: at,
  });
};
const monthlyInput = { ...checkoutInput, offerId: 'paid_entry_monthly_v1' };

const allBetaPrices = a => ['paid_entry_monthly_v1', 'highest_paid_monthly_v1', 'paid_entry_annual_v1', 'highest_paid_annual_v1'].map(id => a.betaPrice(id)?.amountMinor ?? null);

test('the beta price exists for the products Polar limits the discount to, whatever the plan; without a list, for all', async () => {
  const a = betaAdapter({});
  assert.deepEqual(allBetaPrices(a), [null, null, null, null]); // not read yet
  await a.refreshOfferPrices();
  assert.deepEqual(allBetaPrices(a), [null, null, 2516, 4316]);
  assert.deepEqual(a.betaPrice('highest_paid_annual_v1'), { amountMinor: 4316, listMinor: 14388 });
  for (const [products, prices] of [[[{ id: 'prod_paid' }], [210, null, null, null]], [['prod_high_year'], [null, null, null, 4316]], [[{ id: 'another' }], [null, null, null, null]],
    [[], [210, 360, 2516, 4316]], [undefined, [210, 360, 2516, 4316]], [null, [210, 360, 2516, 4316]]]) {
    const limited = betaAdapter({}, { items: () => [betaDiscount({ products })] });
    await limited.refreshOfferPrices();
    assert.deepEqual(allBetaPrices(limited), prices, JSON.stringify(products));
  }
  // A code for the buyer to type changes nothing: it is the discount named in the configuration.
  const coded = betaAdapter({}, { items: () => [betaDiscount({ code: 'any' })] });
  await coded.refreshOfferPrices();
  assert.deepEqual(allBetaPrices(coded), [null, null, 2516, 4316]);
  assert.equal(a.betaPrice('nope'), null);
  // It is never the automatic discount of the offer, even limited to its product and without a code.
  assert.deepEqual(pick(a.offerPrice('paid_entry_annual_v1')), { listMinor: 8388, amountMinor: 8388, discountId: null, firstYearOnly: false });
});

test('a checkout marked betaTester carries the beta discount and its price; any other checkout does not', async () => {
  const calls = {};
  const a = betaAdapter(calls, { net: input => (input.discount_id === 'dis_beta' ? (input.product_price_id === 'price_full' ? 2516 : 4316) : undefined) });
  await a.refreshOfferPrices();
  await a.createCheckout({ ...checkoutInput, betaTester: true });
  await a.createCheckout({ ...checkoutInput, offerId: 'highest_paid_annual_v1', betaTester: true });
  await a.createCheckout(monthlyInput);
  await a.createCheckout({ ...checkoutInput, betaTester: false });
  // An offer without a beta price is never opened as a beta checkout.
  await assert.rejects(() => a.createCheckout({ ...monthlyInput, betaTester: true }), { code: 'BILLING_OFFER_PRICE_CHANGED' });
  assert.deepEqual(calls.created, ['dis_beta', 'dis_beta', null, null]);
});

test('no beta price without the variable, once Polar ends the discount, or when it cannot be read', async () => {
  const calls = {};
  assert.equal(readPolarSandboxConfig(env()).betaDiscountId, null);
  const unset = betaAdapter(calls, { beta: null });
  await unset.refreshOfferPrices();
  assert.deepEqual(allBetaPrices(unset), [null, null, null, null]);
  await assert.rejects(() => unset.createCheckout({ ...checkoutInput, betaTester: true }), { code: 'BILLING_OFFER_PRICE_CHANGED' });
  await unset.createCheckout(monthlyInput);
  assert.deepEqual(calls.created, [null]);

  let at = BETA_AT;
  const dated = betaAdapter({}, { items: () => [betaDiscount({ starts_at: '2027-04-01T00:00:00Z', ends_at: '2027-04-15T00:00:00Z' })], at: () => at });
  await dated.refreshOfferPrices();
  assert.equal(dated.betaPrice('highest_paid_annual_v1').amountMinor, 4316);
  at = Date.parse('2027-04-15T00:00:00Z');
  assert.equal(dated.betaPrice('highest_paid_annual_v1'), null);
  at = Date.parse('2027-03-31T23:00:00Z');
  assert.equal(dated.betaPrice('highest_paid_annual_v1'), null);

  const gone = betaAdapter({}, { items: () => [] });
  await gone.refreshOfferPrices();
  assert.equal(gone.betaPrice('paid_entry_annual_v1'), null);
});

test('a beta price is never above the price everyone gets, and Polar\'s own rounding wins over ours', async () => {
  // The yearly offer shows 49.00 to everyone (its automatic 41.58 %); a beta discount of 30 % would be 58.72: no beta price.
  const small = betaAdapter({}, { items: () => [discount(), betaDiscount({ basis_points: 3000 })] });
  await small.refreshOfferPrices();
  assert.equal(small.offerPrice('paid_entry_annual_v1').amountMinor, 4900);
  assert.equal(small.betaPrice('paid_entry_annual_v1'), null);
  assert.equal(small.betaPrice('highest_paid_annual_v1').amountMinor, 10072);

  // Polar charges 2517 where we computed 2516: that payment page is not handed out, and 2517 is shown and charged next.
  const calls = {};
  const a = betaAdapter(calls, { net: input => (input.discount_id === 'dis_beta' ? 2517 : undefined) });
  await a.refreshOfferPrices();
  await assert.rejects(() => a.createCheckout({ ...checkoutInput, betaTester: true }), { code: 'BILLING_OFFER_PRICE_CHANGED' });
  assert.equal(a.betaPrice('paid_entry_annual_v1').amountMinor, 2517);
  assert.equal((await a.createCheckout({ ...checkoutInput, betaTester: true })).id, 'co_2');
});
