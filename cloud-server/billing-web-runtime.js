'use strict';

const { getRuntimeEnv, requiredEnv } = require('./runtime-env');
const { BILLING_V1_ACCESS_CATALOG } = require('./plan-definitions');
const { createCommercialCatalog, getCheckoutReadyOffer } = require('./billing-commercial-catalog');
const {
  REQUIRED_OFFERS,
  OPTIONAL_OFFERS,
  readPolarSandboxConfig,
  readPolarProductionConfig,
  createSandboxCommercialCatalog,
  createProductionCommercialCatalog,
} = require('./billing-polar-sandbox');
const { createPolarLifecycleAdapter } = require('./billing-polar-lifecycle-adapter');

class WebBillingUnavailableError extends Error {
  constructor(code = 'WEB_BILLING_UNAVAILABLE') {
    super('Web billing is unavailable.');
    this.name = 'WebBillingUnavailableError';
    this.code = code;
  }
}

const publicPrice = (offer, currency) => ({
  amount_minor: offer.amountMinor, currency, interval: offer.interval, offer_id: offer.id,
});

// `prices`: one entry per interval the plan can be bought with (monthly first). A yearly price shows only once its Polar
// product is configured and verified. `price` is the monthly one, kept for pages loaded before yearly billing existed.
function publicPlanCatalog(catalog, sellable) {
  return Object.values(BILLING_V1_ACCESS_CATALOG).map(plan => {
    const offers = [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS].map(id => catalog.offers[id])
      .filter(offer => offer && offer.planId === plan.id && sellable(offer))
      .sort((a, b) => (a.interval === 'month' ? 0 : 1) - (b.interval === 'month' ? 0 : 1));
    const monthly = offers.find(offer => offer.interval === 'month') || null;
    return {
      id: plan.id,
      label: plan.label,
      entitlements: {
        upload_project: plan.capabilities.upload_project,
        early_access: plan.capabilities.early_access,
      },
      quotas: {
        max_beats: plan.quotas.max_beats,
        max_project_zip_bytes: plan.quotas.max_project_zip_bytes,
      },
      price: monthly ? publicPrice(monthly, catalog.currency)
        : { amount_minor: 0, currency: catalog.currency, interval: null, offer_id: null },
      prices: offers.map(offer => publicPrice(offer, catalog.currency)),
    };
  });
}

function createWebBillingRuntime({ env = requiredEnv(), adapterFactory = createPolarLifecycleAdapter } = {}) {
  // The public V1 contract is available even if provider configuration is absent.
  let catalog = createCommercialCatalog({ environment: 'sandbox' });
  let adapter = null;
  let ready = false;
  let failureCode = 'WEB_BILLING_NOT_INITIALIZED';

  async function initialize() {
    ready = false;
    adapter = null;
    catalog = createCommercialCatalog({ environment: 'sandbox' });
    failureCode = 'WEB_BILLING_UNAVAILABLE';
    try {
      const environment = env.BILLING_PROVIDER_ENVIRONMENT;
      if (environment !== 'sandbox' && environment !== 'production') {
        throw new WebBillingUnavailableError('WEB_BILLING_ENVIRONMENT_UNSUPPORTED');
      }
      const config = environment === 'sandbox' ? readPolarSandboxConfig(env) : readPolarProductionConfig(env);
      const configuredCatalog = environment === 'sandbox'
        ? createSandboxCommercialCatalog(config) : createProductionCommercialCatalog(config);
      const provider = adapterFactory({ environment, config, catalog: configuredCatalog });
      if (!provider || provider.provider !== 'polar' || provider.environment !== environment ||
          provider.catalog?.providerEnvironment !== environment ||
          typeof provider.validateOfferMapping !== 'function' ||
          typeof provider.createCheckout !== 'function' || typeof provider.getCheckoutOffer !== 'function') {
        throw new WebBillingUnavailableError('WEB_BILLING_PROVIDER_INVALID');
      }
      // Every configured offer is checked against Polar before anything is sold: a yearly product with the wrong price
      // stops billing here instead of charging a different amount than the plans screen shows.
      for (const offerId of [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS]) {
        if (!configuredCatalog.offers[offerId]?.providerConfigured) continue;
        const verified = await provider.validateOfferMapping(offerId);
        const expected = getCheckoutReadyOffer(configuredCatalog, offerId);
        if (verified?.offerId !== offerId || verified.productId !== expected.providerMapping.productId ||
            verified.priceId !== expected.providerMapping.priceId || verified.currency !== expected.currency ||
            verified.amountMinor !== expected.amountMinor || verified.interval !== expected.interval) {
          throw new WebBillingUnavailableError('WEB_BILLING_MAPPING_MISMATCH');
        }
      }
      catalog = configuredCatalog;
      adapter = provider;
      ready = true;
      failureCode = null;
    } catch (error) {
      // No provider exception or configuration value is exposed in logs or public responses.
      failureCode = /^(WEB_BILLING|POLAR_SANDBOX|POLAR_PRODUCTION|BILLING)_[A-Z0-9_]{1,70}$/.test(error?.code || '')
        ? error.code : 'WEB_BILLING_UNAVAILABLE';
    }
    return { ready, failureCode };
  }

  function provider() {
    if (!ready || !adapter) throw new WebBillingUnavailableError(failureCode);
    return adapter;
  }

  function getCheckoutOffer(offerId) {
    if (typeof offerId !== 'string') throw new WebBillingUnavailableError('WEB_BILLING_OFFER_INVALID');
    const offer = getCheckoutReadyOffer(catalog, offerId);
    provider();
    return offer;
  }

  return Object.freeze({
    initialize,
    // Before Polar is verified the monthly prices still show (the public V1 contract), without checkout.
    planCatalog: () => publicPlanCatalog(catalog, offer => offer.salesEnabled && (ready ? offer.checkoutReady : offer.interval === 'month'))
      .map(plan => ({ ...plan, checkout_available: ready && plan.prices.length > 0 })),
    status: () => ({ ready, failureCode }),
    // STEP 8 can inject this exact validated adapter into the durable checkout service.
    provider,
    getCheckoutOffer,
  });
}

// Runtime inicial de carga del módulo (reemplazado por configure()): mismo objeto vivo process.env.
let runtime = createWebBillingRuntime({ env: getRuntimeEnv() });

module.exports = {
  WebBillingUnavailableError,
  createWebBillingRuntime,
  configure: async options => {
    runtime = createWebBillingRuntime(options);
    return runtime.initialize();
  },
  planCatalog: () => runtime.planCatalog(),
  provider: () => runtime.provider(),
};
