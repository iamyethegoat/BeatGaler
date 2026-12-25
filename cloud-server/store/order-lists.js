'use strict';
// Las compras de una cuenta, las ventas de un productor y el contrato de un pedido.

const { notFound } = require('../catalog/cursor');
const { iso } = require('./inputs');
const { ORDER_ID_RE, orderPath } = require('./order-record');

const LIST_MAX = 200;

function createOrderLists({ pool, tokens, providers }) {
  // GET /store/v1/orders: mis compras (con cuenta), con el enlace de cada pedido.
  async function myOrders({ userId }) {
    const rows = (await pool.query(`SELECT order_id::text AS order_id, status, beat_id, beat_name, tier, amount_minor, currency,
        license_json, created_at, paid_at, delivered_at, copy_beat_id, token_kek_version
      FROM store_orders WHERE buyer_user_id = $1 AND status <> 'EXPIRED' ORDER BY created_at DESC LIMIT ${LIST_MAX}`, [userId])).rows;
    return { orders: rows.map((r) => ({ r, l: JSON.parse(r.license_json) })).map(({ r, l }) => ({
      orderId: r.order_id, status: r.status, beatId: r.beat_id, beatName: r.beat_name,
      bpm: l.beat?.bpm ?? null, key: l.beat?.key ?? null, tier: r.tier, amountMinor: r.amount_minor, currency: r.currency,
      sellerHandle: l.sellerHandle ?? null, createdAt: iso(r.created_at), paidAt: iso(r.paid_at), delivered: r.delivered_at !== null,
      copyBeatId: r.copy_beat_id, orderPath: orderPath(tokens.tokenFor(r.order_id, r.token_kek_version).token),
    })) };
  }
  // GET /store/v1/seller/sales: lo vendido (pagado alguna vez). El dinero de verdad lo ve el productor en su Stripe o su PayPal.
  async function sales({ userId }) {
    const rows = (await pool.query(`SELECT order_id::text AS order_id, status, beat_id, beat_name, tier, amount_minor, fee_minor, currency,
        buyer_legal_name, buyer_user_id, paid_at, closed_at, provider, refund_state
      FROM store_orders WHERE seller_user_id = $1 AND paid_at IS NOT NULL ORDER BY paid_at DESC LIMIT ${LIST_MAX}`, [userId])).rows;
    return { sales: rows.map((r) => ({
      orderId: r.order_id, status: r.status, beatId: r.beat_id, beatName: r.beat_name,
      tier: r.tier, amountMinor: r.amount_minor, feeMinor: r.fee_minor, currency: r.currency,
      buyerName: r.buyer_legal_name, buyerUserId: r.buyer_user_id, paidAt: iso(r.paid_at), closedAt: iso(r.closed_at), 
      // Una venta que no pudo ser y que solo él puede devolver.
      ...(r.refund_state === 'PENDING' && !providers.of(r.provider).refund && { refundDue: true }),
    })) };
  }
  // GET /store/v1/orders/:orderId/license: el contrato congelado, para el comprador con cuenta o el vendedor.
  async function license({ userId, orderId } = {}) {
    if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) throw notFound('order');
    const r = (await pool.query(`SELECT terms_version, terms_sha256, terms_text, status FROM store_orders
      WHERE order_id = $1 AND (buyer_user_id = $2 OR seller_user_id = $2) AND paid_at IS NOT NULL`, [orderId, userId])).rows[0];
    if (!r) throw notFound('order');
    return { orderId, status: r.status, termsVersion: r.terms_version, sha256: r.terms_sha256, text: r.terms_text };
  }

  return Object.freeze({ myOrders, sales, license });
}

module.exports = { createOrderLists };
