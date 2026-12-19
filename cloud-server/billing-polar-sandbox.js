'use strict';

const { requiredEnv } = require('./runtime-env');
const { optionalText, textRequirer, normalizeHeaders } = require('./billing-safe-log');
const {
  createCommercialCatalog,
  getCheckoutReadyOffer,
} = require('./billing-commercial-catalog');

const POLAR_PROVIDER = 'polar';
const POLAR_ENVIRONMENT = 'sandbox';
const POLAR_PRODUCTION_ENVIRONMENT = 'production';
const POLAR_API_VERSION = '2026-04';
const POLAR_SDK_PACKAGE = '@polar-sh/sdk';
const POLAR_SDK_VERSION = '1.0.0-alpha.20';
const POLAR_SDK_ENTRY = '@polar-sh/sdk/2026-04';

// Each offer is a Polar product with one price. The monthly offers are required; a yearly offer is optional and is sold only
// when both of its identifiers are set (one without the other is a configuration error, never a half-sold offer).
const REQUIRED_OFFERS = Object.freeze(['paid_entry_monthly_v1', 'highest_paid_monthly_v1']);
const OPTIONAL_OFFERS = Object.freeze(['paid_entry_annual_v1', 'highest_paid_annual_v1']);
const OFFER_ENV = Object.freeze({
  paid_entry_monthly_v1: Object.freeze({ productId: 'PAID_ENTRY_MONTHLY_PRODUCT_ID', priceId: 'PAID_ENTRY_MONTHLY_PRICE_ID' }),
  highest_paid_monthly_v1: Object.freeze({ productId: 'HIGHEST_PAID_MONTHLY_PRODUCT_ID', priceId: 'HIGHEST_PAID_MONTHLY_PRICE_ID' }),
  paid_entry_annual_v1: Object.freeze({ productId: 'PAID_ENTRY_ANNUAL_PRODUCT_ID', priceId: 'PAID_ENTRY_ANNUAL_PRICE_ID' }),
  highest_paid_annual_v1: Object.freeze({ productId: 'HIGHEST_PAID_ANNUAL_PRODUCT_ID', priceId: 'HIGHEST_PAID_ANNUAL_PRICE_ID' }),
});
const ENV = Object.freeze({
  accessToken: 'POLAR_SANDBOX_ACCESS_TOKEN',
  webhookSecret: 'POLAR_SANDBOX_WEBHOOK_SECRET',
  organizationId: 'POLAR_SANDBOX_ORGANIZATION_ID',
});
const PRODUCTION_ENV = Object.freeze(Object.fromEntries(
  Object.entries(ENV).map(([key, name]) => [key, name.replace('POLAR_SANDBOX_', 'POLAR_PRODUCTION_')]),
));
/** The environment variable that holds one identifier of one offer: `POLAR_<SANDBOX|PRODUCTION>_<OFFER>_<PRODUCT|PRICE>_ID`. */
function offerEnvName(environment, offerId, field) {
  return `POLAR_${environment === POLAR_PRODUCTION_ENVIRONMENT ? 'PRODUCTION' : 'SANDBOX'}_${OFFER_ENV[offerId][field]}`;
}

class PolarSandboxConfigError extends Error {
  constructor(message, code = 'POLAR_SANDBOX_CONFIG_INVALID') {
    super(message);
    this.name = 'PolarSandboxConfigError';
    this.code = code;
  }
}

class PolarSandboxAdapterError extends Error {
  constructor(message, code = 'POLAR_SANDBOX_REQUEST_FAILED', cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PolarSandboxAdapterError';
    this.code = code;
    if (cause && this.cause == null) this.cause = cause;
  }
}

const requiredText = textRequirer(message => new PolarSandboxConfigError(message));

function requiredUrl(value, label) {
  const text = requiredText(value, label);
  let url;
  try {
    url = new URL(text);
  } catch (_) {
    throw new PolarSandboxConfigError(`${label} must be a valid absolute URL.`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new PolarSandboxConfigError(`${label} must use http or https.`);
  }
  return url.toString();
}

// Reads the offers' identifiers of one environment. `read(name)` returns the trimmed value or ''.
function readProviderMappings(environment, read, fail) {
  const mappings = {};
  for (const offerId of [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS]) {
    const names = { productId: offerEnvName(environment, offerId, 'productId'), priceId: offerEnvName(environment, offerId, 'priceId') };
    const productId = read(names.productId);
    const priceId = read(names.priceId);
    if (!productId && !priceId && OPTIONAL_OFFERS.includes(offerId)) continue;
    if (!productId) fail(`${names.productId} is required.`, names.productId);
    if (!priceId) fail(`${names.priceId} is required.`, names.priceId);
    mappings[offerId] = Object.freeze({ productId, priceId });
  }
  // One Polar product or price can stand for one offer only: webhooks find the offer by these identifiers.
  const seen = new Set();
  for (const mapping of Object.values(mappings)) {
    for (const id of [mapping.productId, mapping.priceId]) {
      if (seen.has(id)) fail('Two offers share a Polar identifier.', null, 'DUPLICATE');
      seen.add(id);
    }
  }
  return Object.freeze(mappings);
}

function readPolarSandboxConfig(env = requiredEnv()) {
  if (!env || typeof env !== 'object') {
    throw new PolarSandboxConfigError('Sandbox environment configuration is required.');
  }
  const providerMappings = readProviderMappings(POLAR_ENVIRONMENT, name => optionalText(env[name]) || '', (message, _name, kind) => {
    throw new PolarSandboxConfigError(message, kind === 'DUPLICATE' ? 'POLAR_SANDBOX_MAPPING_DUPLICATE' : 'POLAR_SANDBOX_CONFIG_INVALID');
  });
  return Object.freeze({
    provider: POLAR_PROVIDER,
    environment: POLAR_ENVIRONMENT,
    apiVersion: POLAR_API_VERSION,
    sdkPackage: POLAR_SDK_PACKAGE,
    sdkVersion: POLAR_SDK_VERSION,
    accessToken: requiredText(env[ENV.accessToken], ENV.accessToken),
    webhookSecret: optionalText(env[ENV.webhookSecret]),
    organizationId: optionalText(env[ENV.organizationId]),
    providerMappings,
  });
}

function readPolarProductionConfig(env = requiredEnv()) {
  if (!env || typeof env !== 'object') {
    throw new PolarSandboxConfigError('Production environment configuration is required.', 'POLAR_PRODUCTION_CONFIG_INVALID');
  }
  // Polar identifiers are opaque; equality with configured Sandbox values is
  // the only reliable local cross-environment signal before provider lookup.
  const read = (name) => {
    const value = optionalText(env[name]) || '';
    const sandboxName = name.replace('POLAR_PRODUCTION_', 'POLAR_SANDBOX_');
    if (value && value === optionalText(env[sandboxName])) {
      throw new PolarSandboxConfigError(`${name} matches the Sandbox configuration.`, 'POLAR_PRODUCTION_SANDBOX_VALUE');
    }
    return value;
  };
  const values = {};
  for (const [key, name] of Object.entries(PRODUCTION_ENV)) {
    values[key] = read(name);
    if (!values[key]) throw new PolarSandboxConfigError(`${name} is required.`, 'POLAR_PRODUCTION_CONFIG_INVALID');
  }
  const providerMappings = readProviderMappings(POLAR_PRODUCTION_ENVIRONMENT, read, (message, _name, kind) => {
    throw new PolarSandboxConfigError(message, kind === 'DUPLICATE' ? 'POLAR_PRODUCTION_MAPPING_DUPLICATE' : 'POLAR_PRODUCTION_CONFIG_INVALID');
  });
  return Object.freeze({
    provider: POLAR_PROVIDER,
    environment: POLAR_PRODUCTION_ENVIRONMENT,
    apiVersion: POLAR_API_VERSION,
    sdkPackage: POLAR_SDK_PACKAGE,
    sdkVersion: POLAR_SDK_VERSION,
    accessToken: values.accessToken,
    webhookSecret: values.webhookSecret,
    organizationId: values.organizationId,
    providerMappings,
  });
}

function createSandboxCommercialCatalog(config) {
  if (!config || config.environment !== POLAR_ENVIRONMENT || config.provider !== POLAR_PROVIDER) {
    throw new PolarSandboxConfigError('Polar sandbox adapter requires provider=polar and environment=sandbox.');
  }
  return createCommercialCatalog({
    provider: POLAR_PROVIDER,
    environment: POLAR_ENVIRONMENT,
    providerMappings: config.providerMappings,
  });
}

function createProductionCommercialCatalog(config) {
  assertPolarConfig(config, POLAR_PRODUCTION_ENVIRONMENT);
  return createCommercialCatalog({
    provider: POLAR_PROVIDER,
    environment: POLAR_PRODUCTION_ENVIRONMENT,
    providerMappings: config.providerMappings,
  });
}

function assertPolarConfig(config, environment) {
  if (!config || config.provider !== POLAR_PROVIDER || config.environment !== environment ||
      !config.accessToken || !config.providerMappings) {
    throw new PolarSandboxConfigError(`Polar ${environment} configuration is invalid.`, 'POLAR_CONFIG_ENVIRONMENT_MISMATCH');
  }
  if (environment === POLAR_PRODUCTION_ENVIRONMENT && (!config.webhookSecret || !config.organizationId)) {
    throw new PolarSandboxConfigError('Polar production webhook secret and organization are required.', 'POLAR_PRODUCTION_CONFIG_INVALID');
  }
}

function assertCatalogEnvironment(catalog, environment, config = null) {
  if (catalog?.provider !== POLAR_PROVIDER || catalog.providerEnvironment !== environment) {
    throw new PolarSandboxConfigError('Polar catalog environment does not match configuration.', 'POLAR_CONFIG_ENVIRONMENT_MISMATCH');
  }
  if (config && environment === POLAR_PRODUCTION_ENVIRONMENT) {
    for (const offerId of [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS]) {
      const configured = config.providerMappings?.[offerId];
      const mapped = catalog.offers?.[offerId]?.providerMapping;
      if (!configured && !mapped && OPTIONAL_OFFERS.includes(offerId)) continue;
      if (!configured || !mapped || configured.productId !== mapped.productId || configured.priceId !== mapped.priceId) {
        throw new PolarSandboxConfigError('Polar catalog mapping does not match configuration.', 'POLAR_CONFIG_MAPPING_MISMATCH');
      }
    }
  }
}

function validateProviderProductForOffer({ product, offer, organizationId = null }) {
  if (!product || typeof product !== 'object') {
    throw new PolarSandboxConfigError(
      `Polar product for ${offer?.id || 'offer'} is missing.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (!offer?.providerMapping) {
    throw new PolarSandboxConfigError(
      'Checkout-ready offer requires a Polar provider mapping.',
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (String(product.id || '') !== offer.providerMapping.productId) {
    throw new PolarSandboxConfigError(
      `Polar product ID does not match ${offer.id}.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (product.is_archived === true) {
    throw new PolarSandboxConfigError(
      `Polar product for ${offer.id} is archived.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (organizationId && String(product.organization_id || '') !== organizationId) {
    throw new PolarSandboxConfigError(
      `Polar product for ${offer.id} belongs to a different organization.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }

  const prices = Array.isArray(product.prices) ? product.prices : [];
  const price = prices.find(candidate => String(candidate?.id || '') === offer.providerMapping.priceId);
  if (!price) {
    throw new PolarSandboxConfigError(
      `Polar price for ${offer.id} was not found on the configured product.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (price.is_archived === true) {
    throw new PolarSandboxConfigError(
      `Polar price for ${offer.id} is archived.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (price.amount_type !== 'fixed') {
    throw new PolarSandboxConfigError(
      `Polar price for ${offer.id} must be fixed.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (String(price.price_currency || '').toLowerCase() !== offer.currency) {
    throw new PolarSandboxConfigError(
      `Polar price currency for ${offer.id} does not match BeatGaler.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (price.price_amount !== offer.amountMinor) {
    throw new PolarSandboxConfigError(
      `Polar price amount for ${offer.id} does not match BeatGaler.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }

  const recurringInterval = price.recurring_interval || product.recurring_interval || null;
  if (recurringInterval !== offer.interval) {
    throw new PolarSandboxConfigError(
      `Polar recurring interval for ${offer.id} does not match BeatGaler.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  const intervalCount = price.recurring_interval_count ?? product.recurring_interval_count ?? 1;
  if (intervalCount !== 1) {
    throw new PolarSandboxConfigError(
      `Polar recurring interval count for ${offer.id} must be 1.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }

  return Object.freeze({
    offerId: offer.id,
    planId: offer.planId,
    productId: offer.providerMapping.productId,
    priceId: offer.providerMapping.priceId,
    currency: offer.currency,
    amountMinor: offer.amountMinor,
    interval: offer.interval,
  });
}

function loadPinnedPolarSdk() {
  try {
    return require(POLAR_SDK_ENTRY);
  } catch (error) {
    throw new PolarSandboxConfigError(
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
    throw new PolarSandboxConfigError('Polar SDK createPolar() is unavailable.');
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
    throw new PolarSandboxConfigError(`Polar SDK service ${serviceName}.${methodName}() is unavailable.`);
  }
  return method.bind(client[serviceName]);
}

function normalizeRawBody(rawBody) {
  if (typeof rawBody === 'string') return rawBody;
  if (Buffer.isBuffer(rawBody)) return new Uint8Array(rawBody);
  if (rawBody instanceof Uint8Array) return rawBody;
  throw new PolarSandboxConfigError('Webhook raw body must be an unmodified string, Buffer, or Uint8Array.');
}

// Checkout, portal and webhook adapter. `extend` (the lifecycle adapter) adds its methods over the same config, catalog,
// client and call wrapper. The pinned SDK is loaded unless both the client and the webhook verifier are injected.
function createPolarAdapter(options = {}, extend = null) {
  const environment = options.environment || POLAR_ENVIRONMENT;
  if (![POLAR_ENVIRONMENT, POLAR_PRODUCTION_ENVIRONMENT].includes(environment)) {
    throw new PolarSandboxConfigError('Polar environment is unsupported.', 'POLAR_CONFIG_ENVIRONMENT_MISMATCH');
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
      if (error instanceof PolarSandboxConfigError || error instanceof PolarSandboxAdapterError) throw error;
      throw new PolarSandboxAdapterError('Polar sandbox request failed.', code, error);
    }
  }

  async function validateOffer(offer) {
    const product = await call('POLAR_SANDBOX_PRODUCT_GET_FAILED', () => productsGet(offer.providerMapping.productId));
    return (options.validateProduct || validateProviderProductForOffer)({ product, offer, organizationId: config.organizationId });
  }

  const base = Object.freeze({
    provider: POLAR_PROVIDER,
    environment,
    apiVersion: POLAR_API_VERSION,
    sdkVersion: POLAR_SDK_VERSION,
    catalog,

    getCheckoutOffer(offerId) {
      return getCheckoutReadyOffer(catalog, requiredText(offerId, 'offerId'));
    },

    async listProducts({ page = 1, limit = 100 } = {}) {
      if (!Number.isInteger(page) || page < 1) throw new PolarSandboxConfigError('page must be a positive integer.');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new PolarSandboxConfigError('limit must be between 1 and 100.');
      return call('POLAR_SANDBOX_PRODUCTS_LIST_FAILED', () => productsList({
        organization_id: config.organizationId || undefined,
        page,
        limit,
      }));
    },

    async validateOfferMapping(offerId) {
      const offer = getCheckoutReadyOffer(catalog, requiredText(offerId, 'offerId'));
      return validateOffer(offer);
    },

    async createCheckout({ offerId, userId, email = null, successUrl, returnUrl }) {
      const offer = getCheckoutReadyOffer(catalog, requiredText(offerId, 'offerId'));
      await validateOffer(offer);
      const externalCustomerId = requiredText(userId, 'userId');
      const body = {
        product_price_id: offer.providerMapping.priceId,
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
          beatgaler_provider_price_id: offer.providerMapping.priceId,
        },
      };
      const checkout = await call('POLAR_SANDBOX_CHECKOUT_CREATE_FAILED', () => checkoutCreate(body));
      const id = requiredText(checkout?.id, 'Polar checkout id');
      const url = requiredUrl(checkout?.url, 'Polar checkout url');
      return Object.freeze({
        id,
        url,
        offerId: offer.id,
        planId: offer.planId,
        providerProductId: offer.providerMapping.productId,
        providerPriceId: offer.providerMapping.priceId,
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
        throw new PolarSandboxConfigError(
          'Polar sandbox webhook verification is not configured.',
          'POLAR_SANDBOX_WEBHOOK_CONFIG_INVALID',
        );
      }
      const body = normalizeRawBody(rawBody);
      const normalizedHeaders = normalizeHeaders(headers, message => new PolarSandboxConfigError(message));
      try {
        return await webhookApi.validateEvent(body, normalizedHeaders, config.webhookSecret);
      } catch (error) {
        throw new PolarSandboxAdapterError(
          'Polar sandbox webhook signature is invalid.',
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
  POLAR_API_VERSION,
  POLAR_SDK_VERSION,
  POLAR_SDK_ENTRY,
  ENV,
  REQUIRED_OFFERS,
  OPTIONAL_OFFERS,
  offerEnvName,
  PolarSandboxConfigError,
  PolarSandboxAdapterError,
  readPolarSandboxConfig,
  readPolarProductionConfig,
  createSandboxCommercialCatalog,
  createProductionCommercialCatalog,
  createPinnedSandboxClient,
  createPinnedPolarClient,
  validateProviderProductForOffer,
  createPolarSandboxAdapter,
  createPolarProductionAdapter,
  createPolarAdapter,
};
