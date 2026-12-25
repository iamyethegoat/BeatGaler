'use strict';
// La tienda de beats: vender (sellers.js), poner precio y ofrecer (offers.js), comprar (checkout.js) y las listas de compras y ventas
// (order-lists.js). Contrato: docs/plans/tienda/CONTRATO.md. El pago confirmado vive en payments.js, y la entrega y el acceso a los archivos en
// delivery.js; aquí nada entrega archivos.
// Reglas:
//  - Cada productor cobra con SU cuenta, de un solo proveedor según su país (providers.js). BeatGaler no toca el dinero; su comisión es
//    licenses.PLATFORM_FEE_BPS (0).
//  - Solo se vende un beat que sale en público (public-visibility.publicBeatSql), de un productor con la cuenta lista, y solo las licencias
//    cuyos archivos necesarios existen de verdad en el beat (licenses.missingFiles); los extras (stems, proyecto) se incluyen si los hay. Un
//    beat privado, en la papelera o retirado deja de venderse sin borrar sus precios.
//  - Importe, licencia, archivos y texto del contrato los fija el servidor al crear el pedido; del cliente solo se acepta lo que eligió
//    (beat, licencia) y lo que vio (precio, archivos y versión de los términos), para negarse si ya no coincide.
//  - Exclusiva: una reserva única por beat dentro de la transacción que crea el pedido; dos compradores a la vez → uno recibe 409.
//  - El pedido no depende del vendedor (sin claves foráneas): sobrevive a que borre el beat o la cuenta.
// Sin esperas externas dentro de una transacción: al proveedor se le llama entre dos transacciones cortas.

const crypto = require('crypto');
const { createLibraryTx } = require('../catalog/library-tx');
const { createShareLimits } = require('../catalog/share-limits');
const { createCheckout } = require('./checkout');
const { rateLimited } = require('./inputs');
const { createOffers } = require('./offers');
const { createOrderLists } = require('./order-lists');
const { createOrderTokens, createEmailBox } = require('./order-record');
const { createSellers } = require('./sellers');
const { createTaxRules } = require('./vat');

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

// providers: createProviders(…). webOrigin: el origen de la Web (las páginas a las que vuelve el proveedor). tax: vat.createTaxRules (qué países
// de compradores están abiertos y su impuesto); sin países abiertos nadie compra (falla cerrado).
function createStore({ pool, authority, keyring, providers, webOrigin, tax = createTaxRules(), limits = null,
  now = () => new Date(), randomUUID = () => crypto.randomUUID(), log = () => {} } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createStore requires a pool');
  if (!authority) throw new Error('createStore requires the catalog authority');
  if (!providers) throw new Error('createStore requires the payment providers');
  if (typeof webOrigin !== 'string' || !/^https?:\/\/[^/]+$/.test(webOrigin)) throw new Error('createStore requires the Web origin');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'store' });
  const tokens = createOrderTokens({ keyring });
  const emails = createEmailBox({ keyring });
  const lim = limits || createShareLimits({ limits: STORE_LIMITS, now: () => new Date(now()).getTime() });
  const take = (name, key, n = 1) => { const ms = lim.take(name, key, n); if (ms) throw rateLimited(ms); };

  const sellers = createSellers({ pool, providers, now });
  const offers = createOffers({ pool, libraryTx, sellers, tax, take, now });
  const { sellerStatus, startOnboarding, finishPaypal, refreshSeller } = sellers;
  const { getListing, putListing, myListings, prices, offer, termsPreview } = offers;
  return Object.freeze({
    sellerStatus, startOnboarding, finishPaypal, refreshSeller,
    getListing, putListing, myListings, prices, offer, termsPreview,
    ...createCheckout({ pool, tokens, emails, offers, providers, tax, take, webOrigin, now, randomUUID }),
    ...createOrderLists({ pool, tokens, providers }),
    // Lo que comparten delivery.js, payments.js y los avisos de cada proveedor.
    parts: Object.freeze({ pool, libraryTx, tokens, emails, lim, take, providers, webOrigin, tax, now, randomUUID, log }),
  });
}

module.exports = { createStore };
