'use strict';

// The Polar adapter: checkout, customer portal, lookups and webhook signature, over the pinned Polar SDK.
// Its configuration is in billing-polar-config.js and its prices and discounts in billing-polar-prices.js.

const { requiredEnv } = require('./runtime-env');
const { optionalText, normalizeHeaders } = require('./billing-safe-log');
const { getCheckoutReadyOffer } = require('./billing-commercial-catalog');
const {
  POLAR_PROVIDER,
  POLAR_ENVIRONMENT,
  POLAR_PRODUCTION_ENVIRONMENT,
  POLAR_API_VERSION,
  POLAR_SDK_PACKAGE,
  POLAR_SDK_VERSION,
  POLAR_SDK_ENTRY,
  PolarConfigError,
  PolarAdapterError,
  requiredText,
  requiredUrl,
  readPolarSandboxConfig,
  readPolarProductionConfig,
  createSandboxCommercialCatalog,
  createProductionCommercialCatalog,
  assertPolarConfig,
  assertCatalogEnvironment,
} = require('./billing-polar-config');
const { createOfferPrices } = require('./billing-polar-prices');

function loadPinnedPolarSdk() {
  try {
    return require(POLAR_SDK_ENTRY);
  } catch (error) {
    throw new PolarConfigError(
      `Pinned Polar SDK ${POLAR_SDK_PACKAGE}@${POLAR_SDK_VERSION} is not installed.`,
      'POLAR_SANDBOX_SDK_MISSING',
    );
  }
}

function createPinnedSandboxClient({ config, sdk }) {
  assertPolarConfig(config, POLAR_ENVIRONMENT);
  return createPinnedPolarClient({ config, sdk });
}

function createPinnedPolarClient({ config, sdk }) {
  if (!sdk || typeof sdk.createPolar !== 'function') {
    throw new PolarConfigError('Polar SDK createPolar() is unavailable.');
  }
  return sdk.createPolar({
    accessToken: config.accessToken,
    environment: config.environment,
    version: POLAR_API_VERSION,
  });
}

function assertService(client, serviceName, methodName) {
  const method = client?.[serviceName]?.[methodName];
  if (typeof method !== 'function') {
    throw new PolarConfigError(`Polar SDK service ${serviceName}.${methodName}() is unavailable.`);
  }
  return method.bind(client[serviceName]);
}

function normalizeRawBody(rawBody) {
  if (typeof rawBody === 'string') return rawBody;
  if (Buffer.isBuffer(rawBody)) return new Uint8Array(rawBody);
  if (rawBody instanceof Uint8Array) return rawBody;
  throw new PolarConfigError('Webhook raw body must be an unmodified string, Buffer, or Uint8Array.');
}

// Checkout, portal and webhook adapter. `extend` (the lifecycle adapter) adds its methods over the same config, catalog,
// client and call wrapper. The pinned SDK is loaded unless both the client and the webhook verifier are injected.
function createPolarAdapter(options = {}, extend = null) {
  const environment = options.environment || POLAR_ENVIRONMENT;
  if (![POLAR_ENVIRONMENT, POLAR_PRODUCTION_ENVIRONMENT].includes(environment)) {
    throw new PolarConfigError('Polar environment is unsupported.', 'POLAR_CONFIG_ENVIRONMENT_MISMATCH');
  }
  const config = options.config || (environment === POLAR_ENVIRONMENT
    ? readPolarSandboxConfig(options.env || requiredEnv())
    : readPolarProductionConfig(options.env || requiredEnv()));
  assertPolarConfig(config, environment);
  const catalog = options.catalog || (environment === POLAR_ENVIRONMENT
    ? createSandboxCommercialCatalog(config) : createProductionCommercialCatalog(config));
  assertCatalogEnvironment(catalog, environment, config);
  const sdk = options.sdk || (options.client && options.webhooks ? null : loadPinnedPolarSdk());
  const client = options.client || createPinnedPolarClient({ config, sdk });
  const webhookApi = options.webhooks || sdk?.webhooks;

  const service = (serviceName, methodName) => assertService(client, serviceName, methodName);
  const productsList = service('products', 'list');
  const productsGet = service('products', 'get');
  const checkoutCreate = service('checkouts', 'create');
  const customerSessionCreate = service('customerSessions', 'create');
  const customerGet = service('customers', 'get');
  const customerGetExternal = service('customers', 'getExternal');
  const subscriptionGet = service('subscriptions', 'get');
  const paymentGet = service('payments', 'get');

  async function call(code, action) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof PolarConfigError || error instanceof PolarAdapterError) throw error;
      throw new PolarAdapterError('Polar request failed.', code, error);
    }
  }

  const prices = createOfferPrices({ catalog, config, client, now: options.now,
    getProduct: productId => call('POLAR_SANDBOX_PRODUCT_GET_FAILED', () => productsGet(productId)) });

  const base = Object.freeze({
    provider: POLAR_PROVIDER,
    environment,
    apiVersion: POLAR_API_VERSION,
    sdkVersion: POLAR_SDK_VERSION,
    catalog,

    /** The offer with the amount a checkout charges now (for a yearly offer, its last-read Polar price). */
    getCheckoutOffer(offerId) {
      return prices.priced(getCheckoutReadyOffer(catalog, requiredText(offerId, 'offerId')));
    },

    /** What a beta tester pays for an offer while the beta discount is live in Polar: { amountMinor, listMinor }, or null. */
    betaPrice: prices.betaPrice,

    /** A yearly offer's last-read Polar price, `null` before it was read or after it failed. */
    offerPrice(offerId) {
      return prices.current(offerId);
    },

    /** Reads again the Polar price of each configured yearly offer; one that cannot be read stops selling until it can. */
    refreshOfferPrices: prices.refresh,

    async listProducts({ page = 1, limit = 100 } = {}) {
      if (!Number.isInteger(page) || page < 1) throw new PolarConfigError('page must be a positive integer.');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new PolarConfigError('limit must be between 1 and 100.');
      return call('POLAR_SANDBOX_PRODUCTS_LIST_FAILED', () => productsList({
        organization_id: config.organizationId || undefined,
        page,
        limit,
      }));
    },

    async validateOfferMapping(offerId) {
      const offer = getCheckoutReadyOffer(catalog, requiredText(offerId, 'offerId'));
      return prices.validate(offer);
    },

    // `betaTester`: the checkout service says this buyer pays the beta price (betaPrice), if the offer has one.
    async createCheckout({ offerId, userId, email = null, successUrl, returnUrl, betaTester = false }) {
      const offer = prices.priced(getCheckoutReadyOffer(catalog, requiredText(offerId, 'offerId')));
      const verified = await prices.validate(offer);
      // Never charge another amount than the one shown: a price changed in Polar since it was last read stops this checkout,
      // and the plans screen shows the new one (it is already stored by prices.validate).
      if (verified.amountMinor !== offer.amountMinor || (offer.priceFromProvider && verified.discountId !== offer.discountId)) {
        throw new PolarConfigError(`Polar price for ${offer.id} changed.`, 'BILLING_OFFER_PRICE_CHANGED');
      }
      const externalCustomerId = requiredText(userId, 'userId');
      const body = {
        product_price_id: verified.priceId,
        external_customer_id: externalCustomerId,
        customer_email: optionalText(email) || undefined,
        success_url: requiredUrl(successUrl, 'successUrl'),
        return_url: requiredUrl(returnUrl, 'returnUrl'),
        // La Web abre el pago encima de su página: Polar solo se comunica con el origen al que vuelve la compra (ya validado por el servicio de checkout).
        embed_origin: new URL(successUrl).origin,
        allow_trial: false,
        metadata: {
          beatgaler_user_id: externalCustomerId,
          beatgaler_offer_id: offer.id,
          beatgaler_plan_id: offer.planId,
          beatgaler_provider_product_id: offer.providerMapping.productId,
          beatgaler_provider_price_id: verified.priceId,
        },
      };
      // The beta discount for a beta tester; otherwise the yearly offer's automatic discount. Polar's payment page shows
      // either against the full price.
      const beta = betaTester ? prices.betaPrice(offer.id) : null;
      // The beta price the buyer was shown is gone (Polar ended the discount a moment ago): nothing is opened at another price.
      if (betaTester && !beta) throw new PolarConfigError(`Polar beta price for ${offer.id} is gone.`, 'BILLING_OFFER_PRICE_CHANGED');
      const shownMinor = beta ? beta.amountMinor : offer.amountMinor;
      const discountId = beta ? config.betaDiscountId : verified.discountId;
      const checkout = await call('POLAR_SANDBOX_CHECKOUT_CREATE_FAILED', () => checkoutCreate(discountId ? { ...body, discount_id: discountId } : body));
      // Polar computes the amount itself. A payment page that would ask for another amount than the one shown is not handed
      // out (it expires unused); Polar's figure is kept so the plans screen shows exactly what Polar charges.
      if (Number.isSafeInteger(checkout?.net_amount) && checkout.net_amount !== shownMinor) {
        if (beta) prices.learnBeta(offer.id, checkout.net_amount);
        else if (offer.priceFromProvider && verified.discountId) await prices.learn(getCheckoutReadyOffer(catalog, offer.id), verified, checkout.net_amount);
        throw new PolarConfigError(`Polar amount for ${offer.id} differs from the one shown.`, 'BILLING_OFFER_PRICE_CHANGED');
      }
      const id = requiredText(checkout?.id, 'Polar checkout id');
      const url = requiredUrl(checkout?.url, 'Polar checkout url');
      return Object.freeze({
        id,
        url,
        offerId: offer.id,
        planId: offer.planId,
        providerProductId: offer.providerMapping.productId,
        providerPriceId: verified.priceId,
        entitlementGranted: false,
      });
    },

    async createCustomerPortal({ userId, returnUrl }) {
      const externalCustomerId = requiredText(userId, 'userId');
      const session = await call('POLAR_SANDBOX_PORTAL_CREATE_FAILED', () => customerSessionCreate({
        external_customer_id: externalCustomerId,
        return_url: requiredUrl(returnUrl, 'returnUrl'),
      }));
      return Object.freeze({
        url: requiredUrl(session?.customer_portal_url, 'Polar customer portal url'),
      });
    },

    async getCustomer(customerId) {
      return call('POLAR_SANDBOX_CUSTOMER_GET_FAILED', () => customerGet(requiredText(customerId, 'customerId')));
    },

    async getCustomerByExternalId(userId) {
      return call('POLAR_SANDBOX_CUSTOMER_GET_FAILED', () => customerGetExternal(requiredText(userId, 'userId')));
    },

    async getSubscription(subscriptionId) {
      return call('POLAR_SANDBOX_SUBSCRIPTION_GET_FAILED', () => subscriptionGet(requiredText(subscriptionId, 'subscriptionId')));
    },

    async getPayment(paymentId) {
      return call('POLAR_SANDBOX_PAYMENT_GET_FAILED', () => paymentGet(requiredText(paymentId, 'paymentId')));
    },

    async verifyWebhook({ rawBody, headers }) {
      if (!config.webhookSecret || typeof webhookApi?.validateEvent !== 'function') {
        throw new PolarConfigError(
          'Polar webhook verification is not configured.',
          'POLAR_SANDBOX_WEBHOOK_CONFIG_INVALID',
        );
      }
      const body = normalizeRawBody(rawBody);
      const normalizedHeaders = normalizeHeaders(headers, message => new PolarConfigError(message));
      try {
        return await webhookApi.validateEvent(body, normalizedHeaders, config.webhookSecret);
      } catch (error) {
        throw new PolarAdapterError(
          'Polar webhook signature is invalid.',
          'POLAR_SANDBOX_WEBHOOK_INVALID',
          error,
        );
      }
    },
  });
  return extend ? Object.freeze({ ...base, ...extend({ config, catalog, call, service, base }) }) : base;
}

function createPolarSandboxAdapter(options = {}) {
  return createPolarAdapter({ ...options, environment: POLAR_ENVIRONMENT });
}

function createPolarProductionAdapter(options = {}) {
  return createPolarAdapter({ ...options, environment: POLAR_PRODUCTION_ENVIRONMENT });
}

module.exports = {
  createPinnedSandboxClient,
  createPinnedPolarClient,
  createPolarSandboxAdapter,
  createPolarProductionAdapter,
  createPolarAdapter,
};
