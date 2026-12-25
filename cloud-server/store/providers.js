'use strict';
// Con quién cobran los productores. Cada proveedor de pago es un objeto con la misma forma (stripe-provider.js, paypal-provider.js) y el
// resto de la tienda solo usa esa forma. Para añadir otro: escribir su archivo, ponerlo en la lista de index.js,
// darle aquí su ruta de avisos y admitir su id en la base (los CHECK de `provider`, 0124 y 0125).

const { CatalogQueryError } = require('../catalog/cursor');
const { PaymentError } = require('./payment-error');

/**
 * @typedef {object} PaymentProvider
 * @property {string} id  Lo que guardan los pedidos y los vendedores en `provider`.
 * @property {object|null} client  Su cliente HTTP; null: apagado o mal configurado (vender y comprar con él → 503).
 * @property {boolean} taxReady  ¿Puede cobrar hoy una compra con impuesto?
 * @property {(country: string, handle?: string) => boolean} opensIn  ¿Cobran con él los productores de ese país?
 * @property {(handle?: string) => string[]} countriesFor  Esos países, para ese productor.
 *
 * El productor:
 * @property {(who: object) => Promise<{url: string|null}>} connect  Empieza el alta de quien aún no vende. url: a dónde se le manda.
 * @property {(seller: object, who: object) => Promise<{url: string|null}>} renew  Ya vendía: vuelve a firmar y, si hace falta, a conectarse.
 * @property {((seller: object) => Promise<void>)|null} refresh  Vuelve a leer el estado de su cuenta; null: no tiene.
 *
 * La compra:
 * @property {(priceMinor: number) => number} feeOf  La comisión de BeatGaler.
 * @property {(sale: object) => Promise<{id: string, url: string}>} openPayment  Abre la página donde se paga.
 * @property {boolean} taxOnOrderPage  Una compra con impuesto se paga en la página del pedido, no en una suya.
 * @property {string|null} [orderPageKey]  La clave pública que esa página necesita.
 * @property {number} taxTtlMs  Cuánto puede tardar en pagarse una compra con impuesto.
 * @property {boolean} watched  Los pedidos sin pagar los mira y los cierra él (check_at); si no, los cierra checkout.sweep.
 * @property {((order: object) => Promise<void>)|null} refund  Devuelve un cobro entero; null: solo puede devolverlo el productor.
 *
 * Con la tienda montada:
 * @property {(services: {store: object, delivery: object}) => object} start  → { tasks: [[nombre, pasada]], notices: { read, effects } | null, nudge? }
 */

// Dónde recibe sus avisos cada proveedor.
const NOTICE_PATHS = Object.freeze({ STRIPE: '/webhooks/stripe-connect', PAYPAL: '/webhooks/paypal' });
const NOTICE_MAX_BYTES = 256 * 1024;

const unavailable = () => new CatalogQueryError('STORE_PAYMENTS_UNAVAILABLE', 503, 'payments are not configured', {});

/** list: por orden de preferencia; un país que abren dos es del primero. */
function createProviders(list, { log = () => {} } = {}) {
  const of = (id) => {
    const provider = list.find((p) => p.id === id);
    if (!provider) throw new Error(`unknown payment provider ${id}`);
    return provider;
  };
  return Object.freeze({
    list,
    of,
    /** Ese proveedor, encendido; o 503. */
    need(id) {
      const provider = of(id);
      if (!provider.client) throw unavailable();
      return provider;
    },
    needAny() { if (!list.some((p) => p.client)) throw unavailable(); },
    /** Con quién empieza a cobrar un productor de ese país, o null si está cerrado. Quien ya empezó conserva el suyo. */
    forCountry: (country, handle) => list.find((p) => p.opensIn(country, handle)) || null,
    opensTo: (seller) => of(seller.provider).opensIn(seller.country, seller.handle),
    /** El fallo de un proveedor, tal como se le cuenta al cliente. Cualquier otro error pasa igual. */
    failure(error) {
      if (!(error instanceof PaymentError)) return error;
      log(`[store] ${error.provider} code=${error.code}`);
      return new CatalogQueryError('PAYMENT_PROVIDER_UNAVAILABLE', 502, 'the payment provider did not accept the request', { providerCode: error.code });
    },
  });
}

module.exports = { NOTICE_PATHS, NOTICE_MAX_BYTES, createProviders };
