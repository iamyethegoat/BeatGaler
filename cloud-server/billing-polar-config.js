'use strict';

// Which Polar this server talks to: environment (sandbox or production), access token, webhook secret, organization, and the
// product and price of each offer. All of it comes from environment variables; nothing here calls Polar.

const { requiredEnv } = require('./runtime-env');
const { optionalText, textRequirer } = require('./billing-safe-log');
const { createCommercialCatalog } = require('./billing-commercial-catalog');

const POLAR_PROVIDER = 'polar';
const POLAR_ENVIRONMENT = 'sandbox';
const POLAR_PRODUCTION_ENVIRONMENT = 'production';
const POLAR_API_VERSION = '2026-04';
const POLAR_SDK_PACKAGE = '@polar-sh/sdk';
const POLAR_SDK_VERSION = '1.0.0-alpha.20';
const POLAR_SDK_ENTRY = '@polar-sh/sdk/2026-04';

// Each offer is a Polar product. The monthly offers are required and name their price too; a yearly offer is optional and
// names only its product, sold once it is set.
const REQUIRED_OFFERS = Object.freeze(['paid_entry_monthly_v1', 'highest_paid_monthly_v1']);
const OPTIONAL_OFFERS = Object.freeze(['paid_entry_annual_v1', 'highest_paid_annual_v1']);
const OFFER_ENV = Object.freeze({
  paid_entry_monthly_v1: Object.freeze({ productId: 'PAID_ENTRY_MONTHLY_PRODUCT_ID', priceId: 'PAID_ENTRY_MONTHLY_PRICE_ID' }),
  highest_paid_monthly_v1: Object.freeze({ productId: 'HIGHEST_PAID_MONTHLY_PRODUCT_ID', priceId: 'HIGHEST_PAID_MONTHLY_PRICE_ID' }),
  // Yearly: the product alone. Its price is read from Polar, so the owner changes it there without touching the server.
  paid_entry_annual_v1: Object.freeze({ productId: 'PAID_ENTRY_ANNUAL_PRODUCT_ID' }),
  highest_paid_annual_v1: Object.freeze({ productId: 'HIGHEST_PAID_ANNUAL_PRODUCT_ID' }),
});
const ENV = Object.freeze({
  accessToken: 'POLAR_SANDBOX_ACCESS_TOKEN',
  webhookSecret: 'POLAR_SANDBOX_WEBHOOK_SECRET',
  organizationId: 'POLAR_SANDBOX_ORGANIZATION_ID',
});
const PRODUCTION_ENV = Object.freeze(Object.fromEntries(
  Object.entries(ENV).map(([key, name]) => [key, name.replace('POLAR_SANDBOX_', 'POLAR_PRODUCTION_')]),
));
/** Optional: the Polar discount of beta testers (beta-testers.js), of the environment in use. Unset: no beta discount. */
const BETA_DISCOUNT_ENV = 'POLAR_BETA_DISCOUNT_ID';
/** The environment variable that holds one identifier of one offer: `POLAR_<SANDBOX|PRODUCTION>_<OFFER>_<PRODUCT|PRICE>_ID`. */
function offerEnvName(environment, offerId, field) {
  return `POLAR_${environment === POLAR_PRODUCTION_ENVIRONMENT ? 'PRODUCTION' : 'SANDBOX'}_${OFFER_ENV[offerId][field]}`;
}

class PolarConfigError extends Error {
  constructor(message, code = 'POLAR_SANDBOX_CONFIG_INVALID') {
    super(message);
    this.name = 'PolarConfigError';
    this.code = code;
  }
}

class PolarAdapterError extends Error {
  constructor(message, code = 'POLAR_SANDBOX_REQUEST_FAILED', cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PolarAdapterError';
    this.code = code;
    if (cause && this.cause == null) this.cause = cause;
  }
}

const requiredText = textRequirer(message => new PolarConfigError(message));

function requiredUrl(value, label) {
  const text = requiredText(value, label);
  let url;
  try {
    url = new URL(text);
  } catch (_) {
    throw new PolarConfigError(`${label} must be a valid absolute URL.`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new PolarConfigError(`${label} must use http or https.`);
  }
  return url.toString();
}

// Reads the offers' identifiers of one environment. `read(name)` returns the trimmed value or ''.
function readProviderMappings(environment, read, fail) {
  const mappings = {};
  for (const offerId of [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS]) {
    const productName = offerEnvName(environment, offerId, 'productId');
    const productId = read(productName);
    if (OPTIONAL_OFFERS.includes(offerId)) {
      if (productId) mappings[offerId] = Object.freeze({ productId });
      continue;
    }
    const priceName = offerEnvName(environment, offerId, 'priceId');
    const priceId = read(priceName);
    if (!productId) fail(`${productName} is required.`, productName);
    if (!priceId) fail(`${priceName} is required.`, priceName);
    mappings[offerId] = Object.freeze({ productId, priceId });
  }
  // One Polar product or price can stand for one offer only: webhooks find the offer by these identifiers.
  const seen = new Set();
  for (const mapping of Object.values(mappings)) {
    for (const id of [mapping.productId, mapping.priceId].filter(Boolean)) {
      if (seen.has(id)) fail('Two offers share a Polar identifier.', null, 'DUPLICATE');
      seen.add(id);
    }
  }
  return Object.freeze(mappings);
}

function readPolarSandboxConfig(env = requiredEnv()) {
  if (!env || typeof env !== 'object') {
    throw new PolarConfigError('Sandbox environment configuration is required.');
  }
  const providerMappings = readProviderMappings(POLAR_ENVIRONMENT, name => optionalText(env[name]) || '', (message, _name, kind) => {
    throw new PolarConfigError(message, kind === 'DUPLICATE' ? 'POLAR_SANDBOX_MAPPING_DUPLICATE' : 'POLAR_SANDBOX_CONFIG_INVALID');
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
    betaDiscountId: optionalText(env[BETA_DISCOUNT_ENV]),
    providerMappings,
  });
}

function readPolarProductionConfig(env = requiredEnv()) {
  if (!env || typeof env !== 'object') {
    throw new PolarConfigError('Production environment configuration is required.', 'POLAR_PRODUCTION_CONFIG_INVALID');
  }
  // Polar identifiers are opaque; equality with configured Sandbox values is
  // the only reliable local cross-environment signal before provider lookup.
  const read = (name) => {
    const value = optionalText(env[name]) || '';
    const sandboxName = name.replace('POLAR_PRODUCTION_', 'POLAR_SANDBOX_');
    if (value && value === optionalText(env[sandboxName])) {
      throw new PolarConfigError(`${name} matches the Sandbox configuration.`, 'POLAR_PRODUCTION_SANDBOX_VALUE');
    }
    return value;
  };
  const values = {};
  for (const [key, name] of Object.entries(PRODUCTION_ENV)) {
    values[key] = read(name);
    if (!values[key]) throw new PolarConfigError(`${name} is required.`, 'POLAR_PRODUCTION_CONFIG_INVALID');
  }
  const providerMappings = readProviderMappings(POLAR_PRODUCTION_ENVIRONMENT, read, (message, _name, kind) => {
    throw new PolarConfigError(message, kind === 'DUPLICATE' ? 'POLAR_PRODUCTION_MAPPING_DUPLICATE' : 'POLAR_PRODUCTION_CONFIG_INVALID');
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
    betaDiscountId: optionalText(env[BETA_DISCOUNT_ENV]),
    providerMappings,
  });
}

function createSandboxCommercialCatalog(config) {
  if (!config || config.environment !== POLAR_ENVIRONMENT || config.provider !== POLAR_PROVIDER) {
    throw new PolarConfigError('Polar sandbox adapter requires provider=polar and environment=sandbox.');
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
    throw new PolarConfigError(`Polar ${environment} configuration is invalid.`, 'POLAR_CONFIG_ENVIRONMENT_MISMATCH');
  }
  if (environment === POLAR_PRODUCTION_ENVIRONMENT && (!config.webhookSecret || !config.organizationId)) {
    throw new PolarConfigError('Polar production webhook secret and organization are required.', 'POLAR_PRODUCTION_CONFIG_INVALID');
  }
}

function assertCatalogEnvironment(catalog, environment, config = null) {
  if (catalog?.provider !== POLAR_PROVIDER || catalog.providerEnvironment !== environment) {
    throw new PolarConfigError('Polar catalog environment does not match configuration.', 'POLAR_CONFIG_ENVIRONMENT_MISMATCH');
  }
  if (config && environment === POLAR_PRODUCTION_ENVIRONMENT) {
    for (const offerId of [...REQUIRED_OFFERS, ...OPTIONAL_OFFERS]) {
      const configured = config.providerMappings?.[offerId];
      const mapped = catalog.offers?.[offerId]?.providerMapping;
      if (!configured && !mapped && OPTIONAL_OFFERS.includes(offerId)) continue;
      if (!configured || !mapped || configured.productId !== mapped.productId || (configured.priceId ?? null) !== mapped.priceId) {
        throw new PolarConfigError('Polar catalog mapping does not match configuration.', 'POLAR_CONFIG_MAPPING_MISMATCH');
      }
    }
  }
}

module.exports = {
  POLAR_PROVIDER,
  POLAR_ENVIRONMENT,
  POLAR_PRODUCTION_ENVIRONMENT,
  POLAR_API_VERSION,
  POLAR_SDK_PACKAGE,
  POLAR_SDK_VERSION,
  POLAR_SDK_ENTRY,
  ENV,
  REQUIRED_OFFERS,
  OPTIONAL_OFFERS,
  offerEnvName,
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
};
