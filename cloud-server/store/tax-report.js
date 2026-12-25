'use strict';
// Operador, solo lectura: el impuesto cobrado en un trimestre natural (UTC), por país y tasa, para las declaraciones. Importes en centavos de US$: la
// ventanilla de la UE se declara en euros y el Reino Unido en libras, al cambio que pide cada una. Da igual con quién se pagó.
//  - sales: ventas cobradas en ese trimestre, también las que se devolvieron después.
//  - refunds: impuesto devuelto en ese trimestre, con el trimestre de su venta (una devolución corrige el periodo de la venta).
// → { from, to, currency, sales: [{ country, rateBps, orders, baseMinor, taxMinor }], refunds: [{ …, soldIn: '2026-Q4' }] }
async function taxByQuarter(pool, { year, quarter } = {}) {
  if (!Number.isInteger(year) || year < 2026 || year > 2100 || ![1, 2, 3, 4].includes(quarter)) {
    throw new TypeError('taxByQuarter needs a year and a quarter (1 to 4)');
  }
  const range = [new Date(Date.UTC(year, quarter * 3 - 3, 1)), new Date(Date.UTC(year, quarter * 3, 1))];
  const total = (when, more = '') => pool.query(`SELECT country, rate_bps AS "rateBps", count(*)::int AS orders,
      sum(base_minor)::float8 AS "baseMinor", sum(tax_minor)::float8 AS "taxMinor"${more}
    FROM store_order_taxes WHERE ${when} >= $1::timestamptz AND ${when} < $2::timestamptz
    GROUP BY country, rate_bps${more ? ', "soldIn"' : ''} ORDER BY country, rate_bps${more ? ', "soldIn"' : ''}`, range);
  const sales = (await total('collected_at')).rows;
  const refunds = (await total('refunded_at', `, to_char(collected_at AT TIME ZONE 'UTC', 'YYYY-"Q"Q') AS "soldIn"`)).rows;
  return { from: range[0].toISOString(), to: range[1].toISOString(), currency: 'usd', sales, refunds };
}

/** Pagos con impuesto que la pasada periódica no consigue terminar (varios intentos ya), cuya licencia quedó en una cuenta de Stripe
 * sin acceso, o cuyo impuesto nos quitó PayPal: alguien tiene que mirarlos en su proveedor. */
async function unfinishedTaxes(pool) {
  const r = await pool.query(`SELECT order_id AS "orderId", provider, state, problem, tries, last_error_code AS error,
      license_payment_id AS "licensePayment", tax_payment_id AS "taxPayment", next_attempt_at AS "nextAttemptAt"
    FROM store_order_taxes WHERE (settled_at IS NULL AND tries >= 3) OR (state = 'COLLECTED' AND problem = 'TAX_REVERSED')
      OR (state = 'CLOSED' AND problem = 'LICENSE_UNREACHABLE') ORDER BY created_at LIMIT 100`);
  return r.rows;
}

module.exports = { taxByQuarter, unfinishedTaxes };
