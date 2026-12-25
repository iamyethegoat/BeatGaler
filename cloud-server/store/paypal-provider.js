'use strict';
// PayPal como proveedor de la tienda (forma: providers.js): para los productores de los países a los que Stripe no llega.
// Entorno: BEATGALER_STORE_PAYPAL_COUNTRIES (vacía → apagado: ni se mira nada ni existe su ruta de avisos), PAYPAL_CLIENT_ID,
// PAYPAL_CLIENT_SECRET y PAYPAL_WEBHOOK_ID. En producción se llama siempre a PayPal real; fuera de ella, siempre a su entorno de pruebas:
// unas claves del otro lado no valen.
// Conectarse: el productor aprueba en PayPal una orden de 1 USD que nunca se cobra; la cuenta que la aprobó es la que cobrará sus ventas.

const { isProduction } = require('../state-dir');
const { conflict } = require('./inputs');
const { countrySet } = require('./country-lists');
const { createPaypalClient } = require('./paypal');
const { createPaypalOrders } = require('./paypal-orders');
const { insertSeller, signSeller } = require('./seller-rows');

const CONNECT_TTL_MS = 30 * 60_000; // ir a PayPal, aprobar y volver
const TAX_TTL_MS = 3 * 3_600_000; // lo que PayPal guarda una aprobación

// client: un doble (pruebas) o nada → el real, con las claves del entorno.
function createPaypalProvider({ env = {}, client: given = null, pool, webOrigin, log = () => {}, now = () => new Date() }) {
  let countries = countrySet(env.BEATGALER_STORE_PAYPAL_COUNTRIES);
  let client = null;
  if (countries.size) {
    try {
      client = given || createPaypalClient({
        clientId: env.PAYPAL_CLIENT_ID, clientSecret: env.PAYPAL_CLIENT_SECRET, webhookId: env.PAYPAL_WEBHOOK_ID, live: isProduction(env),
      });
    } catch {
      log('[store] PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET or PAYPAL_WEBHOOK_ID is missing or not valid: PayPal stays off');
      countries = new Set();
    }
  }

  async function connect({ userId, country, name, signature }) {
    const order = await client.createConnectOrder({ returnUrl: `${webOrigin}/?store=paypal-return`, cancelUrl: `${webOrigin}/?store=paypal-canceled` });
    await pool.query(`INSERT INTO store_paypal_connects(user_id, paypal_order_id, country, legal_name,
        terms_version, terms_sha256, signed_at, signed_ip, signed_ua, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10::timestamptz)
      ON CONFLICT (user_id) DO UPDATE SET (paypal_order_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua, expires_at)
        = (EXCLUDED.paypal_order_id, EXCLUDED.country, EXCLUDED.legal_name, EXCLUDED.terms_version, EXCLUDED.terms_sha256,
           EXCLUDED.signed_at, EXCLUDED.signed_ip, EXCLUDED.signed_ua, EXCLUDED.expires_at)`,
    [userId, order.id, country, name, signature.version, signature.sha256, signature.at, signature.ip, signature.ua,
      new Date(signature.at.getTime() + CONNECT_TTL_MS)]);
    return { url: order.url };
  }

  // Vuelve de aprobarla. Se lee la orden de ESE usuario, que guardamos nosotros (de la dirección no se cree nada), y vale una vez: se borra
  // después de leerla, para que un corte con PayPal se pueda repetir. La cuenta que cobra es la que la aprobó, si está verificada y es del
  // país que declaró.
  async function finishConnect({ userId }) {
    const again = () => conflict('PAYPAL_CONNECT_EXPIRED', 'connect PayPal again');
    const trip = (await pool.query(
      'SELECT * FROM store_paypal_connects WHERE user_id = $1 AND expires_at > $2::timestamptz',
      [userId, new Date(now())],
    )).rows[0];
    if (!trip) throw again();
    const who = await client.readConnectOrder(trip.paypal_order_id);
    const used = await pool.query('DELETE FROM store_paypal_connects WHERE user_id = $1 AND paypal_order_id = $2 RETURNING 1', [userId, trip.paypal_order_id]);
    if (!used.rowCount) throw again();
    const reason = !who.approved ? 'NOT_APPROVED'
      : !who.account ? 'NO_ACCOUNT'
        : !who.verified ? 'NOT_VERIFIED'
          : who.country !== trip.country || !countries.has(trip.country) ? 'OTHER_COUNTRY' : null;
    if (reason) throw conflict('PAYPAL_NOT_CONNECTED', 'that PayPal account cannot be connected', { reason });
    try {
      await insertSeller(pool, { userId, provider: 'PAYPAL', account: who.account, country: trip.country, name: trip.legal_name, ready: true,
        signature: { version: trip.terms_version, sha256: trip.terms_sha256, at: trip.signed_at, ip: trip.signed_ip, ua: trip.signed_ua } });
    } catch (error) {
      if (error.code === '23505') throw conflict('ACCOUNT_IN_USE', 'that PayPal account already sells on BeatGaler');
      throw error;
    }
  }

  return Object.freeze({
    id: 'PAYPAL', client, taxReady: true,
    opensIn: (country) => countries.has(country),
    countriesFor: () => [...countries],

    connect, finishConnect,
    async renew(_seller, { userId, name, signature }) {
      await signSeller(pool, { userId, name, signature });
      return { url: null };
    },
    refresh: null, // su cuenta no tiene un estado que leer

    feeOf: () => 0, // en PayPal la comisión es solo de socios
    openPayment: ({ account, orderId, amountMinor, currency, productName, tax, returnUrl, cancelUrl }) => client.createOrder({
      account, orderId, amountMinor, currency, productName, tax, returnUrl, cancelUrl }),
    taxOnOrderPage: false, taxTtlMs: TAX_TTL_MS,
    watched: true,
    refund: null, // PayPal no deja devolver un cobro ajeno

    start({ store, delivery }) {
      if (!client) return { orders: null, tasks: [], notices: null };
      const orders = createPaypalOrders({ store, delivery, api: client });
      return { orders, tasks: [['paypal pass', orders.pass]], nudge: orders.nudge, notices: { read: orders.readNotice, effects: orders.effects } };
    },
  });
}

module.exports = { createPaypalProvider };
