'use strict';
// Ola 7 · webhooks de Stripe Connect y de Whop (CONTRATO §6 y §13): recibir primero, procesar después.
//  - receive: comprueba la firma del cuerpo tal como llegó y guarda el evento una vez (su id es la clave). Sin firma válida no se guarda nada.
//  - processOnce: toma el evento pendiente más antiguo, aplica su efecto y lo cierra. Un fallo lo deja para más tarde (espera creciente);
//    tras MAX_ATTEMPTS queda FAILED para el operador. Cada efecto es idempotente: repetir un evento no cambia nada.
//  - El orden de llegada no importa: lo que decide es el estado del pedido. Un pedido cerrado (REFUNDED, REVOKED, EXPIRED) no se reabre
//    con un «pagado» tardío; una disputa vieja no pisa una más nueva (dispute_seen_at).
//  - Lo que dice el evento se comprueba contra el pedido: la cuenta conectada, la sesión de pago, el importe y la moneda. Si no coincide,
//    el pedido no se paga ni se entrega. Por Stripe, además, la dirección de facturación y la tarjeta: si no son de un país abierto en esa
//    vía, se devuelve el dinero.
//  - Un aviso de Whop solo dice qué pago o cuenta mirar: su estado de ahora se lee de Whop (whopPayment). Cobrar, entregar, devolver y
//    disputar es lo mismo para las dos vías.
// Un solo proceso Cloud (ADR-0004): la pasada periódica y el empujón tras recibir nunca corren dos a la vez (cola en memoria).

const { sharedTx } = require('../catalog/library-tx');
const { PaymentError } = require('./payment-error');
const { verifyWebhook, ACCOUNT_RE } = require('./stripe');
const { EUROPE, isWhopAccount, verifyWhopWebhook } = require('./whop');
const { ORDER_ID_RE, recordEvent } = require('./store');
const { DeliveryError } = require('./delivery');

const MAX_ATTEMPTS = 12;
const SLOW_RETRY_MS = 3_600_000; // agotados los intentos, lo que aún puede arreglarse solo se sigue probando cada hora…
const SLOW_RETRY_DAYS = 4; // …durante estos días (más de lo que Stripe reintenta un aviso)
const DELIVERY_ATTEMPTS = 4; // un pago cobrado que no se puede entregar: tras estos intentos se devuelve
const MAX_BODY_BYTES = 256 * 1024;
const retryDelayMs = (attempts) => Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
const HANDLED = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired', 'charge.refunded',
  'charge.dispute.created', 'charge.dispute.closed', 'account.updated', 'account.application.deauthorized']);
// Los de Whop se guardan con el prefijo «whop.»: algunos se llaman como los de Stripe.
const HANDLED_WHOP = new Set(['payment.succeeded', 'refund.created', 'refund.updated', 'dispute.created', 'dispute.updated', 'account.updated', 'identity_profile.updated', 'verification.succeeded']);
// La devolución ya está pedida o espera a que el dinero esté disponible en la cuenta: se repite hasta que salga.
const REFUND_WAITS = new Set(['NOT_ENOUGH_BALANCE', 'REFUND_PENDING']);

// Todavía no se puede aplicar (p. ej. una disputa de un pago que aún no conocemos): se reintenta más tarde.
class NotReady extends Error {
  constructor(code) { super(`store event is not ready (${code})`); this.name = 'NotReady'; this.code = code; }
}
// Lo único que se guarda de un evento: lo que sus efectos leen. Ni el correo ni la dirección ni el nombre del comprador.
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && (o[k] === null || typeof o[k] !== 'object')).map((k) => [k, o[k]]));
function slim(o) {
  const out = pick(o, ['id', 'payment_status', 'amount_total', 'currency', 'payment_intent', 'client_reference_id', 'refunded', 'reason', 'status']);
  if (typeof o.metadata?.beatgaler_order_id === 'string') out.metadata = { beatgaler_order_id: o.metadata.beatgaler_order_id };
  const address = o.customer_details?.address;
  if (address && typeof address === 'object') out.customer_details = { address: pick(address, ['country', 'state']) };
  return out;
}
const codeOf = (error) => String(error instanceof PaymentError ? `${error.provider}_${error.code}` : (error && error.code) || 'UNEXPECTED').toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 128);

// secret, whopSecret: los secretos de firma de cada endpoint (STRIPE_CONNECT_WEBHOOK_SECRET, WHOP_WEBHOOK_SECRET); null → 503 en el suyo.
// livemode: el modo de la clave (true real, false prueba); un aviso del otro modo se ignora. null → no se mira.
function createStoreWebhooks({ store, delivery, secret = null, whopSecret = null, livemode = null } = {}) {
  if (!store || !store.parts || !delivery) throw new Error('createStoreWebhooks requires the store and its delivery');
  const { pool, payments, buyerCountries, now, log } = store.parts;
  const iso2 = (v) => (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null);

  // Avisos con firma inválida: una línea por minuto como mucho, con cuántos van; nunca el cuerpo ni la firma.
  let badSignatures = 0; let badLoggedAt = 0;
  function badSignature(name) {
    badSignatures++;
    const at = new Date(now()).getTime();
    if (at - badLoggedAt < 60_000) return;
    log(`[store] ${badSignatures} webhook(s) rejected: invalid signature (is ${name} the secret of this endpoint?)`);
    badSignatures = 0; badLoggedAt = at;
  }

  // ---------- recibir ----------
  // La firma del cuerpo tal como llegó, y el evento una sola vez. handled false → se anota como IGNORED, sin su contenido.
  function verified(rawBody, name, verify) {
    if (Buffer.isBuffer(rawBody) && rawBody.length > MAX_BODY_BYTES) throw new PaymentError('WEBHOOK', 'BODY_TOO_LARGE', { status: 413 });
    let event;
    try { event = verify(() => new Date(now()).getTime()); } catch (error) {
      if (error instanceof PaymentError && error.code === 'SIGNATURE_INVALID') badSignature(name);
      throw error;
    }
    if (!/^[A-Za-z0-9_]{1,255}$/.test(event.id) || event.type.length > 150) throw new PaymentError('WEBHOOK', 'SIGNATURE_INVALID', { status: 400 });
    return event;
  }
  async function keep({ id, type, account, handled, payload }) {
    const inserted = await pool.query(`INSERT INTO store_webhook_events(event_id, event_type, account_id, payload, state, processed_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, CASE WHEN $5 = 'IGNORED' THEN now() END) ON CONFLICT (event_id) DO NOTHING`,
    [id, type, typeof account === 'string' ? account.slice(0, 80) : null, JSON.stringify(handled ? payload : {}), handled ? 'RECEIVED' : 'IGNORED']);
    return { eventId: id, duplicate: inserted.rowCount === 0, handled };
  }
  const unavailable = () => Object.assign(new Error('store webhooks are not configured'), { code: 'WEBHOOK_UNAVAILABLE' });
  async function receive({ rawBody, signatureHeader } = {}) {
    if (!secret) throw unavailable();
    const event = verified(rawBody, 'STRIPE_CONNECT_WEBHOOK_SECRET', (at) => verifyWebhook({ rawBody, signatureHeader, secret, now: at }));
    // Un aviso de prueba no toca pedidos reales (ni al revés): mismo secreto no implica mismo modo.
    const handled = HANDLED.has(event.type) && (livemode === null || event.livemode === livemode);
    return keep({ id: event.id, type: event.type, account: event.account, handled, payload: { created: event.created, account: event.account ?? null, object: slim(event.data.object) } });
  }
  // headers: { id, timestamp, signature }
  async function receiveWhop({ rawBody, headers } = {}) {
    if (!whopSecret) throw unavailable();
    const { id, type, account, payment } = verified(rawBody, 'WHOP_WEBHOOK_SECRET', (at) => verifyWhopWebhook({ rawBody, headers, secret: whopSecret, now: at }));
    return keep({ id, type: `whop.${type}`, account, handled: HANDLED_WHOP.has(type) && account !== null, payload: { account, payment } });
  }

  // ---------- efectos ----------
  const orderIdOf = (object) => {
    const id = object?.metadata?.beatgaler_order_id ?? object?.client_reference_id;
    return typeof id === 'string' && ORDER_ID_RE.test(id) ? id : null;
  };
  const eventAt = (payload) => new Date((Number(payload.created) || 0) * 1000);

  // Pago confirmado por Stripe. → 'PROCESSED' | 'IGNORED'
  async function paid(payload) {
    const s = payload.object;
    const orderId = orderIdOf(s);
    if (!orderId || s.payment_status !== 'paid') return 'IGNORED'; // un pago asíncrono aún pendiente llega después como async_payment_succeeded
    const payment = typeof s.payment_intent === 'string' ? s.payment_intent.slice(0, 128) : null;
    const o = await delivery.orderById(pool, orderId);
    // El país de la tarjeta no viene en el aviso: se pregunta antes de entregar nada.
    const card = payment && o?.status === 'PENDING' && o.seller_account_id === payload.account ? iso2(await payments().cardCountry({ account: payload.account, payment })) : null;
    const address = s.customer_details?.address || {};
    return collected(orderId, { account: payload.account, session: s.id, amountMinor: s.amount_total, currency: String(s.currency).toLowerCase(), id: payment,
      country: iso2(address.country), region: typeof address.state === 'string' && address.state ? address.state.slice(0, 64) : null, card });
  }
  // El dinero de un pedido entró, por la vía que sea. p: { account, session, id, amountMinor, currency, country, region, card, taxMinor? } leído del
  // proveedor. Repetible. → 'PROCESSED' | 'IGNORED'
  async function collected(orderId, p) {
    const outcome = await sharedTx(pool, 'store', async (client) => {
      const o = await delivery.orderById(client, orderId, 'FOR UPDATE');
      if (!o) return 'UNKNOWN';
      const europe = isWhopAccount(o.seller_account_id);
      const refund = async (kind, detail) => { // cobrado (paid_at ya puesto) y sin licencia que dar
        await client.query("UPDATE store_orders SET status = 'REVOKED', closed_at = now(), refund_state = 'PENDING' WHERE order_id = $1", [orderId]);
        await client.query('DELETE FROM store_exclusive_holds WHERE order_id = $1', [orderId]);
        await recordEvent(client, orderId, kind, { detail });
        return 'REFUND';
      };
      if (o.provider_payment_id && p.id !== o.provider_payment_id && europe && p.account === o.seller_account_id) return 'EXTRA'; // un segundo pago del mismo pedido
      const sessions = o.provider_session_id ? await store.sessionsOf(client, o) : [];
      const mismatch = p.account !== o.seller_account_id ? 'ACCOUNT' : sessions.length && !sessions.includes(p.session) ? 'SESSION' : p.amountMinor !== o.amount_minor ? 'AMOUNT' : p.currency !== o.currency ? 'CURRENCY' : null;
      if (mismatch) {
        // En Whop la página del pedido es solo suya: un pago de otro importe o en otra moneda es del comprador y se le devuelve. Lo demás no toca
        // el pedido y queda para el operador.
        if (europe && o.status === 'PENDING' && (mismatch === 'AMOUNT' || mismatch === 'CURRENCY')) {
          await client.query('UPDATE store_orders SET paid_at = now(), provider_payment_id = $2 WHERE order_id = $1', [orderId, p.id]);
          return refund('PAYMENT_MISMATCH', { field: mismatch });
        }
        await recordEvent(client, orderId, 'PAYMENT_MISMATCH', { detail: { field: mismatch } });
        return 'MISMATCH';
      }
      if (o.refund_state === 'PENDING') return 'REFUND'; // la devolución quedó a medias: settle la repite
      if (o.status === 'PAID' || o.status === 'DISPUTED') return 'ALREADY';
      if (o.status === 'REFUNDED' || o.status === 'REVOKED') return 'CLOSED'; // ya devuelto: no se entrega
      if (o.status === 'EXPIRED') {
        // Pagó un pedido que ya habíamos cerrado: no hay licencia que dar, se devuelve el dinero.
        const again = await client.query("UPDATE store_orders SET refund_state = 'PENDING', provider_payment_id = $2, paid_at = coalesce(paid_at, now()) WHERE order_id = $1 AND refund_state IS NULL", [orderId, p.id]);
        if (!again.rowCount) return 'CLOSED';
        await recordEvent(client, orderId, 'PAID_AFTER_CLOSE', {});
        return 'REFUND';
      }
      await client.query(`UPDATE store_orders SET status = 'PAID', paid_at = now(), provider_payment_id = $2, provider_session_id = coalesce(provider_session_id, $3),
          billing_country = $4, billing_region = $5, card_country = $6 WHERE order_id = $1`,
      [orderId, p.id, typeof p.session === 'string' ? p.session.slice(0, 128) : null, p.country, p.region, p.card]);
      await recordEvent(client, orderId, 'PAID', { detail: { amountMinor: o.amount_minor } });
      if (europe && p.taxMinor === 0) await recordEvent(client, orderId, 'TAX_ZERO', {}); // p. ej. compra una empresa: se entrega y se anota
      // Por Stripe solo pagan los países abiertos, y nunca los de EUROPE: decide la facturación, y una tarjeta europea también cierra la
      // puerta. Otra tarjeta de un país cerrado se anota para el operador (CONTRATO §3). En Whop vale cualquier dirección.
      if (!europe) {
        const detail = { declared: o.buyer_country, billing: p.country, card: p.card };
        const billingOpen = p.country !== null && !EUROPE.has(p.country) && (p.country === o.buyer_country || buyerCountries.has(p.country));
        if (!billingOpen || EUROPE.has(p.card)) return refund('COUNTRY_MISMATCH', detail);
        if (p.card && p.card !== o.buyer_country && !buyerCountries.has(p.card)) await recordEvent(client, orderId, 'COUNTRY_MISMATCH', { detail });
      }
      if (o.tier !== 'EXCLUSIVE') {
        // Una licencia normal que se paga cuando la exclusiva ya es de otro no se entrega: se devuelve, como la segunda exclusiva.
        if (!(await client.query('SELECT 1 FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = $2 AND expires_at IS NULL', [o.seller_user_id, o.beat_id])).rowCount) return 'DELIVER';
      } else {
        // La exclusiva es de quien paga primero: su reserva pasa a vendida. Si la reserva caducó, la toma salvo que otro ya la tenga pagada.
        const mine = await client.query('UPDATE store_exclusive_holds SET expires_at = NULL WHERE order_id = $1', [orderId]);
        if (mine.rowCount) return 'DELIVER';
        const taken = await client.query(`INSERT INTO store_exclusive_holds(seller_user_id, beat_id, order_id, expires_at) VALUES ($1, $2, $3, NULL)
          ON CONFLICT (seller_user_id, beat_id) DO UPDATE SET order_id = EXCLUDED.order_id, expires_at = NULL WHERE store_exclusive_holds.expires_at IS NOT NULL
          RETURNING order_id`, [o.seller_user_id, o.beat_id, orderId]);
        if (taken.rowCount) return 'DELIVER';
      }
      return refund('EXCLUSIVE_ALREADY_SOLD', {});
    });
    if (outcome === 'UNKNOWN' || outcome === 'MISMATCH' || outcome === 'CLOSED') return 'IGNORED';
    if (outcome === 'EXTRA') {
      await payments(p.account).refundPayment({ account: p.account, payment: p.id, orderId });
      await recordEvent(pool, orderId, 'DUPLICATE_PAYMENT', { detail: { payment: p.id } });
      return 'PROCESSED';
    }
    await settle(orderId);
    return 'PROCESSED';
  }
  // Lo que queda por hacer con un pedido tras su pago: devolver el dinero de la venta que no pudo ser, o entregar. Repetible.
  async function settle(orderId) {
    const o = await delivery.orderById(pool, orderId);
    if (!o) return;
    if (o.refund_state === 'PENDING') {
      await payments(o.seller_account_id).refundPayment({ account: o.seller_account_id, payment: o.provider_payment_id, orderId });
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
      const closed = await client.query("UPDATE store_orders SET status = 'REVOKED', closed_at = now(), refund_state = 'PENDING' WHERE order_id = $1 AND status = 'PAID' AND delivered_at IS NULL AND refund_state IS NULL", [orderId]);
      if (!closed.rowCount) return;
      await client.query('DELETE FROM store_exclusive_holds WHERE order_id = $1', [orderId]);
      await recordEvent(client, orderId, 'DELIVERY_FAILED', { detail: { code } });
    });
    await settle(orderId);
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
  // Disputa abierta: el pedido se pausa. Una más vieja que la última aplicada no cambia nada. → si cambió algo
  function disputed(orderId, at, reason) {
    return sharedTx(pool, 'store', async (client) => {
      const r = await client.query(`UPDATE store_orders SET status = 'DISPUTED', dispute_seen_at = $2::timestamptz
        WHERE order_id = $1 AND status = 'PAID' AND (dispute_seen_at IS NULL OR dispute_seen_at < $2::timestamptz)`, [orderId, at]);
      if (r.rowCount) await recordEvent(client, orderId, 'DISPUTED', { detail: { reason: String(reason || '').slice(0, 64) } });
      return r.rowCount > 0;
    });
  }
  // Resuelta: perdida → el pedido se cierra; ganada o retirada → vuelve a estar pagado.
  async function resolved(orderId, at, status) {
    if (status === 'lost') {
      await pool.query('UPDATE store_orders SET dispute_seen_at = greatest(dispute_seen_at, $2::timestamptz) WHERE order_id = $1', [orderId, at]);
      await delivery.revoke(orderId, 'REVOKED', 'DISPUTE_LOST');
      return;
    }
    await sharedTx(pool, 'store', async (client) => {
      const r = await client.query(`UPDATE store_orders SET status = CASE WHEN status = 'DISPUTED' THEN 'PAID' ELSE status END, dispute_seen_at = greatest(dispute_seen_at, $2::timestamptz)
        WHERE order_id = $1 AND status IN ('PAID', 'DISPUTED') RETURNING status`, [orderId, at]);
      if (r.rowCount) await recordEvent(client, orderId, 'DISPUTE_CLOSED', { detail: { status: String(status || '').slice(0, 32) } });
    });
  }
  async function disputeCreated(payload) {
    const orderId = await orderOfPayment(payload);
    if (!orderId) throw new NotReady('PAYMENT_UNKNOWN'); // el «pagado» de ese cargo puede venir detrás
    return (await disputed(orderId, eventAt(payload), payload.object.reason)) ? 'PROCESSED' : 'IGNORED';
  }
  async function disputeClosed(payload) {
    const orderId = await orderOfPayment(payload);
    if (!orderId) throw new NotReady('PAYMENT_UNKNOWN');
    await resolved(orderId, eventAt(payload), payload.object.status);
    return 'PROCESSED';
  }
  // Un pago de Whop: se cobró, se devolvió o se disputa. Se lee cómo está ahora y se deja el pedido igual; así el orden de los avisos no
  // importa. El pedido sale de los metadatos, y cuenta, página, importe y moneda se comprueban contra él (collected).
  async function whopPayment({ account, payment }) {
    if (!payment) return 'IGNORED';
    const p = await payments(account).retrievePayment(payment);
    const load = async () => (p.account === account && ORDER_ID_RE.test(String(p.orderId)) ? delivery.orderById(pool, p.orderId) : null);
    const before = await load();
    if (!before || before.seller_account_id !== account) return 'IGNORED';
    let outcome = 'IGNORED';
    if (p.paid && p.dispute !== 'LOST' && (!p.refunded || before.refund_state === 'PENDING')) outcome = await collected(p.orderId, p);
    const o = await load();
    // Pagó por una página que ya se había cambiado por otra: la otra sobra.
    if (o.provider_payment_id === p.id && o.provider_session_id !== p.session) await payments(account).closeCheckoutSession(o.provider_session_id);
    if (o.provider_payment_id !== p.id || !['PAID', 'DISPUTED'].includes(o.status)) return outcome;
    if (p.refunded) await delivery.revoke(p.orderId, 'REFUNDED', 'CHARGE_REFUNDED');
    else if (p.dispute === 'OPEN') await disputed(p.orderId, new Date(now()), 'whop');
    else if (p.dispute === 'LOST' || o.status === 'DISPUTED') await resolved(p.orderId, new Date(now()), p.dispute === 'LOST' ? 'lost' : 'won');
    return 'PROCESSED';
  }
  async function whopAccount({ account }) {
    if (!(await pool.query('SELECT 1 FROM store_sellers WHERE europe_account_id = $1', [account])).rowCount) return 'IGNORED';
    await store.syncEurope(account);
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
    'checkout.session.completed': paid, 'checkout.session.async_payment_succeeded': paid, 'checkout.session.expired': expired, 'charge.refunded': refunded,
    'charge.dispute.created': disputeCreated, 'charge.dispute.closed': disputeClosed, 'account.updated': accountUpdated, 'account.application.deauthorized': deauthorized,
    ...Object.fromEntries([...HANDLED_WHOP].map((type) => [`whop.${type}`, /^(payment|refund|dispute)\./.test(type) ? whopPayment : whopAccount])),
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
      const outcome = await EFFECTS[ev.event_type](ev.payload);
      await close(outcome);
      return { eventId: ev.event_id, type: ev.event_type, outcome };
    } catch (error) {
      const code = codeOf(error);
      if (!(error instanceof NotReady) && !(error instanceof DeliveryError)) log(`[store] webhook ${ev.event_type} failed code=${code}`);
      if (error instanceof DeliveryError && error.orderId && ev.attempts >= DELIVERY_ATTEMPTS) {
        try {
          await undeliverable(error.orderId, code);
          await close('PROCESSED', code);
          log(`[store] order ${error.orderId} was paid but could not be delivered (${code}): refunded`);
          return { eventId: ev.event_id, type: ev.event_type, outcome: 'PROCESSED', code };
        } catch (refundError) { log(`[store] refund of undeliverable order ${error.orderId} failed code=${codeOf(refundError)}`); }
      }
      // Una devolución que el proveedor aún no acepta, o una devolución o disputa cuyo «pagado» todavía no llegó, puede arreglarse sola: agotados
      // los intentos rápidos se sigue probando cada hora durante SLOW_RETRY_DAYS. Lo demás queda FAILED para el operador.
      // La que espera a que haya saldo no se abandona.
      const slow = (error instanceof PaymentError && REFUND_WAITS.has(error.code)) || (ev.recent && (error instanceof NotReady || error instanceof PaymentError));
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

  return Object.freeze({ receive, receiveWhop, processOnce, drain, settle, configured: Boolean(secret) });
}

module.exports = { MAX_ATTEMPTS, MAX_BODY_BYTES, createStoreWebhooks };
