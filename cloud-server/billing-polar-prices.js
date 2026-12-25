'use strict';

// What an offer costs in Polar: the product and price of an offer checked against BeatGaler's, and what a discount takes off.

const { PolarConfigError } = require('./billing-polar-config');

function validateProviderProductForOffer({ product, offer, organizationId = null }) {
  if (!product || typeof product !== 'object') {
    throw new PolarConfigError(
      `Polar product for ${offer?.id || 'offer'} is missing.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (!offer?.providerMapping) {
    throw new PolarConfigError(
      'Checkout-ready offer requires a Polar provider mapping.',
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (String(product.id || '') !== offer.providerMapping.productId) {
    throw new PolarConfigError(
      `Polar product ID does not match ${offer.id}.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (product.is_archived === true) {
    throw new PolarConfigError(
      `Polar product for ${offer.id} is archived.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (organizationId && String(product.organization_id || '') !== organizationId) {
    throw new PolarConfigError(
      `Polar product for ${offer.id} belongs to a different organization.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }

  const prices = Array.isArray(product.prices) ? product.prices : [];
  // A provider-priced offer sells the product's one active USD price, whatever its amount; any other offer sells exactly
  // its configured price at exactly its BeatGaler amount.
  const price = offer.priceFromProvider
    ? providerPrice(prices, offer)
    : prices.find(candidate => String(candidate?.id || '') === offer.providerMapping.priceId);
  if (!price) {
    throw new PolarConfigError(
      `Polar price for ${offer.id} was not found on the configured product.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (price.is_archived === true) {
    throw new PolarConfigError(
      `Polar price for ${offer.id} is archived.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (price.amount_type !== 'fixed') {
    throw new PolarConfigError(
      `Polar price for ${offer.id} must be fixed.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (String(price.price_currency || '').toLowerCase() !== offer.currency) {
    throw new PolarConfigError(
      `Polar price currency for ${offer.id} does not match BeatGaler.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  if (offer.priceFromProvider ? !Number.isSafeInteger(price.price_amount) || price.price_amount <= 0 : price.price_amount !== offer.amountMinor) {
    throw new PolarConfigError(
      `Polar price amount for ${offer.id} does not match BeatGaler.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }

  const recurringInterval = price.recurring_interval || product.recurring_interval || null;
  if (recurringInterval !== offer.interval) {
    throw new PolarConfigError(
      `Polar recurring interval for ${offer.id} does not match BeatGaler.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }
  const intervalCount = price.recurring_interval_count ?? product.recurring_interval_count ?? 1;
  if (intervalCount !== 1) {
    throw new PolarConfigError(
      `Polar recurring interval count for ${offer.id} must be 1.`,
      'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH',
    );
  }

  return Object.freeze({
    offerId: offer.id,
    planId: offer.planId,
    productId: offer.providerMapping.productId,
    priceId: String(price.id),
    currency: offer.currency,
    amountMinor: price.price_amount,
    interval: offer.interval,
  });
}

/** What a Polar discount takes off a full price now, never more than the price; null when it is not live or takes nothing. */
function discountSaving(discount, { currency, listMinor, at }) {
  if (!discount) return null;
  if (discount.starts_at && Date.parse(discount.starts_at) > at) return null;
  if (discount.ends_at && Date.parse(discount.ends_at) <= at) return null;
  if (Number.isSafeInteger(discount.max_redemptions) && discount.redemptions_count >= discount.max_redemptions) return null;
  let saveMinor = null;
  if (discount.type === 'percentage' && Number.isSafeInteger(discount.basis_points)) {
    saveMinor = Math.round(listMinor * discount.basis_points / 10_000);
  } else if (discount.type === 'fixed') {
    const fixed = discount.amounts?.[currency] ?? (String(discount.currency || '').toLowerCase() === currency ? discount.amount : null);
    saveMinor = Number.isSafeInteger(fixed) ? fixed : null;
  }
  return Number.isSafeInteger(saveMinor) && saveMinor > 0 ? Math.min(saveMinor, listMinor) : null;
}

/** Polar names this product among the ones the discount is limited to. */
const discountCovers = (discount, productId) => Array.isArray(discount.products) &&
  discount.products.some(product => String(product?.id || product) === productId);

// The automatic discount of a yearly product: a Polar discount without a code (a code is for the buyer to type), limited to
// that product, live now and with redemptions left. With several, the buyer gets the largest. `listMinor` is the product's
// full price; the saving never goes over it. `firstYearOnly`: the discount does not come back at renewal.
function activeDiscount(discounts, { productId, currency, listMinor, at }) {
  let best = null;
  for (const discount of Array.isArray(discounts) ? discounts : []) {
    if (!discount || discount.code || !discountCovers(discount, productId)) continue;
    const saveMinor = discountSaving(discount, { currency, listMinor, at });
    if (saveMinor === null || (best && best.saveMinor >= saveMinor)) continue;
    best = { id: String(discount.id), saveMinor, firstYearOnly: discount.duration !== 'forever' };
  }
  return best;
}

function providerPrice(prices, offer) {
  const active = prices.filter(candidate => candidate && candidate.is_archived !== true &&
    String(candidate.price_currency || '').toLowerCase() === offer.currency);
  if (active.length > 1) {
    throw new PolarConfigError(`Polar product for ${offer.id} has more than one active ${offer.currency} price.`, 'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH');
  }
  return active[0] || null;
}

module.exports = { validateProviderProductForOffer, discountSaving, discountCovers, activeDiscount };
