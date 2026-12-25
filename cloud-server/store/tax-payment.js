'use strict';
// La compra con impuesto: dos cobros con una tarjeta. La licencia, en la cuenta de Stripe del productor; el impuesto, en la de la
// plataforma (una plataforma en México no puede quedarse una comisión de cuentas de otros países).
//
//   CARD ──tarjeta──▶ FORWARD ──los dos cobrados──▶ COLLECTED ──licencia devuelta──▶ BACK ──▶ REFUNDED
//    ▲ │                 │ algo falla
//    │ └─caduca─▶ CLOSED ◀┴─ BACK (se suelta o se devuelve todo) ──▶ otra vez CARD, si aún hay tiempo
//
// FORWARD: reservar la licencia → cobrar el impuesto → cobrar la licencia reservada. Nunca queda un cobro sin el otro:
//  - Manda lo que diga Stripe, no lo que creamos: cada vuelta lee los dos pagos y de su estado sale el paso siguiente. Por eso se puede cortar en
//    cualquier punto y seguir después, y repetir no cobra dos veces: el id de cada pago se guarda ANTES de confirmarlo.
//  - Un corte de red no es un «no»: se vuelve a leer. Solo un rechazo de verdad, el tiempo agotado o el pedido cerrado cambian de sentido.
//  - Quien no termina (el comprador cierra la pestaña, el proceso muere) lo deja escrito; pass() lo termina o lo devuelve.
// Un solo trabajador por pedido (arriendo en la fila) y ninguna llamada a Stripe dentro de una transacción. El pedido (entregar, caducar) no se
// toca aquí: onFinal avisa del desenlace.

const crypto = require('crypto');
const { CatalogQueryError, inputInvalid } = require('../catalog/cursor');
const { sharedTx } = require('../catalog/library-tx');
const { StripeError } = require('./stripe');

const CARD_RE = /^pm_[A-Za-z0-9]{1,120}$/;
const CURRENCY = 'usd';
const LEASE_MS = 120_000; // más que las llamadas a Stripe que caben entre dos guardados
const LOOK_AGAIN_MS = 60_000; // esperando al banco del comprador
const CARDS_MAX = 5; // tarjetas por pedido: quien prueba tarjetas robadas no tiene barra libre
// caducado el pedido, cuánto se insiste con la cuenta del productor antes de devolver el impuesto (la reserva dura días)
const CAPTURE_GRACE_MS = 24 * 3_600_000;
const retryDelayMs = (tries) => Math.min(3_600_000, 5_000 * 2 ** Math.min(tries, 12));
const HELD = new Set(['requires_capture', 'succeeded']);

// Cambio de sentido: hay que devolverlo todo. problem: lo que se le dice al comprador.
class GiveBack extends Error {
  constructor(problem) { super(`tax payment goes back (${problem})`); this.problem = problem; }
}
const leaseLost = () => new CatalogQueryError('TAX_PAYMENT_BUSY', 409, 'someone else is working on this payment', {});
// ¿Puede salir bien si se repite igual? 409: la petición anterior con esa clave aún está en marcha.
const passing = (error) => error instanceof StripeError && (error.retryable || error.status === 409);
// La cuenta del productor ya no nos deja entrar (se desconectó o la cerraron). Un 401 no lo es: ahí falla la clave de la plataforma.
const shutOut = (error) => error instanceof StripeError && error.status === 403;
const codeOf = (error) => String(error instanceof StripeError ? `STRIPE_${error.code}` : (error && error.code) || 'UNEXPECTED')
  .toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 128);

// rows: createTaxRows. stripe: el cliente de store/stripe.js. countryAllowed(paísTarjeta, declarado): vat.createTaxRules.
// onFinal({ orderId, state: 'COLLECTED' | 'CLOSED', licensePaymentId, tries }): marcar el pedido pagado y entregarlo, o cerrarlo. Tiene que poder
// repetirse: si falla, se llama otra vez.
function createTaxPayments({ rows, stripe, countryAllowed, onFinal, now = () => new Date(), randomUUID = () => crypto.randomUUID(), log = () => {} } = {}) {
  if (!rows || !stripe || typeof countryAllowed !== 'function' || typeof onFinal !== 'function') {
    throw new Error('createTaxPayments requires rows, stripe, countryAllowed and onFinal');
  }
  const ms = () => new Date(now()).getTime();
  const at = (delay = 0) => new Date(ms() + delay);
  const late = (row) => ms() >= new Date(row.expires_at).getTime();
  const pastGrace = (row) => ms() >= new Date(row.expires_at).getTime() + CAPTURE_GRACE_MS;
  const over = (row) => row.order_status !== 'PENDING' || late(row) || row.attempt >= CARDS_MAX;

  // Un pedido en exclusiva durante fn(job). job.row es siempre lo último guardado. → lo que ve el comprador
  async function work(orderId, fn) {
    const token = randomUUID();
    const taken = await rows.take(orderId, { token, now: at(), until: at(LEASE_MS) });
    if (!taken) {
      const row = await rows.read(orderId);
      return row?.state === 'CARD' ? { status: 'WAITING', problem: null, action: null } : view(row); // otro está mirando esa tarjeta ahora
    }
    const job = { row: taken, action: null,
      async save(patch, extra) {
        const saved = await rows.save(job.row, patch, { token, until: at(LEASE_MS), ...extra });
        if (!saved) throw leaseLost();
        job.row = saved;
      } };
    try {
      await fn(job);
      return view(job.row, job.action);
    } catch (error) {
      if (error.code !== 'TAX_PAYMENT_BUSY') throw error;
      return view(await rows.read(orderId));
    } finally { await rows.release(orderId, token); }
  }

  // Sigue hasta donde se pueda ahora: el final, el banco del comprador (job.action), una tarjeta que falta o un fallo pasajero.
  async function run(job) {
    job.action = null;
    try {
      for (;;) {
        const { state } = job.row;
        if (state === 'CARD') {
          if (!over(job.row)) return;
          await job.save({ state: 'CLOSED', next_attempt_at: at() });
        } else if (state === 'FORWARD') {
          try { if (await forward(job) === 'WAIT') return void await job.save({ next_attempt_at: at(LOOK_AGAIN_MS) }); } catch (error) {
            const stuck = error instanceof StripeError && !passing(error) && pastGrace(job.row); // no hay forma de saber de la licencia, ni ya de cobrarla
            if (!(error instanceof GiveBack) && !stuck) throw error;
            await job.save({ state: 'BACK', problem: error.problem ?? 'CAPTURE_FAILED', tries: 0 });
          }
        } else if (state === 'BACK') await back(job);
        else return void await finish(job);
      }
    } catch (error) {
      if (error.code === 'TAX_PAYMENT_BUSY') throw error;
      const code = codeOf(error);
      if (!passing(error)) log(`[store] tax payment of order ${job.row.order_id} is stuck at ${job.row.state} code=${code}`);
      await job.save({ tries: job.row.tries + 1, last_error_code: code, next_attempt_at: at(retryDelayMs(job.row.tries)) });
    }
  }

  // Una orden sobre un pago. Un rechazo de Stripe no se interpreta: se relee el pago.
  async function act(operation, account, id) {
    try { return await stripe[operation]({ account, id }); } catch (error) {
      if (!(error instanceof StripeError) || passing(error)) throw error;
      return stripe.retrievePayment({ account, id });
    }
  }
  // Preparar un pago (cliente, tarjeta, pago sin confirmar): si Stripe dice que no, con esa tarjeta no se puede.
  async function prepare(fn) {
    try { return await fn(); } catch (error) {
      if (!(error instanceof StripeError) || passing(error)) throw error;
      throw new GiveBack(error.status === 402 ? 'CARD_DECLINED' : 'PROVIDER');
    }
  }

  // → 'WAIT' (falta el comprador) o nada (cambió de estado)
  async function forward(job) {
    const account = job.row.seller_account_id;
    const { order_id: orderId, attempt } = job.row;
    const key = (what) => `bg-tax-${what}-${orderId}-${attempt}`;
    const read = (id, of) => (id ? stripe.retrievePayment({ account: of, id }) : null);
    let license = await read(job.row.license_payment_id, account);
    let tax = await read(job.row.tax_payment_id, null);
    for (;;) {
      if (tax?.status === 'succeeded') {
        if (license.status === 'succeeded') {
          return void await job.save(
            { state: 'COLLECTED', collected_at: at(), problem: null, tries: 0, last_error_code: null },
            { event: 'TAX_COLLECTED' },
          );
        }
        // Caducó, o la soltó el productor desde su panel.
        if (license.status !== 'requires_capture') throw new GiveBack('LICENSE_RELEASED');
        if (job.row.order_status !== 'PENDING') throw new GiveBack('ORDER_CLOSED');
        if (pastGrace(job.row)) throw new GiveBack('CAPTURE_FAILED');
        license = await act('capturePayment', account, license.id);
        if (license.status === 'requires_capture') throw new GiveBack('CAPTURE_FAILED');
        continue;
      }
      await job.save({}); // antes de cada paso que cobra: el trabajo sigue siendo nuestro y el pedido, abierto
      if (job.row.order_status !== 'PENDING') throw new GiveBack('ORDER_CLOSED');
      if (late(job.row)) throw new GiveBack('EXPIRED');

      if (!license) {
        license = await prepare(async () => {
          if (!job.row.customer_id) await job.save({ customer_id: (await stripe.createCustomer({ orderId, key: key('customer') })).id });
          const { customer_id: customerId, card_id: cardId } = job.row;
          if ((await stripe.retrieveCard(cardId)).customerId !== customerId) await stripe.attachCard({ cardId, customerId });
          const copy = await stripe.copyCard({ account, customerId, cardId, key: key('copy') });
          return stripe.createPayment({ account, orderId, amountMinor: job.row.base_minor, currency: CURRENCY, cardId: copy.id,
            hold: true, description: 'Beat license', key: key('license') });
        });
        await job.save({ license_payment_id: license.id });
      } else if (!HELD.has(license.status)) {
        license = await push(job, license, account, job.row.base_minor);
        if (!license) return 'WAIT';
      } else if (!tax) {
        tax = await prepare(() => stripe.createPayment({ orderId, amountMinor: job.row.tax_minor, currency: CURRENCY,
          cardId: job.row.card_id, customerId: job.row.customer_id,
          description: `${job.row.tax_name} on a beat license`, key: key('vat') }));
        await job.save({ tax_payment_id: tax.id });
      } else {
        tax = await push(job, tax, null, job.row.tax_minor);
        if (!tax) return 'WAIT';
      }
    }
  }
  // Un pago que aún no está cobrado ni reservado: confirmarlo, o esperar a quien tenga que hacerlo. → el pago, o null si hay que esperar
  async function push(job, payment, account, amountMinor) {
    if (payment.amountMinor !== amountMinor) throw new GiveBack('PROVIDER'); // en su cuenta manda el productor: nadie paga otro importe
    if (payment.status === 'requires_confirmation') {
      const next = await act('confirmPayment', account, payment.id);
      if (next.status === 'requires_confirmation') throw new GiveBack('PROVIDER');
      return next;
    }
    if (payment.status === 'requires_action') job.action = { clientSecret: payment.clientSecret, account };
    else if (payment.status !== 'processing') throw new GiveBack('CARD_DECLINED');
    return null;
  }

  // Suelta o devuelve lo que haya. El impuesto primero: es lo único que tiene la plataforma. Con la venta ya hecha solo vuelve el impuesto; la
  // licencia la devolvió quien nos trajo aquí (el productor, una disputa perdida o la propia tienda).
  async function back(job) {
    const { row } = job;
    const refund = row.tax_payment_id ? await undo(row.order_id, null, row.tax_payment_id) : null;
    if (row.collected_at) {
      return job.save(
        { state: 'REFUNDED', refunded_at: at(), tax_refund_id: refund, next_attempt_at: at(), last_error_code: null },
        { event: 'TAX_REFUNDED' },
      );
    }
    try { if (row.license_payment_id) await undo(row.order_id, row.seller_account_id, row.license_payment_id); } catch (error) {
      if (!shutOut(error) || !pastGrace(row)) throw error;
      // Sin entrada a esa cuenta no se puede soltar ni devolver nada en ella: una reserva caduca sola. El impuesto ya volvió; el pedido se cierra
      // con el pago a la vista, para que el operador lo compruebe con el productor (store-taxes).
      return job.save({ state: 'CLOSED', problem: 'LICENSE_UNREACHABLE', tries: 0, last_error_code: codeOf(error), next_attempt_at: at() },
        { event: 'LICENSE_UNREACHABLE', detail: { license: row.license_payment_id, tax: row.tax_payment_id, refund } });
    }
    // Los ids quedan en el historial del pedido; la fila queda lista para otra tarjeta (o se cierra en la vuelta siguiente).
    return job.save({ state: 'CARD', card_id: null, license_payment_id: null, tax_payment_id: null,
      tries: 0, last_error_code: null, next_attempt_at: new Date(row.expires_at) },
      { event: 'TAX_RELEASED', detail: { problem: row.problem, license: row.license_payment_id, tax: row.tax_payment_id, refund } });
  }
  // → el id de la devolución; null si no hubo que devolver o ya lo estaba
  async function undo(orderId, account, id) {
    const payment = await act('cancelPayment', account, id); // si ya estaba cobrado o soltado, Stripe se niega y se relee
    if (payment.status === 'canceled') return null;
    if (payment.status !== 'succeeded') throw new StripeError('NOT_RELEASED', { retryable: true });
    let refund;
    try { refund = await stripe.refundWhole({ account, id, orderId }); } catch (error) {
      // Ya devuelto, o el banco ya le dio el dinero al comprador por una disputa.
      if (error instanceof StripeError && ['CHARGE_ALREADY_REFUNDED', 'CHARGE_DISPUTED'].includes(error.code)) return null;
      throw error;
    }
    if (refund.status === 'failed' || refund.status === 'canceled') throw new StripeError('REFUND_FAILED', { retryable: true });
    return refund.id;
  }

  // El desenlace: avisar a la tienda y borrar la tarjeta guardada.
  async function finish(job) {
    const { row } = job;
    if (row.settled_at) return;
    if (row.state !== 'REFUNDED') await onFinal({ orderId: row.order_id, state: row.state, licensePaymentId: row.license_payment_id, tries: row.tries });
    if (row.customer_id) {
      try { await stripe.deleteCustomer(row.customer_id); } catch (error) { if (!(error instanceof StripeError) || error.status !== 404) throw error; }
    }
    await job.save({ customer_id: null, settled_at: at() });
  }

  // La tarjeta de un intento, antes de cobrar nada: de dónde es.
  async function acceptCard(job, cardId) {
    const { row } = job;
    let card;
    try { card = await stripe.retrieveCard(cardId); } catch (error) {
      if (!(error instanceof StripeError)) throw error;
      if (passing(error)) throw new CatalogQueryError('PAYMENT_PROVIDER_UNAVAILABLE', 502, 'the payment provider did not answer', {});
      card = null;
    }
    const attempt = row.attempt + 1;
    if (!card || card.type !== 'card' || (card.customerId && card.customerId !== row.customer_id)) return job.save({ attempt, problem: 'CARD_INVALID' });
    if (!countryAllowed(card.country, row.country)) {
      return job.save(
        { attempt, problem: 'CARD_COUNTRY' },
        { event: 'COUNTRY_MISMATCH', detail: { declared: row.country, card: card.country } },
      );
    }
    return job.save(
      { state: 'FORWARD', attempt, card_id: cardId, problem: null, tries: 0, next_attempt_at: at(LOOK_AGAIN_MS) },
      { evidence: { card: card.country, billing: card.billingCountry } },
    );
  }

  // El comprador da una tarjeta. Repetir la misma petición (un clic doble) sigue el mismo intento.
  async function pay({ orderId, cardId } = {}) {
    if (typeof cardId !== 'string' || !CARD_RE.test(cardId)) throw inputInvalid('CARD');
    return work(orderId, async (job) => {
      await run(job); // lo que hubiera a medias
      // Otra tarjeta mientras el banco esperaba por la anterior: se suelta aquella.
      if (job.action && job.row.card_id !== cardId) { await job.save({ state: 'BACK', problem: 'CARD_REPLACED' }); await run(job); }
      if (job.row.state !== 'CARD') return;
      await acceptCard(job, cardId);
      await run(job);
    });
  }
  // El comprador vuelve de su banco, o su página pregunta cómo va.
  const resume = ({ orderId } = {}) => work(orderId, run);
  // Pasada periódica: todo lo que quedó a medias y ya toca. → cuántos miró
  async function pass({ limit = 100 } = {}) {
    const due = await rows.due({ now: at(), limit });
    for (const orderId of due) await work(orderId, run).catch((error) => log(`[store] tax payment pass failed for order ${orderId} code=${codeOf(error)}`));
    return due.length;
  }
  return Object.freeze({ pay, resume, pass });
}

// Lo que se le dice al comprador. status: CARD (falta una tarjeta; problem = qué pasó con la anterior) · ACTION (confirmar con el banco: action) ·
// WAITING (en marcha; preguntar otra vez) · PAID · CLOSED (no se cobró nada, o ya se devolvió).
function view(row, action = null) {
  if (!row) throw new CatalogQueryError('NOT_FOUND', 404, 'order not found', {});
  const status = action ? 'ACTION' : { CARD: 'CARD', FORWARD: 'WAITING', BACK: 'WAITING', COLLECTED: 'PAID', CLOSED: 'CLOSED', REFUNDED: 'CLOSED' }[row.state];
  return { status, problem: status === 'CARD' || status === 'CLOSED' ? row.problem : null, action };
}

// ---------- la fila (store_order_taxes, 0125) ----------
// La tabla es de todas las ventas con impuesto; cada proveedor trabaja las suyas (las de PayPal, paypal-tax.js).
const ROW = `t.order_id::text AS order_id, t.country, t.tax_name, t.base_minor, t.tax_minor, t.expires_at, t.state, t.attempt,
  t.customer_id, t.card_id, t.license_payment_id, t.tax_payment_id, t.problem,
  t.collected_at, t.settled_at, t.tries, o.seller_account_id, o.status AS order_status, o.refund_state AS order_refund`;
const PATCHABLE = new Set([
  'state', 'attempt', 'customer_id', 'card_id', 'license_payment_id', 'tax_payment_id', 'tax_refund_id', 'problem',
  'collected_at', 'refunded_at', 'settled_at', 'tries', 'next_attempt_at', 'last_error_code',
]);

function createTaxRows({ pool, provider = 'STRIPE' }) {
  return Object.freeze({
    async read(orderId) {
      return (await pool.query(`SELECT ${ROW} FROM store_order_taxes t JOIN store_orders o USING (order_id)
        WHERE t.order_id = $1 AND t.provider = $2`, [orderId, provider])).rows[0] || null;
    },
    // null: no existe, lo tiene otro o ya no queda nada que hacer.
    async take(orderId, { token, now, until }) {
      return (await pool.query(`UPDATE store_order_taxes t SET lease_token = $2, lease_until = $4::timestamptz FROM store_orders o
        WHERE t.order_id = $1 AND o.order_id = t.order_id AND t.provider = $5 AND t.settled_at IS NULL
          AND (t.lease_until IS NULL OR t.lease_until <= $3::timestamptz) RETURNING ${ROW}`, [orderId, token, now, until, provider])).rows[0] || null;
    },
    // Guarda y renueva el arriendo. null: el arriendo ya es de otro, o el estado cambió por debajo (0125 store_tax_follow_order).
    // evidence: de dónde es la tarjeta, en el pedido. event: un paso de su historial.
    async save(row, patch, { token, until, evidence = null, event = null, detail = {} }) {
      const keys = Object.keys(patch);
      if (!keys.every((k) => PATCHABLE.has(k))) throw new Error('tax payment: unknown column');
      return sharedTx(pool, 'store', async (client) => {
        const set = ['lease_until = $4', ...keys.map((k, i) => `${k} = $${i + 5}`)].join(', ');
        const saved = (await client.query(`UPDATE store_order_taxes t SET ${set} FROM store_orders o
          WHERE t.order_id = $1 AND o.order_id = t.order_id AND t.lease_token = $2 AND t.state = $3 RETURNING ${ROW}`,
        [row.order_id, token, row.state, until, ...keys.map((k) => patch[k])])).rows[0] || null;
        if (saved && evidence) {
          await client.query(
            'UPDATE store_orders SET card_country = $2, billing_country = coalesce($3, billing_country) WHERE order_id = $1',
            [row.order_id, evidence.card, evidence.billing],
          );
        }
        if (saved && event) {
          await client.query(
            'INSERT INTO store_order_events(order_id, kind, detail_json) VALUES ($1, $2, $3)',
            [row.order_id, event, JSON.stringify(detail)],
          );
        }
        return saved;
      });
    },
    async release(orderId, token) {
      await pool.query('UPDATE store_order_taxes SET lease_token = NULL, lease_until = NULL WHERE order_id = $1 AND lease_token = $2', [orderId, token]);
    },
    async due({ now, limit }) {
      return (await pool.query(`SELECT order_id::text AS order_id FROM store_order_taxes
        WHERE provider = $3 AND settled_at IS NULL AND next_attempt_at <= $1::timestamptz
          AND (lease_until IS NULL OR lease_until <= $1::timestamptz)
        ORDER BY next_attempt_at LIMIT $2`, [now, limit, provider])).rows.map((r) => r.order_id);
    },
  });
}
// Congela el impuesto de un pedido, en la transacción que lo crea. tax: lo que dio vat.quote. provider: con quién se paga.
function freezeTax(client, { orderId, provider = 'STRIPE', tax, expiresAt }) {
  return client.query(`INSERT INTO store_order_taxes(order_id, provider, country, tax_name, rate_bps, base_minor, tax_minor,
      expires_at, next_attempt_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
    [orderId, provider, tax.country, tax.name, tax.rateBps, tax.baseMinor, tax.taxMinor, expiresAt]);
}

module.exports = { CARDS_MAX, CAPTURE_GRACE_MS, createTaxPayments, createTaxRows, freezeTax };
