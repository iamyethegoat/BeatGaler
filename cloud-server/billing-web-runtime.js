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

/** How long a yearly price read from Polar is shown before it is read again (a price changed in Polar shows after this). */
const PROVIDER_PRICE_TTL_MS = 5 * 60_000;

class WebBillingUnavailableError extends Error {
  constructor(code = 'WEB_BILLING_UNAVAILABLE') {
    super('Web billing is unavailable.');
    this.name = 'WebBillingUnavailableError';
    this.code = code;
  }
}

// A discounted yearly price also carries its full price (`list_amount_minor`, Polar's product price) and whether the
// discount is only for the first year, so the card shows the same discount Polar's payment page shows.
const publicPrice = (offer, currency) => ({
  amount_minor: offer.amountMinor, currency, interval: offer.interval, offer_id: offer.id,
  ...(offer.listMinor > offer.amountMinor ? { list_amount_minor: offer.listMinor, discount_first_year: Boolean(offer.firstYearOnly) } : {}),
  // What a beta tester pays inside the beta discount window (the Web shows it only to them; the checkout checks who buys).
  ...(offer.betaMinor ? { beta_amount_minor: offer.betaMinor } : {}),
});

// `prices`: one entry per interval the plan can be bought with (monthly first). A yearly price shows only while its Polar
// price is known. `price` is the monthly one, kept for pages loaded before yearly billing existed. `priced(offer)` gives the
// offer with the amount sold now, or null when it is not on sale.
function publicPlanCatalog(catalog, priced) {
  return Object.values(BILLING_V1_ACCESS_CATALOG).map(plan => {
    const offers = [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS].map(id => catalog.offers[id])
      .filter(offer => offer && offer.planId === plan.id).map(priced).filter(Boolean)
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
        max_quick_packs: plan.quotas.max_quick_packs,
        youtube_uploads_per_month: plan.quotas.youtube_uploads_per_month,
      },
      price: monthly ? publicPrice(monthly, catalog.currency)
        : { amount_minor: 0, currency: catalog.currency, interval: null, offer_id: null },
      prices: offers.map(offer => publicPrice(offer, catalog.currency)),
    };
  });
}

function createWebBillingRuntime({ env = requiredEnv(), adapterFactory = createPolarLifecycleAdapter, now = Date.now } = {}) {
  // The public V1 contract is available even if provider configuration is absent.
  let catalog = createCommercialCatalog({ environment: 'sandbox' });
  let adapter = null;
  let ready = false;
  let failureCode = 'WEB_BILLING_NOT_INITIALIZED';
  let pricesReadAt = 0;
  let refreshing = null;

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
      // The monthly offers are checked against Polar before anything is sold: a wrong price or product stops billing
      // instead of charging another amount than the plans screen shows.
      for (const offerId of REQUIRED_OFFERS) {
        const verified = await provider.validateOfferMapping(offerId);
        const expected = getCheckoutReadyOffer(configuredCatalog, offerId);
        if (verified?.offerId !== offerId || verified.productId !== expected.providerMapping.productId ||
            verified.priceId !== expected.providerMapping.priceId || verified.currency !== expected.currency ||
            verified.amountMinor !== expected.amountMinor || verified.interval !== expected.interval) {
          throw new WebBillingUnavailableError('WEB_BILLING_MAPPING_MISMATCH');
        }
      }
      // A yearly offer takes its price from Polar. One whose price cannot be read is simply not sold; monthly stays on.
      if (typeof provider.refreshOfferPrices !== 'function' || typeof provider.offerPrice !== 'function') {
        throw new WebBillingUnavailableError('WEB_BILLING_PROVIDER_INVALID');
      }
      await provider.refreshOfferPrices();
      pricesReadAt = now();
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
    getCheckoutReadyOffer(catalog, offerId);
    return provider().getCheckoutOffer(offerId);
  }

  return Object.freeze({
    initialize,
    // Before Polar is verified the monthly prices still show (the public V1 contract), without checkout. Yearly prices are
    // Polar's, read again in the background once they are older than PROVIDER_PRICE_TTL_MS.
    planCatalog: () => {
      if (ready && !refreshing && now() - pricesReadAt >= PROVIDER_PRICE_TTL_MS) {
        refreshing = adapter.refreshOfferPrices().catch(() => {}).finally(() => { pricesReadAt = now(); refreshing = null; });
      }
      const sold = offer => {
        if (!offer.salesEnabled) return null;
        if (!offer.priceFromProvider) return ready ? (offer.checkoutReady ? offer : null) : offer.interval === 'month' ? offer : null;
        const price = ready && offer.checkoutReady ? adapter.offerPrice(offer.id) : null;
        return price ? { ...offer, amountMinor: price.amountMinor, listMinor: price.listMinor, firstYearOnly: price.firstYearOnly } : null;
      };
      return publicPlanCatalog(catalog, offer => {
        const shown = sold(offer);
        const beta = shown && ready && typeof adapter.betaPrice === 'function' ? adapter.betaPrice(offer.id) : null;
        return beta ? { ...shown, betaMinor: beta.amountMinor } : shown;
      }).map(plan => ({ ...plan, checkout_available: ready && plan.prices.length > 0 }));
    },
    /** Waits for a background price read, if one runs (tests and the preflight). */
    settled: () => refreshing || Promise.resolve(),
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
