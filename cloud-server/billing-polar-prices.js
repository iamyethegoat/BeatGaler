'use strict';

// What an offer costs in Polar: its product and price checked against BeatGaler's, what a discount takes off, and the prices last
// read (`createOfferPrices`), which are what the plans screen shows and the only amounts a checkout may charge.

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

/** The prices of the offers, as last read from Polar. `getProduct(productId)` reads one product. */
function createOfferPrices({ catalog, config, client, getProduct, now = Date.now }) {
  // Each provider-priced (yearly) offer. An entry: `listMinor` (the product's full price), `amountMinor` (what is charged, after
  // the automatic discount), `discountId`, `firstYearOnly`, `priceId`, `checkedAt`. It is read at startup, again when it is old
  // (billing-web-runtime.js), and whenever a checkout finds it changed.
  const known = new Map();
  // What Polar itself charged for a price and discount when its rounding differed from ours: Polar's figure wins from then on.
  const polarNet = new Map();
  // Beta testers (beta-testers.js): the Polar discount named in POLAR_BETA_DISCOUNT_ID, read with the prices. It gives a second
  // price to the offers whose product Polar limits it to (every offer when it has no such list), shown and charged only to a
  // beta tester inside the discount window (the checkout service decides who and when). `betaNet`: Polar's own figure for an
  // offer when its rounding differed from ours.
  let betaDiscount = null;
  const betaNet = new Map();

  // Discounts are read with the products. Without them (a token without `discounts:read`, Polar down) the full price is
  // shown and charged: never a discount that the payment would not apply.
  const discountsList = typeof client?.discounts?.list === 'function' ? client.discounts.list.bind(client.discounts) : null;
  async function readDiscounts() {
    if (!discountsList) return [];
    try {
      const page = await discountsList({ organization_id: config.organizationId || undefined, page: 1, limit: 100 });
      return Array.isArray(page?.items) ? page.items : Array.isArray(page?.result?.items) ? page.result.items : [];
    } catch { return []; }
  }

  /** Reads the offer's product in Polar, checks it and keeps its price. Throws when it cannot be sold as it is. */
  async function validate(offer) {
    const product = await getProduct(offer.providerMapping.productId);
    const verified = validateProviderProductForOffer({ product, offer, organizationId: config.organizationId });
    if (!offer.priceFromProvider) return verified;
    const listMinor = verified.amountMinor;
    // The beta discount is for beta testers alone, never the automatic one of an offer.
    const discount = activeDiscount((await readDiscounts()).filter(item => String(item?.id) !== config.betaDiscountId),
      { productId: offer.providerMapping.productId, currency: offer.currency, listMinor, at: now() });
    const net = discount ? polarNet.get(`${verified.priceId}:${discount.id}`) ?? listMinor - discount.saveMinor : listMinor;
    const entry = Object.freeze({ priceId: verified.priceId, listMinor, amountMinor: net, discountId: discount?.id ?? null,
      firstYearOnly: Boolean(discount?.firstYearOnly), checkedAt: now() });
    known.set(offer.id, entry);
    return Object.freeze({ ...verified, amountMinor: net, listMinor, discountId: entry.discountId });
  }

  function betaPrice(offerId) {
    const offer = catalog.offers[offerId];
    if (!betaDiscount || !offer?.checkoutReady) return null;
    if (betaDiscount.products?.length && !discountCovers(betaDiscount, offer.providerMapping.productId)) return null;
    const read = offer.priceFromProvider ? known.get(offer.id) : null;
    const [listMinor, currentMinor] = offer.priceFromProvider ? [read?.listMinor, read?.amountMinor] : [offer.amountMinor, offer.amountMinor];
    if (!Number.isSafeInteger(listMinor)) return null;
    const saveMinor = discountSaving(betaDiscount, { currency: offer.currency, listMinor, at: now() });
    if (saveMinor === null) return null;
    const amountMinor = betaNet.get(offer.id) ?? listMinor - saveMinor;
    // Never a beta price above the price everyone gets (a larger automatic discount on the same offer).
    return amountMinor < currentMinor ? Object.freeze({ amountMinor, listMinor }) : null;
  }

  return {
    validate,
    betaPrice,
    current: offerId => known.get(offerId) || null,

    /** The offer with the amount a checkout charges now. */
    priced(offer) {
      if (!offer.priceFromProvider) return offer;
      const current = known.get(offer.id);
      if (!current) throw new PolarConfigError(`Polar price for ${offer.id} is not known yet.`, 'BILLING_OFFER_PRICE_UNKNOWN');
      return Object.freeze({ ...offer, amountMinor: current.amountMinor, discountId: current.discountId });
    },

    async refresh() {
      betaDiscount = config.betaDiscountId
        ? (await readDiscounts()).find(item => String(item?.id) === config.betaDiscountId) || null : null;
      for (const offer of Object.values(catalog.offers)) {
        if (!offer.priceFromProvider || !offer.checkoutReady) continue;
        try { await validate(offer); } catch { known.delete(offer.id); }
      }
    },

    /** Polar charges another amount than ours for this price and discount: from now on, Polar's is the one shown and charged. */
    async learn(offer, { priceId, discountId }, netAmount) {
      polarNet.set(`${priceId}:${discountId}`, netAmount);
      await validate(offer).catch(() => known.delete(offer.id));
    },
    learnBeta: (offerId, netAmount) => { betaNet.set(offerId, netAmount); },
  };
}

module.exports = { activeDiscount, createOfferPrices };
