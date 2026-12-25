'use strict';
// La fila de un productor que vende (store_sellers).

const SELLER_SQL = `SELECT user_id, provider, provider_account_id, country, legal_name, charges_enabled, payouts_enabled, details_submitted, disconnected_at,
    terms_version, signed_at, closed_at, (SELECT p.handle FROM catalog_public_profiles p WHERE p.user_id = store_sellers.user_id) AS handle
  FROM store_sellers WHERE user_id = $1`;

// Los hechos de una cuenta conectada (leídos de Stripe) → store_sellers. Una cuenta que vuelve a operar deja de estar desconectada.
function applyAccountFacts(queryable, facts) {
  return queryable.query(`UPDATE store_sellers SET charges_enabled = $2, payouts_enabled = $3, details_submitted = $4, updated_at = now(),
      disconnected_at = CASE WHEN $2 THEN NULL ELSE disconnected_at END
    WHERE provider_account_id = $1`, [facts.id, facts.chargesEnabled, facts.payoutsEnabled, facts.detailsSubmitted]);
}

module.exports = { SELLER_SQL, applyAccountFacts };
