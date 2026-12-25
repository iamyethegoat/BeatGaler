'use strict';
// Quien vende: en qué estado está, el alta en su proveedor de pago, la firma de las condiciones y los países abiertos.

const { inputInvalid, notFound } = require('../catalog/cursor');
const licenses = require('./licenses');
const { PaymentError } = require('./payment-error');
const { conflict, iso, legalNameOf, countryOf } = require('./inputs');
const { SELLER_SQL, applyAccountFacts } = require('./seller-rows');

const PAYPAL_CONNECT_TTL_MS = 30 * 60_000; // ir a PayPal, aprobar y volver

function createSellers({ pool, stripe, paypal, payments, providerError, webOrigin, sellerCountries, sellerHandles, paypalCountries, now }) {
  // Con qué proveedor empieza a cobrar un productor de ese país, o null si está cerrado. Quien ya empezó conserva el suyo.
  const stripeOpen = (country, handle) => sellerCountries.has(country) || Boolean(sellerHandles.get(handle)?.has(country));
  const providerFor = (country, handle) => (stripeOpen(country, handle) ? 'STRIPE' : paypalCountries.has(country) ? 'PAYPAL' : null);
  const sellerCountryOpen = (s) => (s.provider === 'PAYPAL' ? paypalCountries.has(s.country) : stripeOpen(s.country, s.handle));
  // Vende quien tiene la cuenta de cobro lista, firmó las condiciones vigentes y está en un país abierto a vendedores.
  function sellerState(s) {
    if (!s) return 'NONE';
    if (s.closed_at) return 'CLOSED';
    if (s.disconnected_at) return 'DISCONNECTED';
    if (!sellerCountryOpen(s)) return 'COUNTRY_NOT_AVAILABLE';
    if (s.terms_version !== licenses.SELLER_TERMS.version) return 'SIGNATURE_REQUIRED';
    if (s.charges_enabled) return 'READY';
    return s.details_submitted ? 'RESTRICTED' : 'ONBOARDING';
  }
  const sellerReady = (s) => sellerState(s) === 'READY';
  const sellerDto = (s) => (s ? { state: sellerState(s), provider: s.provider, country: s.country, legalName: s.legal_name, chargesEnabled: s.charges_enabled, payoutsEnabled: s.payouts_enabled,
    detailsSubmitted: s.details_submitted, signedAt: iso(s.signed_at), signedTermsVersion: s.terms_version } : null);

  // GET /store/v1/seller
  async function sellerStatus({ userId }) {
    const s = (await pool.query(SELLER_SQL, [userId])).rows[0] || null;
    // Los países en los que ESTA cuenta puede vender: los abiertos y, si tiene excepción, los suyos.
    const own = sellerHandles.size ? sellerHandles.get((await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [userId])).rows[0]?.handle) : null;
    return { seller: sellerDto(s), feeBps: licenses.PLATFORM_FEE_BPS, currency: licenses.CURRENCY, paymentsConfigured: Boolean(s ? (s.provider === 'PAYPAL' ? paypal : stripe) : stripe || paypal),
      sellerCountries: [...new Set([...sellerCountries, ...paypalCountries, ...(own || [])])].sort(),
      // De esos, los que cobran con PayPal; los demás, con Stripe.
      paypalCountries: [...paypalCountries].filter((c) => !sellerCountries.has(c) && !own?.has(c)).sort(), sellerTerms: licenses.SELLER_TERMS };
  }
  // POST /store/v1/seller/onboarding {country, legalName, accept: true, termsVersion} → { url } del alta de Stripe, o { url: null } si su
  // cuenta ya cobra (solo vuelve a firmar). Es la FIRMA del productor:
  // guarda la versión y la huella de las condiciones (licenses.SELLER_TERMS), la fecha, la IP y el navegador. Repetible: reutiliza la
  // cuenta conectada y renueva la firma (así se vuelve a firmar cuando cambian las condiciones). El país no cambia después.
  // En un país de PayPal, `url` es la de la orden de 1 USD que nunca se cobra, y lo termina finishPaypal.
  async function startOnboarding({ userId, country, legalName, accept, termsVersion, ip = null, ua = null } = {}) {
    payments();
    const name = legalNameOf(legalName);
    if (accept !== true) throw inputInvalid('ACCEPT_REQUIRED');
    if (termsVersion !== licenses.SELLER_TERMS.version) throw conflict('TERMS_CHANGED', 'the store terms changed; read them again', { termsVersion: licenses.SELLER_TERMS.version });
    let s = (await pool.query(SELLER_SQL, [userId])).rows[0] || null;
    const at = new Date(now());
    const signature = [licenses.SELLER_TERMS.version, licenses.SELLER_TERMS.sha256, at, ip ? String(ip).slice(0, 64) : null, ua ? String(ua).slice(0, 512) : null];
    const handle = s ? s.handle : (await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [userId])).rows[0]?.handle;
    const provider = s ? sellerCountryOpen(s) && s.provider : providerFor(countryOf(country), handle);
    if (!provider) throw conflict('COUNTRY_NOT_AVAILABLE', "the store isn't available in your country yet", { role: 'SELLER' });
    const api = payments(provider);
    if (!s) {
      if (!handle) throw conflict('PROFILE_REQUIRED', 'create your public profile before selling');
      if (provider === 'PAYPAL') {
        let order;
        try { order = await api.createConnectOrder({ returnUrl: `${webOrigin}/?store=paypal-return`, cancelUrl: `${webOrigin}/?store=paypal-canceled` }); } catch (error) { throw providerError(error); }
        await pool.query(`INSERT INTO store_paypal_connects(user_id, paypal_order_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10::timestamptz)
          ON CONFLICT (user_id) DO UPDATE SET (paypal_order_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua, expires_at)
            = (EXCLUDED.paypal_order_id, EXCLUDED.country, EXCLUDED.legal_name, EXCLUDED.terms_version, EXCLUDED.terms_sha256, EXCLUDED.signed_at, EXCLUDED.signed_ip, EXCLUDED.signed_ua, EXCLUDED.expires_at)`,
        [userId, order.id, countryOf(country), name, ...signature, new Date(at.getTime() + PAYPAL_CONNECT_TTL_MS)]);
        return { url: order.url };
      }
      const noStripe = () => conflict('COUNTRY_NOT_AVAILABLE', "Stripe can't open a seller account in your country yet", { role: 'SELLER', provider: true });
      let account;
      try { account = await api.createAccount({ country: countryOf(country), userId, displayName: name, handle, profileUrl: `${webOrigin}/${handle}` }); } catch (error) {
        // Stripe no abre cuentas en ese país, aunque esté en nuestra lista: el mismo aviso que un país cerrado.
        if (error && error.code === 'COUNTRY_UNSUPPORTED') throw noStripe();
        throw providerError(error);
      }
      // Hay países en los que la cuenta se crea pero nunca podrá cobrar: se dice ahora, no tras rellenar el alta.
      let facts;
      try { facts = await api.retrieveAccount(account.id); } catch (error) { throw providerError(error); }
      if (!facts.countrySupported) throw noStripe();
      await pool.query(`INSERT INTO store_sellers(user_id, provider_account_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua)
        VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9) ON CONFLICT (user_id) DO NOTHING`, [userId, account.id, countryOf(country), name, ...signature]);
      s = (await pool.query(SELLER_SQL, [userId])).rows[0];
    } else {
      // Desconectó BeatGaler de su Stripe y vuelve («Connect again»): si Stripe ya no deja ver aquella cuenta, se le abre una nueva. Los
      // pedidos ya hechos conservan la cuenta con la que se cobraron.
      if (s.disconnected_at) {
        let gone = false;
        try { await api.retrieveAccount(s.provider_account_id); } catch (error) {
          if (!(error instanceof PaymentError) || error.retryable) throw providerError(error);
          gone = true;
        }
        if (gone) {
          let account;
          try { account = await api.createAccount({ country: s.country, userId, displayName: name, replaces: s.provider_account_id, handle: s.handle, profileUrl: `${webOrigin}/${s.handle}` }); } catch (error) { throw providerError(error); }
          await pool.query(`UPDATE store_sellers SET provider_account_id = $2, charges_enabled = false, payouts_enabled = false, details_submitted = false, disconnected_at = NULL, updated_at = now()
            WHERE user_id = $1`, [userId, account.id]);
          s = (await pool.query(SELLER_SQL, [userId])).rows[0];
        }
      }
      await pool.query(`UPDATE store_sellers SET legal_name = $2, terms_version = $3, terms_sha256 = $4, signed_at = $5::timestamptz, signed_ip = $6, signed_ua = $7, closed_at = NULL, updated_at = now()
        WHERE user_id = $1`, [userId, name, ...signature]);
      if (s.charges_enabled && !s.disconnected_at) return { url: null };
    }
    try {
      const link = await api.createAccountLink({ account: s.provider_account_id, refreshUrl: `${webOrigin}/?store=onboarding-refresh`, returnUrl: `${webOrigin}/?store=onboarding-return` });
      return { url: link.url };
    } catch (error) { throw providerError(error); }
  }
  // POST /store/v1/seller/paypal: el productor vuelve de aprobar en PayPal la orden que creó startOnboarding. Se lee la de ESE usuario, que
  // guardamos nosotros (de la dirección no se cree nada), y vale una vez: se borra después de leerla, para que un corte con PayPal se pueda repetir. La cuenta que cobra es la que la aprobó, si está verificada y es del
  // país que declaró. La orden no se cobra nunca.
  async function finishPaypal({ userId } = {}) {
    const api = payments('PAYPAL');
    const trip = (await pool.query('SELECT * FROM store_paypal_connects WHERE user_id = $1 AND expires_at > $2::timestamptz', [userId, new Date(now())])).rows[0];
    const again = () => conflict('PAYPAL_CONNECT_EXPIRED', 'connect PayPal again');
    if (!trip) throw again();
    let who;
    try { who = await api.readConnectOrder(trip.paypal_order_id); } catch (error) { throw providerError(error); }
    if (!(await pool.query('DELETE FROM store_paypal_connects WHERE user_id = $1 AND paypal_order_id = $2 RETURNING 1', [userId, trip.paypal_order_id])).rowCount) throw again();
    const { account } = who;
    const reason = !who.approved ? 'NOT_APPROVED' : !account ? 'NO_ACCOUNT' : !who.verified ? 'NOT_VERIFIED' : who.country !== trip.country || !paypalCountries.has(trip.country) ? 'OTHER_COUNTRY' : null;
    if (reason) throw conflict('PAYPAL_NOT_CONNECTED', 'that PayPal account cannot be connected', { reason });
    try {
      await pool.query(`INSERT INTO store_sellers(user_id, provider, provider_account_id, country, legal_name, charges_enabled, payouts_enabled, details_submitted, terms_version, terms_sha256, signed_at, signed_ip, signed_ua)
        VALUES ($1, 'PAYPAL', $2, $3, $4, true, true, true, $5, $6, $7, $8, $9) ON CONFLICT (user_id) DO NOTHING`,
      [userId, account, trip.country, trip.legal_name, trip.terms_version, trip.terms_sha256, trip.signed_at, trip.signed_ip, trip.signed_ua]);
    } catch (error) {
      if (error.code === '23505') throw conflict('ACCOUNT_IN_USE', 'that PayPal account already sells on BeatGaler');
      throw error;
    }
    return sellerStatus({ userId });
  }
  // POST /store/v1/seller/refresh: vuelve a leer la cuenta en Stripe (al volver del alta, sin esperar al webhook). La de PayPal no tiene
  // estado que leer.
  async function refreshSeller({ userId }) {
    const s = (await pool.query(SELLER_SQL, [userId])).rows[0] || null;
    if (!s) throw notFound('seller');
    if (s.provider === 'PAYPAL') return sellerStatus({ userId });
    let facts;
    try { facts = await payments('STRIPE').retrieveAccount(s.provider_account_id); } catch (error) { throw providerError(error); }
    await applyAccountFacts(pool, facts);
    return sellerStatus({ userId });
  }

  return Object.freeze({ sellerState, sellerReady, sellerStatus, startOnboarding, finishPaypal, refreshSeller });
}

module.exports = { createSellers };
