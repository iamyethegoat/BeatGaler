'use strict';
// Quien vende: en qué estado está, el alta en su proveedor de pago (providers.js), la firma de las condiciones y los países abiertos.

const { inputInvalid, notFound } = require('../catalog/cursor');
const licenses = require('./licenses');
const { conflict, iso, legalNameOf, countryOf } = require('./inputs');
const { readSeller } = require('./seller-rows');

function createSellers({ pool, providers, now }) {
  // Vende quien tiene la cuenta de cobro lista, firmó las condiciones vigentes y está en un país abierto a vendedores.
  function sellerState(s) {
    if (!s) return 'NONE';
    if (s.closed_at) return 'CLOSED';
    if (s.disconnected_at) return 'DISCONNECTED';
    if (!providers.opensTo(s)) return 'COUNTRY_NOT_AVAILABLE';
    if (s.terms_version !== licenses.SELLER_TERMS.version) return 'SIGNATURE_REQUIRED';
    if (s.charges_enabled) return 'READY';
    return s.details_submitted ? 'RESTRICTED' : 'ONBOARDING';
  }
  const sellerReady = (s) => sellerState(s) === 'READY';
  const sellerDto = (s) => (s ? {
    state: sellerState(s), provider: s.provider, country: s.country, legalName: s.legal_name,
    chargesEnabled: s.charges_enabled, payoutsEnabled: s.payouts_enabled, detailsSubmitted: s.details_submitted,
    signedAt: iso(s.signed_at), signedTermsVersion: s.terms_version,
  } : null);
  const handleOf = async (userId) => (await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [userId])).rows[0]?.handle;

  // GET /store/v1/seller
  async function sellerStatus({ userId }) {
    const s = await readSeller(pool, userId);
    // Los países en los que ESTA cuenta puede vender: los abiertos y, si tiene excepción, los suyos.
    const handle = s ? s.handle : await handleOf(userId);
    const countries = [...new Set(providers.list.flatMap((p) => p.countriesFor(handle)))].sort();
    return {
      seller: sellerDto(s), feeBps: licenses.PLATFORM_FEE_BPS, currency: licenses.CURRENCY,
      paymentsConfigured: Boolean(s ? providers.of(s.provider).client : providers.list.some((p) => p.client)),
      sellerCountries: countries,
      // De esos, los que cobran con PayPal; los demás, con Stripe.
      paypalCountries: countries.filter((c) => providers.forCountry(c, handle).id === 'PAYPAL'),
      sellerTerms: licenses.SELLER_TERMS,
    };
  }

  // POST /store/v1/seller/onboarding {country, legalName, accept: true, termsVersion} → { url } del alta en su proveedor, o { url: null } si su
  // cuenta ya cobra (solo vuelve a firmar). Es la FIRMA del productor: guarda la versión y la huella de las condiciones
  // (licenses.SELLER_TERMS), la fecha, la IP y el navegador. Repetible: reutiliza la cuenta conectada y renueva la firma (así se vuelve a
  // firmar cuando cambian las condiciones). El país no cambia después.
  async function startOnboarding({ userId, country, legalName, accept, termsVersion, ip = null, ua = null } = {}) {
    providers.needAny();
    const name = legalNameOf(legalName);
    if (accept !== true) throw inputInvalid('ACCEPT_REQUIRED');
    const terms = licenses.SELLER_TERMS;
    if (termsVersion !== terms.version) throw conflict('TERMS_CHANGED', 'the store terms changed; read them again', { termsVersion: terms.version });
    const seller = await readSeller(pool, userId);
    const signature = {
      version: terms.version, sha256: terms.sha256, at: new Date(now()),
      ip: ip ? String(ip).slice(0, 64) : null, ua: ua ? String(ua).slice(0, 512) : null,
    };
    const handle = seller ? seller.handle : await handleOf(userId);
    const open = seller ? providers.opensTo(seller) && providers.of(seller.provider) : providers.forCountry(countryOf(country), handle);
    if (!open) throw conflict('COUNTRY_NOT_AVAILABLE', "the store isn't available in your country yet", { role: 'SELLER' });
    const provider = providers.need(open.id);
    if (!seller && !handle) throw conflict('PROFILE_REQUIRED', 'create your public profile before selling');
    try {
      return seller ? await provider.renew(seller, { userId, name, signature })
        : await provider.connect({ userId, handle, country: countryOf(country), name, signature });
    } catch (error) { throw providers.failure(error); }
  }

  // POST /store/v1/seller/paypal: el productor vuelve de aprobar en PayPal su conexión (paypal-provider.js).
  async function finishPaypal({ userId } = {}) {
    const provider = providers.need('PAYPAL');
    try { await provider.finishConnect({ userId }); } catch (error) { throw providers.failure(error); }
    return sellerStatus({ userId });
  }

  // POST /store/v1/seller/refresh: vuelve a leer la cuenta en su proveedor (al volver del alta, sin esperar al aviso).
  async function refreshSeller({ userId }) {
    const seller = await readSeller(pool, userId);
    if (!seller) throw notFound('seller');
    if (providers.of(seller.provider).refresh) {
      const provider = providers.need(seller.provider);
      try { await provider.refresh(seller); } catch (error) { throw providers.failure(error); }
    }
    return sellerStatus({ userId });
  }

  return Object.freeze({ sellerState, sellerReady, sellerStatus, startOnboarding, finishPaypal, refreshSeller });
}

module.exports = { createSellers };
