'use strict';
// La tienda de beats: vender (alta del productor en Stripe o PayPal, precios por beat y licencia), ofrecer (lo que ve el público) y comprar
// (checkout). Contrato: docs/plans/tienda/CONTRATO.md. El pago confirmado, la entrega y el acceso a los archivos viven en delivery.js y
// webhooks.js; aquí nada entrega archivos.
// Reglas:
//  - Cada productor cobra con SU cuenta, de Stripe (cargo directo) o de PayPal según su país: uno solo. BeatGaler no toca el dinero; su comisión es licenses.PLATFORM_FEE_BPS (0).
//  - Solo se vende un beat que sale en público (public-visibility.publicBeatSql), de un productor con la cuenta lista, y solo las licencias
//    cuyos archivos necesarios existen de verdad en el beat (licenses.missingFiles); los extras (stems, proyecto) se incluyen si los hay. Un beat privado, en la papelera o retirado deja de venderse sin borrar sus precios.
//  - Importe, licencia, archivos y texto del contrato los fija el servidor al crear el pedido; del cliente solo se acepta lo que eligió
//    (beat, licencia) y lo que vio (precio, archivos y versión de los términos), para negarse si ya no coincide.
//  - Exclusiva: una reserva única por beat dentro de la transacción que crea el pedido; dos compradores a la vez → uno recibe 409.
//  - El pedido no depende del vendedor (sin claves foráneas): sobrevive a que borre el beat o la cuenta.
// Sin esperas externas dentro de una transacción: al proveedor se le llama entre dos transacciones cortas.

const crypto = require('crypto');
const { CatalogQueryError } = require('../catalog/cursor');
const { createLibraryTx } = require('../catalog/library-tx');
const { createShareLimits } = require('../catalog/share-limits');
const { PaymentError } = require('./payment-error');
const { createTaxRules } = require('./vat');
const { rateLimited } = require('./inputs');
const { createOrderTokens, createEmailBox } = require('./order-record');
const { applyAccountFacts } = require('./seller-rows');
const { createSellers } = require('./sellers');
const { createOffers } = require('./offers');
const { createCheckout } = require('./checkout');
const { createOrderLists } = require('./order-lists');

const MINUTE = 60_000;
const STORE_LIMITS = Object.freeze({
  checkout: Object.freeze({ max: 10, windowMs: 10 * MINUTE }), // por cuenta u origen
  offer: Object.freeze({ max: 120, windowMs: MINUTE }),
  open: Object.freeze({ max: 30, windowMs: MINUTE }),
  access: Object.freeze({ max: 240, windowMs: MINUTE }), // archivos por pedido
  pay: Object.freeze({ max: 10, windowMs: 10 * MINUTE }), // tarjetas y repeticiones por pedido
  payStatus: Object.freeze({ max: 60, windowMs: MINUTE }), // preguntas de la página que paga, por pedido
  notFound: Object.freeze({ max: 20, windowMs: 10 * MINUTE, blockMs: 10 * MINUTE }), // enlaces de pedido inexistentes por origen
  paypalNudge: Object.freeze({ max: 1, windowMs: 5_000 }), // mirar un pedido en PayPal mientras su página espera
  paypalNotice: Object.freeze({ max: 300, windowMs: MINUTE }), // comprobar una firma cuesta una llamada a PayPal
  paypalNoticeFrom: Object.freeze({ max: 100, windowMs: MINUTE }), // de ellas, por origen
  playedMs: 1,
});

// stripe: el cliente (store/stripe.js) o un doble con sus mismos métodos; null → vender y comprar responden 503 STORE_PAYMENTS_UNAVAILABLE.
// paypal: el cliente de store/paypal.js, o null: apagado. webOrigin: el origen de la Web (las páginas a las que vuelve el proveedor).
// tax: vat.createTaxRules (qué países de compradores están abiertos y su impuesto). sellerCountries: los abiertos a vendedores (Set de ISO).
// Vacíos → nadie compra ni vende (falla cerrado). publishableKey: la de Stripe, para pagar en la página del pedido.
// sellerHandles: excepciones a sellerCountries (sellerExceptions); solo saltan ese filtro, nada más.
// paypalCountries: los países cuyos productores cobran con PayPal; en uno que está en las dos listas gana Stripe.
function createStore({ pool, authority, keyring, stripe = null, paypal = null, webOrigin, sellerCountries = new Set(), sellerHandles = new Map(), paypalCountries = new Set(), tax = createTaxRules(), publishableKey = null, limits = null, now = () => new Date(), randomUUID = () => crypto.randomUUID(), log = () => {} } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createStore requires a pool');
  if (!authority) throw new Error('createStore requires the catalog authority');
  if (typeof webOrigin !== 'string' || !/^https?:\/\/[^/]+$/.test(webOrigin)) throw new Error('createStore requires the Web origin');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'store' });
  const tokens = createOrderTokens({ keyring });
  const emails = createEmailBox({ keyring });
  const lim = limits || createShareLimits({ limits: STORE_LIMITS, now: () => new Date(now()).getTime() });
  const take = (name, key, n = 1) => { const ms = lim.take(name, key, n); if (ms) throw rateLimited(ms); };
  // El cliente del proveedor; sin decir cuál, el que haya. Ninguno → 503.
  const payments = (provider) => {
    const client = provider === 'PAYPAL' ? paypal : provider === 'STRIPE' ? stripe : stripe || paypal;
    if (!client) throw new CatalogQueryError('STORE_PAYMENTS_UNAVAILABLE', 503, 'payments are not configured', {});
    return client;
  };
  const providerError = (error) => {
    if (!(error instanceof PaymentError)) return error;
    log(`[store] ${error.provider} code=${error.code}`);
    return new CatalogQueryError('PAYMENT_PROVIDER_UNAVAILABLE', 502, 'the payment provider did not accept the request', { providerCode: error.code });
  };

  const sellers = createSellers({ pool, stripe, paypal, payments, providerError, webOrigin, sellerCountries, sellerHandles, paypalCountries, now });
  const { sellerState: _state, sellerReady: _ready, ...selling } = sellers;
  const { offerFacts: _facts, ...offering } = createOffers({ pool, libraryTx, sellers, tax, take, now });
  return Object.freeze({
    ...selling, applyAccountFacts, ...offering,
    ...createCheckout({ pool, tokens, emails, offers: { offerFacts: _facts }, payments, providerError, tax, take, webOrigin, now, randomUUID }),
    ...createOrderLists({ pool, tokens }),
    // Lo que comparten delivery.js, payments.js, webhooks.js y paypal-orders.js.
    parts: Object.freeze({ pool, libraryTx, tokens, emails, lim, take, payments, webOrigin, tax, publishableKey, now, randomUUID, log }),
  });
}

module.exports = { createStore };
