'use strict';
// Stripe como proveedor de la tienda (forma: providers.js): cada productor cobra con su cuenta conectada, por cargo directo.
// Entorno: STRIPE_SECRET_KEY (en producción, además, real: `_live_`), STRIPE_CONNECT_WEBHOOK_SECRET (`whsec_…`: cobrar sin poder recibir
// los avisos dejaría compras pagadas sin entregar) y, para los países con impuesto, STRIPE_PUBLISHABLE_KEY, la pareja de la secreta: ahí la
// tarjeta se da en la página del pedido. Una clave mala deja apagado lo suyo y lo dice en el registro; nunca impide arrancar el Cloud.

const { isProduction } = require('../state-dir');
const licenses = require('./licenses');
const { conflict } = require('./inputs');
const { countrySet, sellerExceptions } = require('./country-lists');
const { PaymentError } = require('./payment-error');
const { createPayments } = require('./payments');
const { readSeller, insertSeller, signSeller, applyAccountFacts } = require('./seller-rows');
const { createStripeClient } = require('./stripe');
const { createStripeNotices } = require('./stripe-notices');
const { createTaxPayments, createTaxRows } = require('./tax-payment');

const CHECKOUT_TTL_MS = 31 * 60_000; // Stripe exige al menos 30 min de vida para su página de pago

// → { client | null, webhookSecret | null, publishableKey | null, livemode: true | false | null (no se mira) }
function readConfig({ env, client: given, taxed, log }) {
  const secretKey = String(env.STRIPE_SECRET_KEY || '').trim();
  let client = given !== undefined ? given : null;
  if (given === undefined && secretKey) {
    if (isProduction(env) && !/^(sk|rk)_live_/.test(secretKey)) log('[store] STRIPE_SECRET_KEY is not a live key: payments stay off in production');
    else try { client = createStripeClient({ secretKey }); } catch { log('[store] STRIPE_SECRET_KEY is not a valid Stripe key: payments stay off'); }
  }
  let webhookSecret = String(env.STRIPE_CONNECT_WEBHOOK_SECRET || '').trim() || null;
  if (given === undefined && client && !/^whsec_[A-Za-z0-9_]{8,}$/.test(webhookSecret || '')) {
    log('[store] STRIPE_CONNECT_WEBHOOK_SECRET is missing or is not a webhook signing secret (whsec_…): payments stay off');
    client = null; webhookSecret = null;
  }
  let publishableKey = String(env.STRIPE_PUBLISHABLE_KEY || '').trim() || null;
  const mode = /_(live|test)_/.exec(secretKey)?.[1] || '(?:live|test)';
  if (client && taxed.size && !new RegExp(`^pk_${mode}_[A-Za-z0-9]{8,}$`).test(publishableKey || '')) {
    log('[store] STRIPE_PUBLISHABLE_KEY is missing or is not the pair of the secret key: countries with tax stay closed');
    publishableKey = null;
  }
  return { client, webhookSecret, publishableKey, livemode: given === undefined && client ? secretKey.includes('_live_') : null };
}

// client: un doble (pruebas), null (apagado) o undefined → el real, con las claves del entorno. taxed: los países con impuesto.
function createStripeProvider({ env = {}, client: given, taxed = new Set(), pool, webOrigin, log = () => {} }) {
  const { client, webhookSecret, publishableKey, livemode } = readConfig({ env, client: given, taxed, log });
  const countries = countrySet(env.BEATGALER_STORE_SELLER_COUNTRIES);
  // Productores concretos que venden desde un país cerrado; solo saltan ese filtro, nada más.
  const handles = sellerExceptions(env.BEATGALER_STORE_SELLER_HANDLES);

  const profileUrl = (handle) => `${webOrigin}/${handle}`;
  async function onboardingLink(account) {
    const link = await client.createAccountLink({
      account, refreshUrl: `${webOrigin}/?store=onboarding-refresh`, returnUrl: `${webOrigin}/?store=onboarding-return`,
    });
    return { url: link.url };
  }

  async function connect({ userId, handle, country, name, signature }) {
    const closed = () => conflict('COUNTRY_NOT_AVAILABLE', "Stripe can't open a seller account in your country yet", { role: 'SELLER', provider: true });
    let account;
    try { account = await client.createAccount({ country, userId, displayName: name, handle, profileUrl: profileUrl(handle) }); } catch (error) {
      // Stripe no abre cuentas en ese país, aunque esté en nuestra lista: el mismo aviso que un país cerrado.
      throw error && error.code === 'COUNTRY_UNSUPPORTED' ? closed() : error;
    }
    // Hay países en los que la cuenta se crea pero nunca podrá cobrar: se dice ahora, no tras rellenar el alta.
    if (!(await client.retrieveAccount(account.id)).countrySupported) throw closed();
    await insertSeller(pool, { userId, provider: 'STRIPE', account: account.id, country, name, signature });
    return onboardingLink((await readSeller(pool, userId)).provider_account_id);
  }

  // Desconectó BeatGaler de su Stripe y vuelve («Connect again»): si Stripe ya no deja ver aquella cuenta, se le abre una nueva. Los
  // pedidos ya hechos conservan la cuenta con la que se cobraron. → la fila como quedó
  async function reconnect(seller, { userId, name }) {
    try { await client.retrieveAccount(seller.provider_account_id); return seller; } catch (error) {
      if (!(error instanceof PaymentError) || error.retryable) throw error;
    }
    const account = await client.createAccount({ country: seller.country, userId, displayName: name, replaces: seller.provider_account_id,
      handle: seller.handle, profileUrl: profileUrl(seller.handle) });
    await pool.query(`UPDATE store_sellers SET provider_account_id = $2, charges_enabled = false, payouts_enabled = false, details_submitted = false,
        disconnected_at = NULL, updated_at = now()
      WHERE user_id = $1`, [userId, account.id]);
    return readSeller(pool, userId);
  }
  async function renew(seller, { userId, name, signature }) {
    const current = seller.disconnected_at ? await reconnect(seller, { userId, name }) : seller;
    await signSeller(pool, { userId, name, signature });
    if (current.charges_enabled && !current.disconnected_at) return { url: null };
    return onboardingLink(current.provider_account_id);
  }

  return Object.freeze({
    id: 'STRIPE', client, taxReady: !client || publishableKey !== null,
    opensIn: (country, handle) => countries.has(country) || Boolean(handles.get(handle)?.has(country)),
    countriesFor: (handle) => [...countries, ...(handles.get(handle) || [])],

    connect, renew,
    async refresh(seller) { await applyAccountFacts(pool, await client.retrieveAccount(seller.provider_account_id)); },

    feeOf: licenses.feeOf,
    openPayment: ({ account, orderId, amountMinor, currency, productName, feeMinor, customerEmail, returnUrl, cancelUrl, at }) => client.createCheckoutSession({
      account, orderId, amountMinor, currency, productName, feeMinor, customerEmail,
      successUrl: returnUrl, cancelUrl, expiresAt: new Date(at.getTime() + CHECKOUT_TTL_MS) }),
    taxOnOrderPage: true, orderPageKey: publishableKey, taxTtlMs: CHECKOUT_TTL_MS,
    watched: false,
    refund: (order) => client.refundPayment({ account: order.seller_account_id, paymentIntent: order.provider_payment_id, orderId: order.order_id }),

    start({ store, delivery }) {
      // Aunque se quite un país de la lista de impuestos, lo que quedó a medias se termina.
      const taxes = client ? createTaxPayments({ rows: createTaxRows({ pool }), stripe: client, countryAllowed: store.parts.tax.countryAllowed,
        onFinal: createPayments({ store, delivery }).taxFinal, log }) : null;
      return { taxes, tasks: taxes ? [['tax pass', taxes.pass]] : [], notices: createStripeNotices({ store, delivery, secret: webhookSecret, livemode }) };
    },
  });
}

module.exports = { createStripeProvider };
