'use strict';
// Ola 7 · webhooks de Stripe Connect (CONTRATO §6): recibir primero, procesar después.
//  - receive: comprueba la firma del cuerpo tal como llegó y guarda el evento una vez (su id es la clave). Sin firma válida no se guarda nada.
//  - processOnce: toma el evento pendiente más antiguo, aplica su efecto y lo cierra. Un fallo lo deja para más tarde (espera creciente);
//    tras MAX_ATTEMPTS queda FAILED para el operador. Cada efecto es idempotente: repetir un evento no cambia nada.
//  - El orden de llegada no importa: lo que decide es el estado del pedido. Un pedido cerrado (REFUNDED, REVOKED, EXPIRED) no se reabre
//    con un «pagado» tardío; una disputa vieja no pisa una más nueva (dispute_seen_at).
//  - Lo que dice el evento se comprueba contra el pedido: la cuenta conectada, la sesión de pago, el importe y la moneda. Si no coincide,
//    el pedido no se paga ni se entrega.
// Un solo proceso Cloud (ADR-0004): la pasada periódica y el empujón tras recibir nunca corren dos a la vez (cola en memoria).

const { sharedTx } = require('../catalog/library-tx');
const { StripeError, verifyWebhook, ACCOUNT_RE } = require('./stripe');
const { ORDER_ID_RE, recordEvent } = require('./store');
const { DeliveryError } = require('./delivery');

const MAX_ATTEMPTS = 12;
const MAX_BODY_BYTES = 256 * 1024;
const retryDelayMs = (attempts) => Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
const HANDLED = new Set(['charge.succeeded', 'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired', 'charge.refunded',
  'charge.dispute.created', 'charge.dispute.closed', 'account.updated', 'account.application.deauthorized']);

// Todavía no se puede aplicar (p. ej. una disputa de un pago que aún no conocemos): se reintenta más tarde.
class NotReady extends Error {
  constructor(code) { super(`store event is not ready (${code})`); this.name = 'NotReady'; this.code = code; }
}
const codeOf = (error) => String(error instanceof StripeError ? `STRIPE_${error.code}` : (error && error.code) || 'UNEXPECTED').toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 128);

// secret: el secreto del endpoint de webhooks de Connect (STRIPE_CONNECT_WEBHOOK_SECRET); null → receive responde 503.
function createStoreWebhooks({ store, delivery, secret = null } = {}) {
  if (!store || !store.parts || !delivery) throw new Error('createStoreWebhooks requires the store and its delivery');
  const { pool, payments, buyerCountries, now, log } = store.parts;
  const iso2 = (v) => (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null);

  // ---------- recibir ----------
  async function receive({ rawBody, signatureHeader } = {}) {
    if (!secret) throw Object.assign(new Error('store webhooks are not configured'), { code: 'WEBHOOK_UNAVAILABLE' });
    if (Buffer.isBuffer(rawBody) && rawBody.length > MAX_BODY_BYTES) throw new StripeError('BODY_TOO_LARGE', { status: 413 });
    const event = verifyWebhook({ rawBody, signatureHeader, secret, now: () => new Date(now()).getTime() });
    if (!/^[A-Za-z0-9_]{1,255}$/.test(event.id) || event.type.length > 160) throw new StripeError('SIGNATURE_INVALID', { status: 400 });
    const handled = HANDLED.has(event.type);
    const inserted = await pool.query(`INSERT INTO store_webhook_events(event_id, event_type, account_id, payload, state, processed_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, CASE WHEN $5 = 'IGNORED' THEN now() END) ON CONFLICT (event_id) DO NOTHING`,
    [event.id, event.type, typeof event.account === 'string' ? event.account.slice(0, 80) : null,
      JSON.stringify(handled ? { created: event.created, account: event.account ?? null, object: event.data.object } : {}), handled ? 'RECEIVED' : 'IGNORED']);
    return { eventId: event.id, duplicate: inserted.rowCount === 0, handled };
  }

  // ---------- efectos ----------
  const orderIdOf = (object) => {
    const id = object?.metadata?.beatgaler_order_id ?? object?.client_reference_id;
    return typeof id === 'string' && ORDER_ID_RE.test(id) ? id : null;
  };
  const eventAt = (payload) => new Date((Number(payload.created) || 0) * 1000);

  // Pago confirmado. → 'PROCESSED' | 'IGNORED'
  async function paid(payload) {
    const s = payload.object;
    const orderId = orderIdOf(s);
    if (!orderId || s.payment_status !== 'paid') return 'IGNORED'; // un pago asíncrono aún pendiente llega después como async_payment_succeeded
    const outcome = await sharedTx(pool, 'store', async (client) => {
      const o = await delivery.orderById(client, orderId, 'FOR UPDATE');
      if (!o) return 'UNKNOWN';
      const mismatch = payload.account !== o.seller_account_id ? 'ACCOUNT' : (o.provider_session_id && s.id !== o.provider_session_id) ? 'SESSION' : s.amount_total !== o.amount_minor ? 'AMOUNT' : String(s.currency).toLowerCase() !== o.currency ? 'CURRENCY' : null;
      if (mismatch) {
        await recordEvent(client, orderId, 'PAYMENT_MISMATCH', { detail: { field: mismatch } });
        return 'MISMATCH';
      }
      if (o.refund_state === 'PENDING') return 'REFUND'; // la devolución quedó a medias: settle la repite
      if (o.status === 'PAID' || o.status === 'DISPUTED') return 'ALREADY';
      const payment = typeof s.payment_intent === 'string' ? s.payment_intent.slice(0, 128) : null;
      if (o.status === 'REFUNDED' || o.status === 'REVOKED') return 'CLOSED'; // ya devuelto: no se entrega
      if (o.status === 'EXPIRED') {
        // Pagó un pedido que ya habíamos cerrado: no hay licencia que dar, se devuelve el dinero.
        await client.query("UPDATE store_orders SET refund_state = 'PENDING', provider_payment_id = $2, paid_at = coalesce(paid_at, now()) WHERE order_id = $1 AND refund_state IS NULL", [orderId, payment]);
        await recordEvent(client, orderId, 'PAID_AFTER_CLOSE', {});
        return 'REFUND';
      }
      const address = s.customer_details?.address || {};
      await client.query(`UPDATE store_orders SET status = 'PAID', paid_at = now(), provider_payment_id = $2, provider_session_id = coalesce(provider_session_id, $3),
          billing_country = $4, billing_region = $5 WHERE order_id = $1`,
      [orderId, payment, typeof s.id === 'string' ? s.id.slice(0, 128) : null, iso2(address.country), typeof address.state === 'string' && address.state ? address.state.slice(0, 64) : null]);
      await recordEvent(client, orderId, 'PAID', { detail: { amountMinor: o.amount_minor } });
      if (o.tier !== 'EXCLUSIVE') return 'DELIVER';
      // La exclusiva es de quien paga primero: su reserva pasa a vendida. Si la reserva caducó, la toma salvo que otro ya la tenga pagada.
      const mine = await client.query('UPDATE store_exclusive_holds SET expires_at = NULL WHERE order_id = $1', [orderId]);
      if (mine.rowCount) return 'DELIVER';
      const taken = await client.query(`INSERT INTO store_exclusive_holds(seller_user_id, beat_id, order_id, expires_at) VALUES ($1, $2, $3, NULL)
        ON CONFLICT (seller_user_id, beat_id) DO UPDATE SET order_id = EXCLUDED.order_id, expires_at = NULL WHERE store_exclusive_holds.expires_at IS NOT NULL
        RETURNING order_id`, [o.seller_user_id, o.beat_id, orderId]);
      if (taken.rowCount) return 'DELIVER';
      await client.query("UPDATE store_orders SET status = 'REVOKED', closed_at = now(), refund_state = 'PENDING' WHERE order_id = $1", [orderId]);
      await recordEvent(client, orderId, 'EXCLUSIVE_ALREADY_SOLD', {});
      return 'REFUND';
    });
    if (outcome === 'UNKNOWN' || outcome === 'MISMATCH' || outcome === 'CLOSED') return 'IGNORED';
    await settle(orderId);
    return 'PROCESSED';
  }
  // Lo que queda por hacer con un pedido tras su pago: devolver el dinero de la venta que no pudo ser, o entregar. Repetible.
  async function settle(orderId) {
    const o = await delivery.orderById(pool, orderId);
    if (!o) return;
    if (o.refund_state === 'PENDING') {
      await payments().refundPayment({ account: o.seller_account_id, paymentIntent: o.provider_payment_id, orderId });
      await sharedTx(pool, 'store', async (client) => {
        await client.query("UPDATE store_orders SET refund_state = 'DONE' WHERE order_id = $1", [orderId]);
        await recordEvent(client, orderId, 'AUTO_REFUNDED', {});
      });
      return;
    }
    if (o.status === 'PAID' && !o.delivered_at) await delivery.deliver(orderId);
  }

  // El país que emitió la tarjeta (llega con el cargo, antes o después del «pagado»). Si no es el declarado y está cerrado a compradores,
  // se anota (COUNTRY_MISMATCH) para el operador; la venta no se toca (CONTRATO §3).
  async function charged(payload) {
    const card = iso2(payload.object.payment_method_details?.card?.country);
    const orderId = card && await orderOfPayment(payload);
    if (!orderId) return 'IGNORED';
    await sharedTx(pool, 'store', async (client) => {
      const o = (await client.query('UPDATE store_orders SET card_country = $2 WHERE order_id = $1 AND card_country IS NULL RETURNING buyer_country', [orderId, card])).rows[0];
      if (o && card !== o.buyer_country && !buyerCountries.has(card)) await recordEvent(client, orderId, 'COUNTRY_MISMATCH', { detail: { declared: o.buyer_country, card } });
    });
    return 'PROCESSED';
  }

  async function expired(payload) {
    const orderId = orderIdOf(payload.object);
    if (!orderId) return 'IGNORED';
    return (await store.expireOrder(orderId, 'SESSION_EXPIRED')) ? 'PROCESSED' : 'IGNORED';
  }

  // El pedido de un cargo o de una disputa: por el id que viaja en los metadatos del pago o por el pago mismo; siempre de esa cuenta conectada.
  async function orderOfPayment(payload) {
    const object = payload.object;
    const byId = orderIdOf(object);
    const payment = typeof object.payment_intent === 'string' ? object.payment_intent : null;
    const row = (await pool.query(`SELECT order_id::text AS order_id FROM store_orders WHERE seller_account_id = $1 AND (order_id = $2 OR ($3::text IS NOT NULL AND provider_payment_id = $3))
      ORDER BY (order_id = $2) DESC NULLS LAST LIMIT 1`, [payload.account, byId, payment])).rows[0];
    return row ? row.order_id : null;
  }
  async function refunded(payload) {
    if (payload.object.refunded !== true) return 'IGNORED'; // devolución parcial: la licencia sigue
    const orderId = await orderOfPayment(payload);
    if (!orderId) return 'IGNORED';
    await delivery.revoke(orderId, 'REFUNDED', 'CHARGE_REFUNDED');
    return 'PROCESSED';
  }
  async function disputeCreated(payload) {
    const orderId = await orderOfPayment(payload);
    if (!orderId) throw new NotReady('PAYMENT_UNKNOWN'); // el «pagado» de ese cargo puede venir detrás
    const at = eventAt(payload);
    const changed = await sharedTx(pool, 'store', async (client) => {
      const r = await client.query(`UPDATE store_orders SET status = 'DISPUTED', dispute_seen_at = $2::timestamptz
        WHERE order_id = $1 AND status = 'PAID' AND (dispute_seen_at IS NULL OR dispute_seen_at < $2::timestamptz)`, [orderId, at]);
      if (r.rowCount) await recordEvent(client, orderId, 'DISPUTED', { detail: { reason: String(payload.object.reason || '').slice(0, 64) } });
      return r.rowCount > 0;
    });
    return changed ? 'PROCESSED' : 'IGNORED';
  }
  async function disputeClosed(payload) {
    const orderId = await orderOfPayment(payload);
    if (!orderId) throw new NotReady('PAYMENT_UNKNOWN');
    const at = eventAt(payload);
    if (payload.object.status === 'lost') {
      await pool.query('UPDATE store_orders SET dispute_seen_at = greatest(dispute_seen_at, $2::timestamptz) WHERE order_id = $1', [orderId, at]);
      await delivery.revoke(orderId, 'REVOKED', 'DISPUTE_LOST');
      return 'PROCESSED';
    }
    // Ganada o retirada: el pedido vuelve a estar pagado.
    await sharedTx(pool, 'store', async (client) => {
      const r = await client.query(`UPDATE store_orders SET status = CASE WHEN status = 'DISPUTED' THEN 'PAID' ELSE status END, dispute_seen_at = greatest(dispute_seen_at, $2::timestamptz)
        WHERE order_id = $1 AND status IN ('PAID', 'DISPUTED') RETURNING status`, [orderId, at]);
      if (r.rowCount) await recordEvent(client, orderId, 'DISPUTE_CLOSED', { detail: { status: String(payload.object.status || '').slice(0, 32) } });
    });
    return 'PROCESSED';
  }
  // Algo cambió en la cuenta de un productor. El aviso llega en el formato antiguo (v1) también para cuentas v2: solo dice cuál; el
  // estado se lee de Stripe, con la misma lectura que «refresh».
  async function accountUpdated(payload) {
    if (payload.object.id !== payload.account || !ACCOUNT_RE.test(String(payload.account))) return 'IGNORED';
    if (!(await pool.query('SELECT 1 FROM store_sellers WHERE provider_account_id = $1', [payload.account])).rowCount) return 'IGNORED';
    await store.applyAccountFacts(pool, await payments().retrieveAccount(payload.account));
    return 'PROCESSED';
  }
  // El productor desconectó BeatGaler de su Stripe: deja de vender (sus precios se conservan).
  async function deauthorized(payload) {
    const r = await pool.query('UPDATE store_sellers SET disconnected_at = now(), charges_enabled = false, payouts_enabled = false, updated_at = now() WHERE provider_account_id = $1', [payload.account]);
    return r.rowCount ? 'PROCESSED' : 'IGNORED';
  }
  const EFFECTS = Object.freeze({
    'charge.succeeded': charged, 'checkout.session.completed': paid, 'checkout.session.async_payment_succeeded': paid, 'checkout.session.expired': expired, 'charge.refunded': refunded,
    'charge.dispute.created': disputeCreated, 'charge.dispute.closed': disputeClosed, 'account.updated': accountUpdated, 'account.application.deauthorized': deauthorized,
  });

  // ---------- procesar ----------
  // Un evento pendiente. Al tomarlo se aparta su siguiente intento (hace de arriendo). → { eventId, type, outcome } | null si no hay
  async function processOnce() {
    const ev = (await pool.query(`UPDATE store_webhook_events SET attempts = attempts + 1, next_attempt_at = now() + ($1::bigint * interval '1 millisecond')
      WHERE event_id = (SELECT event_id FROM store_webhook_events WHERE state = 'RECEIVED' AND next_attempt_at <= now() ORDER BY received_at, event_id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING event_id, event_type, payload, attempts`, [60_000])).rows[0];
    if (!ev) return null;
    const close = (state, code = null) => pool.query(`UPDATE store_webhook_events SET state = $2, last_error_code = $3, processed_at = CASE WHEN $2 IN ('PROCESSED', 'IGNORED') THEN now() END
      WHERE event_id = $1`, [ev.event_id, state, code]);
    try {
      const outcome = await EFFECTS[ev.event_type](ev.payload);
      await close(outcome);
      return { eventId: ev.event_id, type: ev.event_type, outcome };
    } catch (error) {
      const code = codeOf(error);
      if (!(error instanceof NotReady) && !(error instanceof DeliveryError)) log(`[store] webhook ${ev.event_type} failed code=${code}`);
      if (ev.attempts >= MAX_ATTEMPTS) { await close('FAILED', code); return { eventId: ev.event_id, type: ev.event_type, outcome: 'FAILED', code }; }
      await pool.query(`UPDATE store_webhook_events SET last_error_code = $2, next_attempt_at = now() + ($3::bigint * interval '1 millisecond') WHERE event_id = $1`,
        [ev.event_id, code, retryDelayMs(ev.attempts)]);
      return { eventId: ev.event_id, type: ev.event_type, outcome: 'RETRY', code };
    }
  }
  // Vacía la bandeja (nunca dos pasadas a la vez) y cierra los pedidos sin pagar. → eventos tratados
  let draining = null;
  function drain() {
    if (!draining) {
      draining = (async () => {
        let n = 0;
        while (await processOnce()) n++;
        return n;
      })().finally(() => { draining = null; });
    }
    return draining;
  }

  return Object.freeze({ receive, processOnce, drain, settle, configured: Boolean(secret) });
}

module.exports = { MAX_ATTEMPTS, MAX_BODY_BYTES, HANDLED, NotReady, retryDelayMs, createStoreWebhooks };
