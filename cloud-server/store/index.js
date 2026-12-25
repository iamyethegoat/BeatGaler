'use strict';
// Ola 7 · composición de la tienda (BEATGALER_STORE_ENABLED). → { store, delivery, webhooks, paypal, taxes, sessions, stop } para store/routes.js.
// Países abiertos: BEATGALER_STORE_BUYER_COUNTRIES y BEATGALER_STORE_SELLER_COUNTRIES (ISO de 2 letras, separados por comas); vacías →
// nadie compra o nadie vende.
// Sin una STRIPE_SECRET_KEY válida (en producción, además, real: `_live_`) la tienda monta igual, pero vender y comprar responden 503 y
// el registro lo dice; lo mismo sin un STRIPE_CONNECT_WEBHOOK_SECRET con forma
// de secreto (`whsec_…`): cobrar sin poder recibir los avisos dejaría compras pagadas sin entregar. Una clave mala nunca impide arrancar el Cloud.
// Impuesto (vat.js): BEATGALER_STORE_TAX_COUNTRIES, los países donde el comprador paga IVA además del precio. Con Stripe la tarjeta se da en la
// página del pedido, que necesita STRIPE_PUBLISHABLE_KEY (pública, del mismo modo que la secreta); sin ella esos países quedan cerrados.
// PayPal: BEATGALER_STORE_PAYPAL_COUNTRIES (los países cuyos productores cobran con PayPal) y PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET y
// PAYPAL_WEBHOOK_ID. Lista vacía → apagado: ni se mira nada ni existe su ruta de avisos. En producción se llama siempre a PayPal real; fuera
// de ella, siempre al sandbox: unas claves del otro lado no valen.
const { startPeriodicPass } = require('../periodic-pass');
const { isProduction } = require('../state-dir');
const { recordError } = require('../error-log');
const { createStripeClient } = require('./stripe');
const { createPaypalClient } = require('./paypal');
const { createPaypalOrders } = require('./paypal-orders');
const { countrySet, sellerExceptions } = require('./country-lists');
const { createStore } = require('./store');
const { createDelivery } = require('./delivery');
const { createStoreWebhooks } = require('./webhooks');
const { createPayments } = require('./payments');
const { createTaxPayments, createTaxRows } = require('./tax-payment');
const { createTaxRules } = require('./vat');

const PASS_MS = 60_000;

// stripe, paypal: un doble (pruebas) o undefined → el cliente real con las claves del entorno. sharePublic: el de /share/v1 (arrienda el bot de
// solo lectura con el que el navegador del comprador descarga) o null. inbox, sendMail: opcionales.
function buildStoreServices({ pool, authority, keyring, fileKeys, env = {}, webOrigin, stripe, paypal, sharePublic = null, inbox = null, sendMail = null, log = () => {} } = {}) {
  const secretKey = String(env.STRIPE_SECRET_KEY || '').trim();
  let client = stripe !== undefined ? stripe : null;
  if (stripe === undefined && secretKey) {
    if (isProduction(env) && !/^(sk|rk)_live_/.test(secretKey)) log('[store] STRIPE_SECRET_KEY is not a live key: payments stay off in production');
    else try { client = createStripeClient({ secretKey }); } catch { log('[store] STRIPE_SECRET_KEY is not a valid Stripe key: payments stay off'); }
  }
  let webhookSecret = String(env.STRIPE_CONNECT_WEBHOOK_SECRET || '').trim() || null;
  if (stripe === undefined && client && !/^whsec_[A-Za-z0-9_]{8,}$/.test(webhookSecret || '')) {
    log('[store] STRIPE_CONNECT_WEBHOOK_SECRET is missing or is not a webhook signing secret (whsec_…): payments stay off');
    client = null; webhookSecret = null;
  }
  const paypalCountries = countrySet(env.BEATGALER_STORE_PAYPAL_COUNTRIES);
  let paypalClient = null;
  if (paypalCountries.size) {
    try {
      paypalClient = paypal || createPaypalClient({ clientId: env.PAYPAL_CLIENT_ID, clientSecret: env.PAYPAL_CLIENT_SECRET, webhookId: env.PAYPAL_WEBHOOK_ID, live: isProduction(env) });
    } catch { log('[store] PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET or PAYPAL_WEBHOOK_ID is missing or not valid: PayPal stays off'); }
  }
  const taxed = countrySet(env.BEATGALER_STORE_TAX_COUNTRIES);
  let publishableKey = String(env.STRIPE_PUBLISHABLE_KEY || '').trim() || null;
  const mode = /_(live|test)_/.exec(secretKey)?.[1] || '(?:live|test)';
  if (client && taxed.size && !new RegExp(`^pk_${mode}_[A-Za-z0-9]{8,}$`).test(publishableKey || '')) {
    log('[store] STRIPE_PUBLISHABLE_KEY is missing or is not the pair of the secret key: countries with tax stay closed');
    publishableKey = null;
  }
  const tax = createTaxRules({ buyers: countrySet(env.BEATGALER_STORE_BUYER_COUNTRIES), taxed, payable: !client || publishableKey !== null, log });
  const store = createStore({ pool, authority, keyring, stripe: client, paypal: paypalClient, webOrigin, log, tax, publishableKey,
    sellerCountries: countrySet(env.BEATGALER_STORE_SELLER_COUNTRIES),
    sellerHandles: sellerExceptions(env.BEATGALER_STORE_SELLER_HANDLES), paypalCountries: paypalClient ? paypalCountries : new Set() });
  const delivery = createDelivery({ store, fileKeys, inbox, sendMail });
  const paypalOrders = paypalClient ? createPaypalOrders({ store, delivery, api: paypalClient }) : null;
  // Aunque se quite un país de la lista, lo que quedó a medias se termina.
  const taxes = client ? createTaxPayments({ rows: createTaxRows({ pool }), stripe: client, countryAllowed: tax.countryAllowed, onFinal: createPayments({ store, delivery }).taxFinal, log }) : null;
  const webhooks = createStoreWebhooks({ store, delivery, secret: webhookSecret, paypal: paypalOrders,
    livemode: stripe === undefined && client ? secretKey.includes('_live_') : null });
  const sessions = sharePublic ? sharePublic.sessionsFor(({ token }) => delivery.visitorDoor({ token })) : null;
  // Cada minuto: eventos pendientes de reintento, compras con impuesto a medias, pedidos de PayPal por mirar, pedidos sin pagar que
  // caducaron y correos de compra que fallaron.
  const tried = (what, run) => run().catch((error) => recordError('store', error, { event: what }));
  const stop = startPeriodicPass({ intervalMs: PASS_MS, run: async () => {
    await tried('drain', webhooks.drain);
    if (taxes) await tried('tax pass', taxes.pass);
    if (paypalOrders) await tried('paypal pass', paypalOrders.pass);
    await tried('sweep', store.sweep);
    await tried('purchase mails', delivery.retryMails);
  } });
  return Object.freeze({ store, delivery, webhooks, paypal: paypalOrders, taxes, sessions, stop, paymentsConfigured: Boolean(client || paypalClient) });
}

module.exports = { buildStoreServices };
