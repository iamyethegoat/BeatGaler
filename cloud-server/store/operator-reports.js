'use strict';
// Lo que el operador consulta de la tienda, solo lectura (moderation-cli, stuck-work).

// Operador, solo lectura: lo vendido en los últimos 12 meses (pedidos vivos) por país del comprador y, en EE. UU., por estado. El país es
// el de facturación que recogió Stripe y, si falta, el declarado. → [{ country, region, orders, amountMinor }]
async function salesByCountry(pool) {
  return (await pool.query(`SELECT coalesce(billing_country, buyer_country) AS country,
      CASE WHEN coalesce(billing_country, buyer_country) = 'US' THEN coalesce(billing_region, '') ELSE '' END AS region,
      count(*)::int AS orders, sum(amount_minor)::int AS "amountMinor"
    FROM store_orders WHERE status IN ('PAID', 'DISPUTED') AND paid_at > now() - interval '12 months' GROUP BY 1, 2 ORDER BY 4 DESC, 1, 2`)).rows;
}

// Lo que el operador tiene que mirar (solo lectura): avisos que no se pudieron aplicar, devoluciones sin terminar (las de PayPal solo las
// puede hacer el productor) y cobros de PayPal que llevan más de un día sin resolverse o que no coinciden con su pedido.
async function storeIssues(pool) {
  const failedEvents = (await pool.query(`SELECT event_id AS "eventId", event_type AS type, account_id AS account, attempts,
      last_error_code AS code, received_at AS "receivedAt"
    FROM store_webhook_events WHERE state = 'FAILED' ORDER BY received_at DESC LIMIT 200`)).rows;
  const pendingRefunds = (await pool.query(`SELECT order_id::text AS "orderId", provider, status, amount_minor AS "amountMinor",
      seller_account_id AS account, provider_payment_id AS payment, paid_at AS "paidAt"
    FROM store_orders WHERE refund_state = 'PENDING' ORDER BY paid_at DESC NULLS LAST LIMIT 200`)).rows;
  const openCaptures = (await pool.query(`SELECT order_id::text AS "orderId", capture_state AS state, amount_minor AS "amountMinor",
      seller_account_id AS account, provider_session_id AS session, provider_payment_id AS payment, created_at AS "createdAt"
    FROM store_orders WHERE status = 'PENDING'
      AND (capture_state = 'MISMATCH' OR (capture_state IS NOT NULL AND created_at < now() - interval '1 day')) ORDER BY created_at LIMIT 200`)).rows;
  return { failedEvents, pendingRefunds, openCaptures };
}

module.exports = { salesByCountry, storeIssues };
