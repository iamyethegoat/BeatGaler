'use strict';
// Lo que un pago le hace a un pedido (CONTRATO §6 y §13), igual para Stripe y para PayPal: cobrado, devuelto, disputado, disputa
// cerrada. webhooks.js y paypal-orders.js traducen lo que dice su proveedor a estos hechos:
//   { account, session, payment, amountMinor, currency, billingCountry, billingRegion, cardCountry }
// Lo que dice el proveedor se comprueba contra el pedido: cuenta que cobra, página de pago, importe y moneda. Si no coincide, el pedido no
// se paga ni se entrega. Si quien pagó es de un país con impuesto y declaró otro (vat.js), la venta se anula y se devuelve. Todo es idempotente,
// y un pedido cerrado (REFUNDED, REVOKED, EXPIRED) no se reabre con un «pagado» tardío.

const { sharedTx } = require('../catalog/library-tx');
const { recordEvent } = require('./order-record');
const { DeliveryError } = require('./delivery');

const DELIVERY_ATTEMPTS = 4; // un pago cobrado que no se puede entregar: tras estos intentos se devuelve

// Todavía no se puede aplicar (p. ej. una disputa de un pago que aún no conocemos): se reintenta más tarde.
class NotReady extends Error {
  constructor(code) { super(`store event is not ready (${code})`); this.name = 'NotReady'; this.code = code; }
}
const iso2 = (v) => (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null);

// Qué no coincide entre el pedido y lo cobrado (o por cobrar), o null.
function mismatchOf(o, facts) {
  if (facts.account !== o.seller_account_id) return 'ACCOUNT';
  if (o.provider_session_id && facts.session !== o.provider_session_id) return 'SESSION';
  if (facts.amountMinor !== o.amount_minor) return 'AMOUNT';
  return String(facts.currency).toLowerCase() !== o.currency ? 'CURRENCY' : null;
}

function createPayments({ store, delivery }) {
  const { pool, providers, tax } = store.parts;

  // Un pedido cuyo impuesto se paga en su propia página (taxOnOrderPage) solo se paga por sus dos cobros (tax-payment.js): ninguna página de
  // pago hecha en la cuenta del productor vale.
  const paidWithoutTax = async (client, o, facts) => providers.of(o.provider).taxOnOrderPage
    && (await client.query(
      "SELECT 1 FROM store_order_taxes WHERE order_id = $1 AND (state <> 'COLLECTED' OR license_payment_id IS DISTINCT FROM $2)",
      [o.order_id, facts.payment],
    )).rowCount > 0;

  // Pago confirmado. → 'PROCESSED' | 'IGNORED' | 'MISMATCH'
  async function paid(orderId, facts) {
    const outcome = await sharedTx(pool, 'store', async (client) => {
      const o = await delivery.orderById(client, orderId, 'FOR UPDATE');
      if (!o) return 'UNKNOWN';
      const mismatch = mismatchOf(o, facts) || (await paidWithoutTax(client, o, facts) ? 'TAX' : null);
      if (mismatch) {
        await recordEvent(client, orderId, 'PAYMENT_MISMATCH', { detail: { field: mismatch } });
        return 'MISMATCH';
      }
      if (o.refund_state === 'PENDING') return 'REFUND'; // la devolución quedó a medias: settle la repite
      if (o.status === 'PAID' || o.status === 'DISPUTED') return 'ALREADY';
      if (o.status === 'REFUNDED' || o.status === 'REVOKED') return 'CLOSED'; // ya devuelto: no se entrega
      if (o.status === 'EXPIRED') {
        // Pagó un pedido que ya habíamos cerrado: no hay licencia que dar, se devuelve el dinero.
        const noted = await client.query(`UPDATE store_orders
          SET refund_state = 'PENDING', provider_payment_id = $2, paid_at = coalesce(paid_at, now())
          WHERE order_id = $1 AND refund_state IS NULL`, [orderId, facts.payment]);
        if (noted.rowCount) { await recordEvent(client, orderId, 'PAID_AFTER_CLOSE', {}); await delivery.askRefund(client, o); }
        return 'REFUND';
      }
      const [card, billing] = [iso2(facts.cardCountry), iso2(facts.billingCountry)];
      const region = typeof facts.billingRegion === 'string' && facts.billingRegion ? facts.billingRegion.slice(0, 64) : null;
      await client.query(`UPDATE store_orders SET status = 'PAID', paid_at = now(),
          provider_payment_id = $2, provider_session_id = coalesce(provider_session_id, $3),
          billing_country = coalesce($4, billing_country), card_country = coalesce(card_country, $6), billing_region = $5 WHERE order_id = $1`,
      [orderId, facts.payment, facts.session, billing, region, card]);
      await recordEvent(client, orderId, 'PAID', { detail: { amountMinor: o.amount_minor } });
      // Cobrada y no puede ser: se anula, suelta su reserva y se devuelve.
      const annul = async (kind, detail) => {
        await client.query("UPDATE store_orders SET status = 'REVOKED', closed_at = now(), refund_state = 'PENDING' WHERE order_id = $1", [orderId]);
        await client.query('DELETE FROM store_exclusive_holds WHERE order_id = $1', [orderId]);
        await recordEvent(client, orderId, kind, { detail });
        await delivery.askRefund(client, o);
        return 'REFUND';
      };
      if ([card, billing].some((c) => c && !tax.countryAllowed(c, o.buyer_country))) {
        return annul('COUNTRY_MISMATCH', { declared: o.buyer_country, card, billing });
      }
      if (o.tier !== 'EXCLUSIVE') {
        // Una licencia normal que se paga cuando la exclusiva ya es de otro no se entrega: se devuelve, como la segunda exclusiva. Con sus
        // archivos ya reservados (PayPal, antes de cobrar) se vendió antes que la exclusiva: se entrega.
        if (o.source_version !== null || !(await client.query(
          'SELECT 1 FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = $2 AND expires_at IS NULL',
          [o.seller_user_id, o.beat_id],
        )).rowCount) return 'DELIVER';
      } else {
        // La exclusiva es de quien paga primero: su reserva pasa a vendida. Si la reserva caducó, la toma salvo que otro ya la tenga pagada.
        const mine = await client.query('UPDATE store_exclusive_holds SET expires_at = NULL WHERE order_id = $1', [orderId]);
        if (mine.rowCount) return 'DELIVER';
        const taken = await client.query(`INSERT INTO store_exclusive_holds(seller_user_id, beat_id, order_id, expires_at) VALUES ($1, $2, $3, NULL)
          ON CONFLICT (seller_user_id, beat_id) DO UPDATE SET order_id = EXCLUDED.order_id, expires_at = NULL WHERE store_exclusive_holds.expires_at IS NOT NULL
          RETURNING order_id`, [o.seller_user_id, o.beat_id, orderId]);
        if (taken.rowCount) return 'DELIVER';
      }
      return annul('EXCLUSIVE_ALREADY_SOLD', {});
    });
    if (outcome === 'MISMATCH') return 'MISMATCH';
    if (outcome === 'UNKNOWN' || outcome === 'CLOSED') return 'IGNORED';
    await settle(orderId);
    return 'PROCESSED';
  }
  // Lo que queda por hacer con un pedido tras su pago: devolver el dinero de la venta que no pudo ser, o entregar. Repetible.
  async function settle(orderId) {
    const o = await delivery.orderById(pool, orderId);
    if (!o) return;
    if (o.refund_state === 'PENDING') {
      if (!providers.of(o.provider).refund) return; // lo devuelve el productor (askRefund) y queda en store-issues
      await providers.need(o.provider).refund(o);
      await sharedTx(pool, 'store', async (client) => {
        await client.query("UPDATE store_orders SET refund_state = 'DONE' WHERE order_id = $1", [orderId]);
        await recordEvent(client, orderId, 'AUTO_REFUNDED', {});
      });
      return;
    }
    if (o.status === 'PAID' && !o.delivered_at) {
      try { await delivery.deliver(orderId); } catch (error) { if (error instanceof DeliveryError) error.orderId = orderId; throw error; }
    }
  }
  // Cobrado y sin poder entregar (el vendedor borró el beat o un archivo de la licencia mientras se pagaba): la venta se anula y el dinero
  // vuelve. Queda en el historial del pedido y en el registro.
  async function undeliverable(orderId, code) {
    await sharedTx(pool, 'store', async (client) => {
      const closed = await client.query(`UPDATE store_orders SET status = 'REVOKED', closed_at = now(), refund_state = 'PENDING'
        WHERE order_id = $1 AND status = 'PAID' AND delivered_at IS NULL AND refund_state IS NULL`, [orderId]);
      if (!closed.rowCount) return;
      await client.query('DELETE FROM store_exclusive_holds WHERE order_id = $1', [orderId]);
      await recordEvent(client, orderId, 'DELIVERY_FAILED', { detail: { code } });
      await delivery.askRefund(client, await delivery.orderById(client, orderId));
    });
    await settle(orderId);
  }

  // Con Stripe y con impuesto: cómo acabaron los dos cobros (tax-payment.js, onFinal). Repetible.
  async function taxFinal({ orderId, state, licensePaymentId, tries }) {
    if (state === 'CLOSED') return void await store.expireOrder(orderId, 'NOT_PAID');
    const o = await delivery.orderById(pool, orderId);
    const facts = {
      account: o.seller_account_id, session: null, payment: licensePaymentId, amountMinor: o.amount_minor, currency: o.currency,
    };
    try { await paid(orderId, facts); } catch (error) {
      if (!(error instanceof DeliveryError) || tries + 1 < DELIVERY_ATTEMPTS) throw error;
      await undeliverable(orderId, error.code);
    }
  }

  // at: cuándo lo dijo el proveedor. Una disputa vieja que llega tarde no pisa una más nueva (dispute_seen_at).
  async function disputeOpened(orderId, { at, reason }) {
    const changed = await sharedTx(pool, 'store', async (client) => {
      const r = await client.query(`UPDATE store_orders SET status = 'DISPUTED', dispute_seen_at = $2::timestamptz
        WHERE order_id = $1 AND status = 'PAID' AND (dispute_seen_at IS NULL OR dispute_seen_at < $2::timestamptz)`, [orderId, at]);
      if (r.rowCount) await recordEvent(client, orderId, 'DISPUTED', { detail: { reason: String(reason || '').slice(0, 64) } });
      return r.rowCount > 0;
    });
    return changed ? 'PROCESSED' : 'IGNORED';
  }
  async function disputeClosed(orderId, { at, lost, status }) {
    if (lost) {
      await pool.query('UPDATE store_orders SET dispute_seen_at = greatest(dispute_seen_at, $2::timestamptz) WHERE order_id = $1', [orderId, at]);
      await delivery.revoke(orderId, 'REVOKED', 'DISPUTE_LOST');
      return 'PROCESSED';
    }
    // Ganada o retirada: el pedido vuelve a estar pagado.
    await sharedTx(pool, 'store', async (client) => {
      const r = await client.query(`UPDATE store_orders SET status = CASE WHEN status = 'DISPUTED' THEN 'PAID' ELSE status END,
          dispute_seen_at = greatest(dispute_seen_at, $2::timestamptz)
        WHERE order_id = $1 AND status IN ('PAID', 'DISPUTED') RETURNING status`, [orderId, at]);
      if (r.rowCount) await recordEvent(client, orderId, 'DISPUTE_CLOSED', { detail: { status: String(status || '').slice(0, 32) } });
    });
    return 'PROCESSED';
  }

  return Object.freeze({ paid, settle, undeliverable, taxFinal, disputeOpened, disputeClosed });
}

module.exports = { DELIVERY_ATTEMPTS, NotReady, mismatchOf, iso2, createPayments };
