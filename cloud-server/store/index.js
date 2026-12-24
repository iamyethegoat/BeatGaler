'use strict';
// Ola 7 · composición de la tienda (BEATGALER_STORE_ENABLED). → { store, delivery, webhooks, sessions, stop } para store/routes.js.
// Países abiertos: BEATGALER_STORE_BUYER_COUNTRIES y BEATGALER_STORE_SELLER_COUNTRIES (ISO de 2 letras, separados por comas); vacías →
// nadie compra o nadie vende.
// Sin una STRIPE_SECRET_KEY válida (en producción, además, real: `_live_`) la tienda monta igual, pero vender y comprar responden 503 y
// el registro lo dice; lo mismo sin un STRIPE_CONNECT_WEBHOOK_SECRET con forma
// de secreto (`whsec_…`): cobrar sin poder recibir los avisos dejaría compras pagadas sin entregar. Una clave mala nunca impide arrancar el Cloud.
const { startPeriodicPass } = require('../periodic-pass');
const { isProduction } = require('../state-dir');
const { createStripeClient } = require('./stripe');
const { createStore, countrySet, sellerExceptions } = require('./store');
const { createDelivery } = require('./delivery');
const { createStoreWebhooks } = require('./webhooks');

const PASS_MS = 60_000;

// stripe: un doble (pruebas) o undefined → el cliente real con la clave del entorno. sharePublic: el de /share/v1 (arrienda el bot de
// solo lectura con el que el navegador del comprador descarga) o null. inbox, sendMail: opcionales.
function buildStoreServices({ pool, authority, keyring, fileKeys, env = {}, webOrigin, stripe, sharePublic = null, inbox = null, sendMail = null, log = () => {} } = {}) {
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
  const store = createStore({ pool, authority, keyring, stripe: client, webOrigin, log,
    buyerCountries: countrySet(env.BEATGALER_STORE_BUYER_COUNTRIES), sellerCountries: countrySet(env.BEATGALER_STORE_SELLER_COUNTRIES),
    sellerHandles: sellerExceptions(env.BEATGALER_STORE_SELLER_HANDLES) });
  const delivery = createDelivery({ store, fileKeys, inbox, sendMail });
  const webhooks = createStoreWebhooks({ store, delivery, secret: webhookSecret,
    livemode: stripe === undefined && client ? secretKey.includes('_live_') : null });
  const sessions = sharePublic ? sharePublic.sessionsFor(({ token }) => delivery.visitorDoor({ token })) : null;
  // Cada minuto: eventos pendientes de reintento y pedidos sin pagar que caducaron.
  const stop = startPeriodicPass({ intervalMs: PASS_MS, run: async () => {
    await webhooks.drain().catch((error) => log(`[store] drain failed code=${String((error && error.code) || 'UNEXPECTED').slice(0, 40)}`));
    await store.sweep().catch((error) => log(`[store] sweep failed code=${String((error && error.code) || 'UNEXPECTED').slice(0, 40)}`));
  } });
  return Object.freeze({ store, delivery, webhooks, sessions, stop, paymentsConfigured: Boolean(client) });
}

module.exports = { buildStoreServices };
