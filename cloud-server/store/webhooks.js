'use strict';
// La bandeja de avisos de la tienda (CONTRATO §8 y §13), igual para todos los proveedores: recibir primero, procesar después. Leer un aviso y lo
// que significa es de cada uno (stripe-notices.js, paypal-orders.js); lo que un pago le hace a un pedido, de payments.js.
//  - receive: su proveedor comprueba la firma del cuerpo tal como llegó y el evento se guarda una vez (su id es la clave). Sin firma válida no
//    se guarda nada.
//  - processOnce: toma el evento pendiente más antiguo, aplica su efecto y lo cierra. Un fallo lo deja para más tarde (espera creciente);
//    tras MAX_ATTEMPTS queda FAILED para el operador. Cada efecto es idempotente: repetir un evento no cambia nada.
//  - El orden de llegada no importa: lo que decide es el estado del pedido. Un pedido cerrado (REFUNDED, REVOKED, EXPIRED) no se reabre
//    con un «pagado» tardío; una disputa vieja no pisa una más nueva (dispute_seen_at).
// Un solo proceso Cloud (ADR-0004): la pasada periódica y el empujón tras recibir nunca corren dos a la vez (cola en memoria).

const { recordError } = require('../error-log');
const { PaymentError } = require('./payment-error');
const { DELIVERY_ATTEMPTS, NotReady, createPayments } = require('./payments');
const { DeliveryError } = require('./delivery');

const MAX_ATTEMPTS = 12;
const SLOW_RETRY_MS = 3_600_000; // agotados los intentos, lo que aún puede arreglarse solo se sigue probando cada hora…
const SLOW_RETRY_DAYS = 4; // …durante estos días (más de lo que Stripe reintenta un aviso)
const retryDelayMs = (attempts) => Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));

const codeOf = (error) => String(error instanceof PaymentError ? `${error.provider}_${error.code}` : (error && error.code) || 'UNEXPECTED').toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 128);

// sources: { id de proveedor: { read(petición) → { id, type, account?, payload, handled }, effects: { tipo: (payload) → 'PROCESSED' | 'IGNORED' } } },
// o null si está apagado. Los tipos de aviso de dos proveedores no se pisan (en Stripe, minúsculas; en PayPal, mayúsculas).
function createStoreWebhooks({ store, delivery, sources } = {}) {
  if (!store || !store.parts || !delivery) throw new Error('createStoreWebhooks requires the store and its delivery');
  const { pool, log } = store.parts;
  const effects = Object.assign({}, ...Object.values(sources).map((source) => source?.effects));
  const pay = createPayments({ store, delivery });

  // ---------- recibir ----------
  // handled: false → se anota sin su contenido y no hace nada.
  async function save({ id, type, account = null, payload, handled }) {
    const inserted = await pool.query(`INSERT INTO store_webhook_events(event_id, event_type, account_id, payload, state, processed_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, CASE WHEN $5 = 'IGNORED' THEN now() END) ON CONFLICT (event_id) DO NOTHING`,
    [id, type, typeof account === 'string' ? account.slice(0, 80) : null, JSON.stringify(handled ? payload : {}), handled ? 'RECEIVED' : 'IGNORED']);
    return { eventId: id, duplicate: inserted.rowCount === 0, handled };
  }
  const accepts = (provider) => Boolean(sources[provider]);
  // request: { rawBody, headers, originKey }
  const receive = async (provider, request) => save(await sources[provider].read(request));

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
      const effect = effects[ev.event_type];
      if (!effect) throw new NotReady('PROVIDER_OFF'); // un aviso que esperaba cuando se apagó su proveedor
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

  return Object.freeze({ accepts, receive, processOnce, drain });
}

module.exports = { createStoreWebhooks };
