'use strict';
// Ola 7 · los pedidos que se pagan con PayPal (CONTRATO §13). El comprador aprueba en PayPal y cobra este servidor. Todo pasa por `look`:
// lee la orden en PayPal, que es la verdad, y hace el siguiente paso. La llaman la página del pedido al volver, los avisos de PayPal y la
// pasada de cada minuto (por si cerró la pestaña); da igual cuál llegue primero o cuántas veces.
//  - Solo se cobra lo que se puede entregar. Antes de cobrar, con el pedido bloqueado: sigue vivo, la exclusiva es suya y sus archivos
//    quedan congelados (delivery.freeze). Si no, el pedido se cierra y nadie paga. Por eso aquí no hay devoluciones automáticas.
//  - Nunca se cobra a ciegas: tras cada intento, con respuesta o sin ella, se vuelve a leer la orden. Repetir usa la misma clave.
//  - Solo se entrega una captura COMPLETED con la cuenta, el importe y la moneda del pedido. PENDING (PayPal la revisa) espera.
//  - Ninguna llamada a PayPal dentro de una transacción.

const { sharedTx } = require('../catalog/library-tx');
const { PaymentError } = require('./payment-error');
const { NotReady, mismatchOf, createPayments } = require('./payments');
const { recordEvent } = require('./store');
const { DeliveryError } = require('./delivery');
const { minorOf } = require('./paypal');

const APPROVE_MS = 3 * 3_600_000; // sin aprobar en este tiempo, el pedido se cierra (PayPal tampoco guarda la aprobación más)
const PASS_BATCH = 25;
// Un cobro que PayPal rechazó sin que esté en marcha ni hecho: no se va a cobrar.
const IN_PROGRESS = new Set(['ORDER_ALREADY_CAPTURED', 'ORDER_COMPLETION_IN_PROGRESS', 'PREVIOUS_REQUEST_IN_PROGRESS']);
const rejected = (error) => error instanceof PaymentError && [400, 403, 422].includes(error.status) && !IN_PROGRESS.has(error.code);
const CHARGED = new Set(['COMPLETED', 'PARTIALLY_REFUNDED']);
const LOST = new Set(['RESOLVED_BUYER_FAVOUR', 'ACCEPTED']);

// Cuándo se vuelve a mirar un pedido: cada vez menos, según su edad. Uno pagado se mira por si su devolución no llegara como aviso.
const NEXT_CHECK_SQL = `CASE WHEN status = 'PENDING' THEN now() + greatest(interval '1 minute', least(interval '1 day', (now() - created_at) / 4))
  WHEN status IN ('PAID', 'DISPUTED') AND created_at > now() - interval '180 days' THEN now() + greatest(interval '1 day', least(interval '30 days', (now() - created_at) / 4)) END`;

function createPaypalOrders({ store, delivery, api }) {
  const { pool, lim, take, now, log } = store.parts;
  const pay = createPayments({ store, delivery });
  const close = (orderId, reason) => delivery.revoke(orderId, 'EXPIRED', reason);

  // Reserva la venta justo antes de cobrar: congela los archivos y se queda la exclusiva. → true si se puede cobrar; false si se cerró
  async function reserve(o) {
    if (o.capture_state) return true;
    let source;
    try {
      if (await delivery.paused(o)) throw new DeliveryError('SOURCE_UNAVAILABLE'); // retirado por derechos: no se cobra lo que no se va a servir
      source = await delivery.readSource(o);
    } catch (error) {
      if (!(error instanceof DeliveryError)) throw error;
      await close(o.order_id, error.code);
      return false;
    }
    const mine = await sharedTx(pool, 'store', async (client) => {
      const cur = await delivery.orderById(client, o.order_id, 'FOR UPDATE');
      if (cur.status !== 'PENDING') return true; // cerrado mientras tanto: look lo vuelve a leer
      // La exclusiva es suya si nadie más la tiene vendida o reservada. «infinity»: reservada hasta que el cobro termine, pero no vendida.
      const free = o.tier === 'EXCLUSIVE'
        ? await client.query(`INSERT INTO store_exclusive_holds AS h (seller_user_id, beat_id, order_id, expires_at) VALUES ($1, $2, $3, 'infinity')
            ON CONFLICT (seller_user_id, beat_id) DO UPDATE SET order_id = EXCLUDED.order_id, expires_at = EXCLUDED.expires_at
            WHERE h.order_id = EXCLUDED.order_id OR h.expires_at <= $4::timestamptz RETURNING 1`, [o.seller_user_id, o.beat_id, o.order_id, new Date(now())])
        : await client.query('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = $2 AND expires_at IS NULL)', [o.seller_user_id, o.beat_id]);
      if (!free.rowCount) return false;
      await delivery.freeze(client, cur, source);
      await client.query("UPDATE store_orders SET capture_state = 'CAPTURING' WHERE order_id = $1", [o.order_id]);
      return true;
    });
    if (!mine) await close(o.order_id, 'EXCLUSIVE_ALREADY_SOLD');
    return mine;
  }

  // Cobra y vuelve a leer la orden: lo que cuenta es lo que PayPal tiene, no lo que contestó. → orderFacts
  async function capture(o) {
    let failed = null;
    try { await api.captureOrder({ id: o.provider_session_id, orderId: o.order_id }); } catch (error) { failed = error; }
    const order = await api.retrieveOrder(o.provider_session_id);
    if (order && order.captures.length) return order;
    if (failed && !rejected(failed)) throw failed; // no se sabe: se vuelve a leer antes de intentarlo otra vez
    if (!failed) throw new NotReady('CAPTURE_NOT_VISIBLE');
    log(`[store] paypal did not charge order ${o.order_id} code=${failed.code}`);
    await close(o.order_id, failed.code);
    return null;
  }

  // Lo que dice la captura → el pedido. → el estado de la captura
  async function apply(o, order) {
    // Una captura rechazada puede ir seguida de otra buena. Dos cobros buenos no deberían existir: se entrega uno y el otro queda anotado.
    const good = order.captures.filter((c) => CHARGED.has(c.status));
    const c = good.find((x) => x.id === o.provider_payment_id) || good[0] || order.captures.find((x) => x.status === 'PENDING') || order.captures.at(-1);
    const facts = { account: order.account, session: order.id, payment: c.id, amountMinor: c.amountMinor, currency: c.currency, billingCountry: order.billingCountry };
    if (CHARGED.has(c.status)) {
      if (o.capture_state === 'MISMATCH' && o.status === 'PENDING') return c.status; // ya anotado: espera al operador
      const outcome = await pay.paid(o.order_id, facts);
      if (outcome === 'MISMATCH') {
        await pool.query("UPDATE store_orders SET capture_state = 'MISMATCH', provider_payment_id = $2 WHERE order_id = $1 AND status = 'PENDING'", [o.order_id, c.id]);
        log(`[store] order ${o.order_id}: paypal charged something else; nothing was delivered`);
      }
      if (good.length > 1 && !(await pool.query("SELECT 1 FROM store_order_events WHERE order_id = $1 AND kind = 'DUPLICATE_PAYMENT'", [o.order_id])).rowCount) {
        await recordEvent(pool, o.order_id, 'DUPLICATE_PAYMENT', { detail: { payments: good.map((x) => x.id) } });
        log(`[store] order ${o.order_id} was charged ${good.length} times`);
      }
    } else if (c.status === 'PENDING') {
      await pool.query("UPDATE store_orders SET capture_state = 'REVIEW', provider_payment_id = $2 WHERE order_id = $1 AND status = 'PENDING'", [o.order_id, c.id]);
    } else if (o.status === 'PENDING') {
      await close(o.order_id, `CAPTURE_${c.status}`); // DECLINED, FAILED o devuelta antes de entregarse
    } else if (c.status === 'REFUNDED') {
      await delivery.revoke(o.order_id, 'REFUNDED', 'CAPTURE_REFUNDED');
    }
    return c.status;
  }

  async function step(orderId) {
    const o = await delivery.orderById(pool, orderId);
    if (!o || o.provider !== 'PAYPAL' || ['REFUNDED', 'REVOKED'].includes(o.status)) return null;
    const waiting = o.status === 'PENDING';
    const old = waiting && new Date(now()).getTime() - new Date(o.created_at).getTime() > APPROVE_MS;
    if (!o.provider_session_id) { if (old) await close(orderId, 'TIMEOUT'); return null; }
    const order = await api.retrieveOrder(o.provider_session_id);
    if (order && order.captures.length) return apply(o, order);
    if (!waiting) return null;
    if (!order || order.status !== 'APPROVED') {
      // Con el cobro ya pedido, una orden que no se puede leer o que consta cobrada sin su captura no se cierra: el dinero puede haber salido.
      const unknown = order ? order.status === 'COMPLETED' : o.capture_state !== null;
      if (!unknown && (old || order?.status === 'VOIDED')) await close(orderId, 'NOT_APPROVED');
      return null;
    }
    // Lo que se va a cobrar tiene que ser este pedido.
    const mismatch = order.orderId !== orderId ? 'ORDER' : mismatchOf(o, { ...order, session: order.id });
    if (mismatch) {
      await recordEvent(pool, orderId, 'PAYMENT_MISMATCH', { detail: { field: mismatch } });
      await close(orderId, 'PAYMENT_MISMATCH');
      return null;
    }
    if (!(await reserve(o))) return null;
    const cur = await delivery.orderById(pool, orderId);
    if (cur.status !== 'PENDING') return null;
    const charged = await capture(cur);
    return charged && apply(cur, charged);
  }
  // Un pedido, un paso a la vez. En cola y sin compartir el resultado: quien llega mientras otro mira puede traer algo más nuevo.
  const queue = new Map();
  function look(orderId) {
    const run = (queue.get(orderId) || Promise.resolve()).catch(() => {}).then(() => step(orderId));
    queue.set(orderId, run);
    const done = () => { if (queue.get(orderId) === run) queue.delete(orderId); };
    run.then(done, done);
    return run;
  }
  const failedLook = (orderId) => (error) => log(`[store] paypal order ${orderId} failed code=${String((error && error.code) || 'UNEXPECTED').slice(0, 64)}`);

  // La página del pedido espera el pago: mirar ya, sin hacerla esperar.
  function nudge(orderId) {
    if (!lim.take('paypalNudge', orderId, 1)) look(orderId).catch(failedLook(orderId));
  }
  // Cada minuto. La próxima vez se anota ANTES de mirar: un pedido que falla no se repite sin parar ni tapa a los demás. → cuántos miró
  async function pass() {
    const due = (await pool.query(`UPDATE store_orders SET check_at = ${NEXT_CHECK_SQL}
      WHERE order_id IN (SELECT order_id FROM store_orders WHERE check_at <= now() ORDER BY check_at LIMIT ${PASS_BATCH} FOR UPDATE SKIP LOCKED) RETURNING order_id::text AS order_id`)).rows;
    for (const { order_id: id } of due) await look(id).catch(failedLook(id));
    return due.length;
  }

  // ---------- avisos ----------
  // De un aviso se guarda lo que se lee: ids, estados y fechas. Ni el comprador ni el motivo escrito.
  const text = (v) => (typeof v === 'string' ? v.slice(0, 64) : null);
  const captureOfLinks = (links) => (Array.isArray(links) ? links : []).map((l) => /\/v2\/payments\/captures\/([A-Z0-9]{1,64})$/.exec(String(l?.href || ''))?.[1]).find(Boolean) || null;
  function slim(type, r) {
    if (type.startsWith('CUSTOMER.DISPUTE.')) {
      return { payment: text(r.disputed_transactions?.[0]?.seller_transaction_id), status: text(r.status), reason: text(r.reason), at: text(r.update_time) || text(r.create_time),
        outcome: text(r.dispute_outcome?.outcome_code), refundedMinor: minorOf(r.dispute_outcome?.amount_refunded?.value) };
    }
    // El recurso es la orden, la captura o, en una devolución, la devolución (que enlaza su captura).
    return { session: type === 'CHECKOUT.ORDER.APPROVED' ? text(r.id) : text(r.supplementary_data?.related_ids?.order_id), payment: captureOfLinks(r.links) || text(r.id) };
  }
  async function readNotice({ rawBody, headers }) {
    take('paypalNotice', 'all');
    const event = await api.verifyWebhook({ rawBody, headers });
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(event.id) || event.event_type.length > 160) throw new PaymentError('paypal', 'SIGNATURE_INVALID', { status: 400 });
    const handled = Object.hasOwn(effects, event.event_type);
    return { id: event.id, type: event.event_type, handled, payload: handled ? slim(event.event_type, event.resource) : {} };
  }

  // El pedido de un aviso: SOLO por la orden o la captura que la tienda anotó, nunca por el número de pedido que traiga.
  async function orderOf({ session = null, payment = null }) {
    return (await pool.query("SELECT order_id::text AS order_id FROM store_orders WHERE provider = 'PAYPAL' AND (provider_payment_id = $1 OR provider_session_id = $2) LIMIT 1", [payment, session])).rows[0]?.order_id ?? null;
  }
  async function changed(payload) {
    const orderId = await orderOf(payload);
    if (!orderId) return 'IGNORED';
    await look(orderId);
    return 'PROCESSED';
  }
  // La orden manda, también aquí: si aún no enseña la devolución, se vuelve a mirar.
  async function refunded(payload) {
    const orderId = await orderOf(payload);
    if (!orderId) return 'IGNORED';
    if ((await look(orderId)) === 'COMPLETED') throw new NotReady('REFUND_NOT_VISIBLE');
    return 'PROCESSED';
  }
  // PayPal retiró el dinero de la cuenta del productor (contracargo o fallo del banco).
  async function reversed(payload) {
    const orderId = await orderOf(payload);
    if (!orderId) return 'IGNORED';
    await delivery.revoke(orderId, 'REVOKED', 'PAYMENT_REVERSED');
    return 'PROCESSED';
  }
  async function disputed(payload) {
    const orderId = payload.payment && await orderOf({ payment: payload.payment });
    if (!orderId) throw new NotReady('PAYMENT_UNKNOWN'); // la captura puede anotarse justo después
    const o = await delivery.orderById(pool, orderId);
    if (o.status === 'PENDING') throw new NotReady('PAYMENT_UNKNOWN'); // cobrado en PayPal, todavía sin anotar aquí
    const at = new Date(payload.at || 0);
    if (payload.status !== 'RESOLVED') return pay.disputeOpened(orderId, { at, reason: payload.reason });
    const lost = LOST.has(payload.outcome) || (payload.refundedMinor !== null && payload.refundedMinor >= o.amount_minor);
    return pay.disputeClosed(orderId, { at, lost, status: payload.outcome });
  }
  const effects = Object.freeze({
    'CHECKOUT.ORDER.APPROVED': changed,
    'PAYMENT.CAPTURE.COMPLETED': changed, 'PAYMENT.CAPTURE.PENDING': changed, 'PAYMENT.CAPTURE.DECLINED': changed, 'PAYMENT.CAPTURE.DENIED': changed,
    'PAYMENT.CAPTURE.REFUNDED': refunded, 'PAYMENT.CAPTURE.REVERSED': reversed,
    'CUSTOMER.DISPUTE.CREATED': disputed, 'CUSTOMER.DISPUTE.UPDATED': disputed, 'CUSTOMER.DISPUTE.RESOLVED': disputed,
  });

  return Object.freeze({ look, nudge, pass, readNotice, effects });
}

module.exports = { createPaypalOrders };
