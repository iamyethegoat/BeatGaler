'use strict';
// Operador: cierra UN pedido de PayPal que se quedó sin resolver (moderation-cli store-close) y suelta su exclusiva. La tienda no lo
// hace sola: con un cobro pedido y sin respuesta, el dinero puede haber salido. Aquí lo decide una persona, después de leer PayPal otra vez:
// con cualquier señal de un cobro, o sin respuesta de PayPal, se niega. Su impuesto, si lo lleva, lo termina la pasada periódica.

const { CatalogQueryError, notFound } = require('../catalog/cursor');
const { sharedTx } = require('../catalog/library-tx');
const { closeInTx } = require('./delivery');
const { isCharged } = require('./paypal');
const { conflict } = require('./inputs');
const { ORDER_ID_RE } = require('./order-record');

// api: createPaypalClient. dryRun → { plan }; si no → { result }
async function closePaypalOrder({ pool, api, orderId, note, moderator, dryRun = true }) {
  const o = ORDER_ID_RE.test(String(orderId)) && (await pool.query(`SELECT provider, status, beat_name, tier, amount_minor,
      capture_state, provider_session_id, provider_payment_id, created_at
    FROM store_orders WHERE order_id = $1`, [orderId])).rows[0];
  if (!o) throw notFound('order');
  if (o.provider !== 'PAYPAL' || o.status !== 'PENDING') {
    throw conflict('ORDER_NOT_OPEN', 'only a PayPal order still waiting for its payment can be closed', { provider: o.provider, status: o.status });
  }
  let seen = null;
  try { if (o.provider_session_id) seen = await api.retrieveOrder(o.provider_session_id); } catch (error) {
    throw new CatalogQueryError('PAYMENT_PROVIDER_UNAVAILABLE', 502, 'PayPal did not answer; nothing was changed', { reason: error.code });
  }
  const captures = [...(seen?.captures || []), ...(seen?.tax?.captures || [])].map(({ id, status }) => ({ id, status }));
  if (captures.some((c) => isCharged(c) || c.status === 'PENDING')) {
    throw conflict('PAYPAL_SHOWS_A_CHARGE', 'PayPal shows a charge: the producer has to refund it first, and then the order closes by itself', { captures });
  }
  if (!captures.length && (o.provider_payment_id || ['APPROVED', 'COMPLETED'].includes(seen?.status))) {
    throw conflict('PAYPAL_MAY_HAVE_CHARGED', 'this order may be charged: look for its payment in PayPal and try again later',
      { paypal: seen?.status ?? null, payment: o.provider_payment_id });
  }
  if (dryRun) {
    return { plan: {
      orderId, beat: o.beat_name, tier: o.tier, amountMinor: o.amount_minor, createdAt: o.created_at,
      captureState: o.capture_state, paypal: seen?.status ?? 'NOT_FOUND', captures, becomes: 'EXPIRED',
    } };
  }
  const closed = await sharedTx(pool, 'store', (client) => closeInTx(client, orderId, 'EXPIRED', { reason: 'CLOSED_BY_OPERATOR', note, moderator }));
  if (!closed) throw conflict('ORDER_NOT_OPEN', 'the order changed in the meantime; nothing was changed');
  return { result: { orderId, status: 'EXPIRED' } };
}

module.exports = { closePaypalOrder };
