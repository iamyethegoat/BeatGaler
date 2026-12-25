'use strict';
// Ola 7 · la bandeja de avisos de la tienda (CONTRATO §8 y §13), de Stripe Connect y de PayPal: recibir primero, procesar después. Aquí están
// la bandeja y lo que significa cada aviso de Stripe; lo de PayPal, en paypal-orders.js; lo que un pago le hace a un pedido, en payments.js.
//  - receive: comprueba la firma del cuerpo tal como llegó y guarda el evento una vez (su id es la clave). Sin firma válida no se guarda nada.
//  - processOnce: toma el evento pendiente más antiguo, aplica su efecto y lo cierra. Un fallo lo deja para más tarde (espera creciente);
//    tras MAX_ATTEMPTS queda FAILED para el operador. Cada efecto es idempotente: repetir un evento no cambia nada.
//  - El orden de llegada no importa: lo que decide es el estado del pedido. Un pedido cerrado (REFUNDED, REVOKED, EXPIRED) no se reabre
//    con un «pagado» tardío; una disputa vieja no pisa una más nueva (dispute_seen_at).
// Un solo proceso Cloud (ADR-0004): la pasada periódica y el empujón tras recibir nunca corren dos a la vez (cola en memoria).

const { sharedTx } = require('../catalog/library-tx');
const { recordError } = require('../error-log');
const { PaymentError } = require('./payment-error');
const { DELIVERY_ATTEMPTS, NotReady, iso2, createPayments } = require('./payments');
const { StripeError, verifyWebhook, ACCOUNT_RE } = require('./stripe');
const { ORDER_ID_RE, recordEvent } = require('./order-record');
const { DeliveryError } = require('./delivery');

const MAX_ATTEMPTS = 12;
const SLOW_RETRY_MS = 3_600_000; // agotados los intentos, lo que aún puede arreglarse solo se sigue probando cada hora…
const SLOW_RETRY_DAYS = 4; // …durante estos días (más de lo que Stripe reintenta un aviso)
const MAX_BODY_BYTES = 256 * 1024;
const retryDelayMs = (attempts) => Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
const HANDLED = new Set(['charge.succeeded', 'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired', 'charge.refunded',
  'charge.dispute.created', 'charge.dispute.closed', 'account.updated', 'account.application.deauthorized']);

// Lo único que se guarda de un evento: lo que sus efectos leen. Ni el correo ni la dirección ni el nombre del comprador.
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && (o[k] === null || typeof o[k] !== 'object')).map((k) => [k, o[k]]));
function slim(o) {
  const out = pick(o, ['id', 'payment_status', 'amount_total', 'currency', 'payment_intent', 'client_reference_id', 'refunded', 'reason', 'status']);
  if (typeof o.metadata?.beatgaler_order_id === 'string') out.metadata = { beatgaler_order_id: o.metadata.beatgaler_order_id };
  const address = o.customer_details?.address;
  if (address && typeof address === 'object') out.customer_details = { address: pick(address, ['country', 'state']) };
  const card = o.payment_method_details?.card?.country;
  if (typeof card === 'string') out.payment_method_details = { card: { country: card } };
  return out;
}
const codeOf = (error) => String(error instanceof PaymentError ? `${error.provider}_${error.code}` : (error && error.code) || 'UNEXPECTED').toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 128);

// secret: el secreto del endpoint de webhooks de Connect (STRIPE_CONNECT_WEBHOOK_SECRET); null → receive responde 503.
// livemode: el modo de la clave (true real, false prueba); un aviso del otro modo se ignora. null → no se mira.
// paypal: paypal-orders.js, o null sin PayPal. Los tipos de aviso de los dos no se pisan (minúsculas y mayúsculas).
function createStoreWebhooks({ store, delivery, secret = null, livemode = null, paypal = null } = {}) {
  if (!store || !store.parts || !delivery) throw new Error('createStoreWebhooks requires the store and its delivery');
  const { pool, payments, tax, now, log } = store.parts;
  const pay = createPayments({ store, delivery });

  // Avisos con firma inválida: una línea por minuto como mucho, con cuántos van; nunca el cuerpo ni la firma.
  let badSignatures = 0; let badLoggedAt = 0;
  function badSignature() {
    badSignatures++;
    const at = new Date(now()).getTime();
    if (at - badLoggedAt < 60_000) return;
    log(`[store] ${badSignatures} webhook(s) rejected: invalid signature (is STRIPE_CONNECT_WEBHOOK_SECRET the secret of this endpoint?)`);
    badSignatures = 0; badLoggedAt = at;
  }

  // ---------- recibir ----------
  // handled: false → se anota sin su contenido y no hace nada.
  async function save({ id, type, account = null, payload, handled }) {
    const inserted = await pool.query(`INSERT INTO store_webhook_events(event_id, event_type, account_id, payload, state, processed_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, CASE WHEN $5 = 'IGNORED' THEN now() END) ON CONFLICT (event_id) DO NOTHING`,
    [id, type, typeof account === 'string' ? account.slice(0, 80) : null, JSON.stringify(handled ? payload : {}), handled ? 'RECEIVED' : 'IGNORED']);
    return { eventId: id, duplicate: inserted.rowCount === 0, handled };
  }
  async function receive({ rawBody, signatureHeader } = {}) {
    if (!secret) throw Object.assign(new Error('store webhooks are not configured'), { code: 'WEBHOOK_UNAVAILABLE' });
    if (Buffer.isBuffer(rawBody) && rawBody.length > MAX_BODY_BYTES) throw new StripeError('BODY_TOO_LARGE', { status: 413 });
    let event;
    try { event = verifyWebhook({ rawBody, signatureHeader, secret, now: () => new Date(now()).getTime() }); } catch (error) {
      if (error instanceof StripeError && error.code === 'SIGNATURE_INVALID') badSignature();
      throw error;
    }
    if (!/^[A-Za-z0-9_]{1,255}$/.test(event.id) || event.type.length > 160) throw new StripeError('SIGNATURE_INVALID', { status: 400 });
    // Un aviso de prueba no toca pedidos reales (ni al revés): mismo secreto no implica mismo modo.
    const handled = HANDLED.has(event.type) && (livemode === null || event.livemode === livemode);
    return save({ id: event.id, type: event.type, account: event.account, handled, payload: { created: event.created, account: event.account ?? null, object: slim(event.data.object) } });
  }
  const receivePaypal = async (notice) => save(await paypal.readNotice(notice));

  // ---------- efectos ----------
  const orderIdOf = (object) => {
    const id = object?.metadata?.beatgaler_order_id ?? object?.client_reference_id;
    return typeof id === 'string' && ORDER_ID_RE.test(id) ? id : null;
  };
  const eventAt = (payload) => new Date((Number(payload.created) || 0) * 1000);

  const waitingFor = async (orderId, account) => (await pool.query("SELECT 1 FROM store_orders WHERE order_id = $1 AND seller_account_id = $2 AND status = 'PENDING'", [orderId, account])).rowCount > 0;

  // Pago confirmado. Un pago asíncrono aún pendiente llega después como async_payment_succeeded.
  async function paid(payload) {
    const s = payload.object;
    const orderId = orderIdOf(s);
    if (!orderId || s.payment_status !== 'paid') return 'IGNORED';
    const address = s.customer_details?.address || {};
    const payment = typeof s.payment_intent === 'string' ? s.payment_intent.slice(0, 128) : null;
    const facts = { account: payload.account, session: typeof s.id === 'string' ? s.id.slice(0, 128) : null, payment, amountMinor: s.amount_total, currency: s.currency, billingCountry: address.country, billingRegion: address.state };
    // Con países con impuesto, de dónde es la tarjeta se sabe ANTES de entregar.
    if (tax.active && payment && await waitingFor(orderId, payload.account)) facts.cardCountry = await payments('STRIPE').paidCardCountry({ account: payload.account, id: payment });
    const outcome = await pay.paid(orderId, facts);
    return outcome === 'MISMATCH' ? 'IGNORED' : outcome;
  }

  // El país que emitió la tarjeta (llega con el cargo, antes o después del «pagado»). Si no es el declarado y está cerrado a compradores,
  // se anota (COUNTRY_MISMATCH) para el operador; la venta no se toca (CONTRATO §3). Con países con impuesto ya se miró al pagar.
  async function charged(payload) {
    const card = iso2(payload.object.payment_method_details?.card?.country);
    const orderId = card && await orderOfPayment(payload);
    if (!orderId) return 'IGNORED';
    await sharedTx(pool, 'store', async (client) => {
      const o = (await client.query('UPDATE store_orders SET card_country = $2 WHERE order_id = $1 AND card_country IS NULL RETURNING buyer_country', [orderId, card])).rows[0];
      if (o && card !== o.buyer_country && !tax.open.has(card)) await recordEvent(client, orderId, 'COUNTRY_MISMATCH', { detail: { declared: o.buyer_country, card } });
    });
    return 'PROCESSED';
  }

  async function expired(payload) {
    const orderId = orderIdOf(payload.object);
    const o = orderId && await delivery.orderById(pool, orderId);
    // Solo la página de pago de ese pedido, en la cuenta de su vendedor, lo puede caducar.
    if (!o || o.seller_account_id !== payload.account || (o.provider_session_id && o.provider_session_id !== payload.object.id)) return 'IGNORED';
    return (await store.expireOrder(orderId, 'SESSION_EXPIRED')) ? 'PROCESSED' : 'IGNORED';
  }

  // El pedido de un cargo, una devolución o una disputa: SOLO por el pago que la tienda anotó al cobrarse, en esa cuenta conectada. El id
  // del pedido en los metadatos no basta: el vendedor puede crear en su cuenta otro cargo con ese metadato y devolverlo para anular una
  // compra que sí cobró. Si solo coincide el metadato y el pedido sigue sin pagar, el «pagado» puede venir detrás → NotReady.
  async function orderOfPayment(payload) {
    const object = payload.object;
    const payment = typeof object.payment_intent === 'string' ? object.payment_intent : null;
    const row = payment && (await pool.query('SELECT order_id::text AS order_id FROM store_orders WHERE seller_account_id = $1 AND provider_payment_id = $2 LIMIT 1', [payload.account, payment])).rows[0];
    if (row) return row.order_id;
    const byId = orderIdOf(object);
    if (byId && (await pool.query("SELECT 1 FROM store_orders WHERE seller_account_id = $1 AND order_id = $2 AND status = 'PENDING'", [payload.account, byId])).rowCount) throw new NotReady('PAYMENT_UNKNOWN');
    return null;
  }
  async function refunded(payload) {
    if (payload.object.refunded !== true) return 'IGNORED'; // devolución parcial: la licencia sigue
    const orderId = await orderOfPayment(payload);
    if (!orderId) return 'IGNORED';
    await delivery.revoke(orderId, 'REFUNDED', 'CHARGE_REFUNDED');
    return 'PROCESSED';
  }
  // El «pagado» de ese cargo puede venir detrás.
  async function disputed(payload) {
    const orderId = await orderOfPayment(payload);
    if (!orderId) throw new NotReady('PAYMENT_UNKNOWN');
    return orderId;
  }
  const disputeCreated = async (payload) => pay.disputeOpened(await disputed(payload), { at: eventAt(payload), reason: payload.object.reason });
  const disputeClosed = async (payload) => pay.disputeClosed(await disputed(payload), { at: eventAt(payload), lost: payload.object.status === 'lost', status: payload.object.status });
  // Algo cambió en la cuenta de un productor. El aviso llega en el formato antiguo (v1) también para cuentas v2: solo dice cuál; el
  // estado se lee de Stripe, con la misma lectura que «refresh».
  async function accountUpdated(payload) {
    if (payload.object.id !== payload.account || !ACCOUNT_RE.test(String(payload.account))) return 'IGNORED';
    if (!(await pool.query('SELECT 1 FROM store_sellers WHERE provider_account_id = $1', [payload.account])).rowCount) return 'IGNORED';
    await store.applyAccountFacts(pool, await payments('STRIPE').retrieveAccount(payload.account));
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
    ...(paypal && paypal.effects),
  });

  // ---------- procesar ----------
  // Un evento pendiente. Al tomarlo se aparta su siguiente intento (hace de arriendo). → { eventId, type, outcome } | null si no hay
  async function processOnce() {
    const ev = (await pool.query(`UPDATE store_webhook_events SET attempts = attempts + 1, next_attempt_at = now() + ($1::bigint * interval '1 millisecond')
      WHERE event_id = (SELECT event_id FROM store_webhook_events WHERE state = 'RECEIVED' AND next_attempt_at <= now() ORDER BY received_at, event_id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING event_id, event_type, payload, attempts, received_at > now() - ($2::int * interval '1 day') AS recent`, [60_000, SLOW_RETRY_DAYS])).rows[0];
    if (!ev) return null;
    const close = (state, code = null) => pool.query(`UPDATE store_webhook_events SET state = $2, last_error_code = $3, processed_at = CASE WHEN $2 IN ('PROCESSED', 'IGNORED') THEN now() END
      WHERE event_id = $1`, [ev.event_id, state, code]);
    try {
      const effect = EFFECTS[ev.event_type];
      if (!effect) throw new NotReady('PROVIDER_OFF'); // un aviso de PayPal que esperaba cuando se apagó
      const outcome = await effect(ev.payload);
      await close(outcome);
      return { eventId: ev.event_id, type: ev.event_type, outcome };
    } catch (error) {
      const code = codeOf(error);
      if (!(error instanceof NotReady) && !(error instanceof DeliveryError)) recordError('store', error, { event: ev.event_type });
      if (error instanceof DeliveryError && error.orderId && ev.attempts >= DELIVERY_ATTEMPTS) {
        try {
          await pay.undeliverable(error.orderId, code);
          await close('PROCESSED', code);
          log(`[store] order ${error.orderId} was paid but could not be delivered (${code}): refunded`);
          return { eventId: ev.event_id, type: ev.event_type, outcome: 'PROCESSED', code };
        } catch (refundError) { log(`[store] refund of undeliverable order ${error.orderId} failed code=${codeOf(refundError)}`); }
      }
      // Una devolución que el proveedor aún no acepta, o una devolución o disputa cuyo «pagado» todavía no llegó, puede arreglarse sola: agotados
      // los intentos rápidos se sigue probando cada hora durante SLOW_RETRY_DAYS. Lo demás queda FAILED para el operador.
      const slow = ev.recent && (error instanceof NotReady || error instanceof PaymentError);
      if (ev.attempts >= MAX_ATTEMPTS && !slow) { await close('FAILED', code); return { eventId: ev.event_id, type: ev.event_type, outcome: 'FAILED', code }; }
      await pool.query(`UPDATE store_webhook_events SET last_error_code = $2, next_attempt_at = now() + ($3::bigint * interval '1 millisecond') WHERE event_id = $1`,
        [ev.event_id, code, ev.attempts >= MAX_ATTEMPTS ? SLOW_RETRY_MS : retryDelayMs(ev.attempts)]);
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

  return Object.freeze({ receive, receivePaypal, processOnce, drain });
}

module.exports = { MAX_ATTEMPTS, MAX_BODY_BYTES, createStoreWebhooks };
