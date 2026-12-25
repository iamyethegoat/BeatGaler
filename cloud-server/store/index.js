'use strict';
// Composición de la tienda (BEATGALER_STORE_ENABLED), para store/routes.js.
// Países abiertos a compradores: BEATGALER_STORE_BUYER_COUNTRIES (ISO de 2 letras, separados por comas); vacía → nadie compra. Los de
// vendedores y las claves de cada proveedor las lee su archivo (stripe-provider.js, paypal-provider.js); sin ninguno la tienda monta igual, pero
// vender y comprar responden 503 y el registro lo dice.
// Impuesto (vat.js): BEATGALER_STORE_TAX_COUNTRIES, los países donde el comprador paga IVA además del precio.
const { startPeriodicPass } = require('../periodic-pass');
const { recordError } = require('../error-log');
const { countrySet } = require('./country-lists');
const { createDelivery } = require('./delivery');
const { createPaypalProvider } = require('./paypal-provider');
const { createProviders } = require('./providers');
const { createStore } = require('./store');
const { createStripeProvider } = require('./stripe-provider');
const { createTaxRules } = require('./vat');
const { createStoreWebhooks } = require('./webhooks');

const PASS_MS = 60_000;

// stripe, paypal: un doble (pruebas) o undefined → el cliente real con las claves del entorno. sharePublic: el de /share/v1 (arrienda el bot de
// solo lectura con el que el navegador del comprador descarga) o null. inbox, sendMail: opcionales.
function buildStoreServices({
  pool, authority, keyring, fileKeys, env = {}, webOrigin, stripe, paypal,
  sharePublic = null, inbox = null, sendMail = null, log = () => {},
} = {}) {
  const taxed = countrySet(env.BEATGALER_STORE_TAX_COUNTRIES);
  // Los proveedores de pago, por orden: en un país que abren dos, el primero.
  const providers = createProviders([
    createStripeProvider({ env, client: stripe, taxed, pool, webOrigin, log }),
    createPaypalProvider({ env, client: paypal, pool, webOrigin, log }),
  ], { log });
  const tax = createTaxRules({ buyers: countrySet(env.BEATGALER_STORE_BUYER_COUNTRIES), taxed, payable: providers.list.every((p) => p.taxReady), log });
  const store = createStore({ pool, authority, keyring, providers, webOrigin, tax, log });
  const delivery = createDelivery({ store, fileKeys, inbox, sendMail });
  const running = Object.fromEntries(providers.list.map((p) => [p.id, p.start({ store, delivery })]));
  const webhooks = createStoreWebhooks({ store, delivery, sources: Object.fromEntries(Object.entries(running).map(([id, r]) => [id, r.notices])) });
  const sessions = sharePublic ? sharePublic.sessionsFor(({ token }) => delivery.visitorDoor({ token })) : null;

  // Cada minuto: avisos pendientes de reintento, lo que cada proveedor tenga a medias, pedidos sin pagar que caducaron y correos de compra
  // que fallaron.
  const tasks = [['drain', webhooks.drain], ...Object.values(running).flatMap((r) => r.tasks), ['sweep', store.sweep], ['purchase mails', delivery.retryMails]];
  const stop = startPeriodicPass({ intervalMs: PASS_MS, run: async () => {
    for (const [event, run] of tasks) await run().catch((error) => recordError('store', error, { event }));
  } });
  return Object.freeze({
    store, delivery, webhooks, sessions, stop,
    // La página de un pedido espera su pago: que su proveedor mire ya cómo va.
    nudge: (orderId) => { for (const r of Object.values(running)) r.nudge?.(orderId); },
    taxes: running.STRIPE.taxes, paypal: running.PAYPAL.orders,
    paymentsConfigured: providers.list.some((p) => p.client),
  });
}

module.exports = { buildStoreServices };
