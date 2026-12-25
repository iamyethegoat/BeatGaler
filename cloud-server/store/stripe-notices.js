'use strict';
// Los avisos de Stripe Connect (CONTRATO §8): comprobar su firma, quedarse con lo justo y lo que significa cada uno. La bandeja que los guarda y
// los repite es webhooks.js.

const { sharedTx } = require('../catalog/library-tx');
const { ORDER_ID_RE, recordEvent } = require('./order-record');
const { NotReady, iso2, createPayments } = require('./payments');
const { NOTICE_MAX_BYTES } = require('./providers');
const { applyAccountFacts } = require('./seller-rows');
const { StripeError, verifyWebhook, ACCOUNT_RE } = require('./stripe');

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

// secret: el del endpoint de webhooks de Connect (STRIPE_CONNECT_WEBHOOK_SECRET); null → read responde 503.
// livemode: el modo de la clave (true real, false prueba); un aviso del otro modo se ignora. null → no se mira.
function createStripeNotices({ store, delivery, secret = null, livemode = null }) {
  const { pool, providers, tax, now, log } = store.parts;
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

  // La firma, sobre el cuerpo tal como llegó. → el evento, reducido
  async function read({ rawBody, headers } = {}) {
    if (!secret) throw Object.assign(new Error('store webhooks are not configured'), { code: 'WEBHOOK_UNAVAILABLE' });
    if (Buffer.isBuffer(rawBody) && rawBody.length > NOTICE_MAX_BYTES) throw new StripeError('BODY_TOO_LARGE', { status: 413 });
    let event;
    try { event = verifyWebhook({ rawBody, signatureHeader: headers?.['stripe-signature'], secret, now: () => new Date(now()).getTime() }); } catch (error) {
      if (error instanceof StripeError && error.code === 'SIGNATURE_INVALID') badSignature();
      throw error;
    }
    if (!/^[A-Za-z0-9_]{1,255}$/.test(event.id) || event.type.length > 160) throw new StripeError('SIGNATURE_INVALID', { status: 400 });
    // Un aviso de prueba no toca pedidos reales (ni al revés): mismo secreto no implica mismo modo.
    const handled = Object.hasOwn(effects, event.type) && (livemode === null || event.livemode === livemode);
    return { id: event.id, type: event.type, account: event.account, handled,
      payload: { created: event.created, account: event.account ?? null, object: slim(event.data.object) } };
  }

  // ---------- efectos ----------
  const orderIdOf = (object) => {
    const id = object?.metadata?.beatgaler_order_id ?? object?.client_reference_id;
    return typeof id === 'string' && ORDER_ID_RE.test(id) ? id : null;
  };
  const eventAt = (payload) => new Date((Number(payload.created) || 0) * 1000);

  const waitingFor = async (orderId, account) => (await pool.query(
    "SELECT 1 FROM store_orders WHERE order_id = $1 AND seller_account_id = $2 AND status = 'PENDING'",
    [orderId, account],
  )).rowCount > 0;

  // Pago confirmado. Un pago asíncrono aún pendiente llega después como async_payment_succeeded.
  async function paid(payload) {
    const s = payload.object;
    const orderId = orderIdOf(s);
    if (!orderId || s.payment_status !== 'paid') return 'IGNORED';
    const address = s.customer_details?.address || {};
    const payment = typeof s.payment_intent === 'string' ? s.payment_intent.slice(0, 128) : null;
    const facts = {
      account: payload.account, session: typeof s.id === 'string' ? s.id.slice(0, 128) : null, payment,
      amountMinor: s.amount_total, currency: s.currency, billingCountry: address.country, billingRegion: address.state,
    };
    // Con países con impuesto, de dónde es la tarjeta se sabe ANTES de entregar.
    if (tax.active && payment && await waitingFor(orderId, payload.account)) {
      facts.cardCountry = await providers.need('STRIPE').client.paidCardCountry({ account: payload.account, id: payment });
    }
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
      const o = (await client.query(
        'UPDATE store_orders SET card_country = $2 WHERE order_id = $1 AND card_country IS NULL RETURNING buyer_country',
        [orderId, card],
      )).rows[0];
      if (o && card !== o.buyer_country && !tax.open.has(card)) {
        await recordEvent(client, orderId, 'COUNTRY_MISMATCH', { detail: { declared: o.buyer_country, card } });
      }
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
    const row = payment && (await pool.query(
      'SELECT order_id::text AS order_id FROM store_orders WHERE seller_account_id = $1 AND provider_payment_id = $2 LIMIT 1',
      [payload.account, payment],
    )).rows[0];
    if (row) return row.order_id;
    const byId = orderIdOf(object);
    if (byId && (await pool.query(
      "SELECT 1 FROM store_orders WHERE seller_account_id = $1 AND order_id = $2 AND status = 'PENDING'",
      [payload.account, byId],
    )).rowCount) throw new NotReady('PAYMENT_UNKNOWN');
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
  const disputeClosed = async (payload) => pay.disputeClosed(await disputed(payload), {
    at: eventAt(payload), lost: payload.object.status === 'lost', status: payload.object.status,
  });
  // Algo cambió en la cuenta de un productor. El aviso llega en el formato antiguo (v1) también para cuentas v2: solo dice cuál; el
  // estado se lee de Stripe, con la misma lectura que «refresh».
  async function accountUpdated(payload) {
    if (payload.object.id !== payload.account || !ACCOUNT_RE.test(String(payload.account))) return 'IGNORED';
    if (!(await pool.query('SELECT 1 FROM store_sellers WHERE provider_account_id = $1', [payload.account])).rowCount) return 'IGNORED';
    await applyAccountFacts(pool, await providers.need('STRIPE').client.retrieveAccount(payload.account));
    return 'PROCESSED';
  }
  // El productor desconectó BeatGaler de su Stripe: deja de vender (sus precios se conservan).
  async function deauthorized(payload) {
    const r = await pool.query(`UPDATE store_sellers
      SET disconnected_at = now(), charges_enabled = false, payouts_enabled = false, updated_at = now()
      WHERE provider_account_id = $1`, [payload.account]);
    return r.rowCount ? 'PROCESSED' : 'IGNORED';
  }
  const effects = Object.freeze({
    'charge.succeeded': charged,
    'checkout.session.completed': paid,
    'checkout.session.async_payment_succeeded': paid,
    'checkout.session.expired': expired,
    'charge.refunded': refunded,
    'charge.dispute.created': disputeCreated,
    'charge.dispute.closed': disputeClosed,
    'account.updated': accountUpdated,
    'account.application.deauthorized': deauthorized,
  });

  return Object.freeze({ read, effects });
}

module.exports = { createStripeNotices };
