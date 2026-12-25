'use strict';
// El impuesto de los pedidos que se pagan con PayPal. La orden lleva dos unidades con una sola aprobación: la licencia, que cobra el
// productor, y el impuesto, que cobra la plataforma (paypal.js). Aquí se sigue la segunda, SIEMPRE después de mirar la primera
// (paypal-orders.js, `advance`), y solo se escribe en store_order_taxes.
//  - Cada parte tiene su captura y su estado: cobrado es COLLECTED cuando las dos lo están. La orden puede decir COMPLETED con una pendiente.
//  - La parte del productor no la podemos devolver (PayPal lo prohíbe). La nuestra sí: vuelve sola en cuanto la licencia se devuelve, se pierde en
//    una disputa o no llega a cobrarse.
//  - Licencia cobrada y entregada con el impuesto rechazado: no se puede deshacer. Queda abierto (TAX_NOT_CHARGED) para el operador.

const crypto = require('crypto');
const { recordEvent } = require('./order-record');
const { isCharged, mainCapture } = require('./paypal');
const { createTaxRows } = require('./tax-payment');

const HOUR = 3_600_000;
const LEASE_MS = 120_000;
const PASS_BATCH = 25;
const retryDelayMs = (tries) => Math.min(24 * HOUR, 60_000 * 2 ** Math.min(tries, 12));

function createPaypalTaxes({ store, api }) {
  const { pool, now, log } = store.parts;
  const rows = createTaxRows({ pool, provider: 'PAYPAL' });
  const at = (delay = 0) => new Date(new Date(now()).getTime() + delay);

  // ¿Queda algo por hacer con el impuesto de ese pedido?
  const unfinished = async (orderId) => { const row = await rows.read(orderId); return row !== null && row.settled_at === null; };

  // Antes de cobrar: ¿la orden lleva el impuesto del pedido, ni más ni menos?
  async function matches(orderId, order) {
    const row = await rows.read(orderId);
    return row ? order.tax?.amountMinor === row.tax_minor && order.tax.currency === 'usd' : order.tax === null;
  }

  // El paso siguiente, con el pedido ya al día. order: orderFacts, o null si PayPal no la enseña. → [lo que se guarda, el evento]
  async function next(row, order) {
    const tax = mainCapture(order?.tax?.captures || []);
    const license = mainCapture(order?.captures || []);
    const paymentId = row.tax_payment_id || (tax && tax.id);
    const over = !['PENDING', 'PAID', 'DISPUTED'].includes(row.order_status);
    // La licencia ya no está pagada. Con su devolución aún pendiente del productor, sí lo está: el comprador no tiene que recuperar solo una parte.
    const undone = row.state === 'BACK' || (over && row.order_refund !== 'PENDING')
      || (license !== null && !isCharged(license) && license.status !== 'PENDING');
    if (undone) {
      if (!row.collected_at && !isCharged(tax)) {
        // se devuelve en cuanto entre
        if (tax?.status === 'PENDING' || (!tax && paymentId)) return [{ state: 'BACK', tax_payment_id: paymentId, next_attempt_at: at(HOUR) }];
        return over ? [{ state: 'CLOSED', settled_at: at() }] : [{ next_attempt_at: at(HOUR) }];
      }
      const refund = await api.refundCapture({ id: paymentId, orderId: row.order_id });
      const back = { tax_payment_id: paymentId, tax_refund_id: refund, settled_at: at(), last_error_code: null };
      return [row.collected_at ? { ...back, state: 'REFUNDED', refunded_at: at() } : { ...back, state: 'CLOSED' }, 'TAX_REFUNDED'];
    }
    if (!isCharged(license)) return [{ next_attempt_at: at(HOUR), ...(tax && { state: 'FORWARD', tax_payment_id: paymentId }) }];
    if (isCharged(tax)) {
      return [{
        state: 'COLLECTED', collected_at: at(), license_payment_id: license.id, tax_payment_id: tax.id,
        problem: null, settled_at: at(), tries: 0, last_error_code: null,
      }, 'TAX_COLLECTED'];
    }
    if (tax?.status === 'PENDING') return [{ state: 'FORWARD', license_payment_id: license.id, tax_payment_id: tax.id, next_attempt_at: at(HOUR) }];
    return [{
      state: 'FORWARD', license_payment_id: license.id, problem: 'TAX_NOT_CHARGED', tries: row.tries + 1, next_attempt_at: at(retryDelayMs(row.tries)),
    }];
  }

  // Sin impuesto, ya terminado o en manos de otro: nada. Un fallo no detiene al pedido: se apunta y lo repite la pasada.
  async function follow(orderId, order) {
    const token = crypto.randomUUID();
    const row = await rows.take(orderId, { token, now: at(), until: at(LEASE_MS) });
    if (!row) return;
    const save = (patch, event = null) => rows.save(row, patch, { token, until: at(LEASE_MS), event });
    try {
      await save(...await next(row, order));
    } catch (error) {
      const code = String((error && error.code) || 'UNEXPECTED').toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 100);
      log(`[store] tax of paypal order ${orderId} is stuck at ${row.state} code=${code}`);
      await save({ tries: row.tries + 1, last_error_code: `PAYPAL_${code}`, next_attempt_at: at(retryDelayMs(row.tries)) });
    } finally { await rows.release(orderId, token); }
  }

  // PayPal nos quitó el impuesto (contracargo, o una disputa sobre esa parte). La licencia sigue: lo mira el operador.
  async function lost(orderId, reason) {
    const noted = await pool.query(
      "UPDATE store_order_taxes SET problem = 'TAX_REVERSED' WHERE order_id = $1 AND state = 'COLLECTED' AND problem IS NULL",
      [orderId],
    );
    if (!noted.rowCount) return;
    await recordEvent(pool, orderId, 'TAX_REVERSED', { detail: { reason } });
    log(`[store] paypal took back the tax of order ${orderId}`);
  }

  const due = () => rows.due({ now: at(), limit: PASS_BATCH });
  return Object.freeze({ unfinished, matches, follow, lost, due });
}

module.exports = { createPaypalTaxes };
