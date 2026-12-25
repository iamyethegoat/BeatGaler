'use strict';
// La fila de un productor que vende (store_sellers).

const SELLER_SQL = `SELECT user_id, provider, provider_account_id, country, legal_name, charges_enabled, payouts_enabled, details_submitted, disconnected_at,
    terms_version, signed_at, closed_at, (SELECT p.handle FROM catalog_public_profiles p WHERE p.user_id = store_sellers.user_id) AS handle
  FROM store_sellers WHERE user_id = $1`;

const readSeller = async (queryable, userId) => (await queryable.query(SELLER_SQL, [userId])).rows[0] || null;

// La firma de las condiciones: { version, sha256, at, ip, ua }.
const signed = (s) => [s.version, s.sha256, s.at, s.ip, s.ua];

// Un productor nuevo con su cuenta. ready: ya puede cobrar. Si ya había fila (dos altas a la vez) se queda la primera.
function insertSeller(queryable, { userId, provider, account, country, name, ready = false, signature }) {
  return queryable.query(`INSERT INTO store_sellers(user_id, provider, provider_account_id, country, legal_name,
      charges_enabled, payouts_enabled, details_submitted, terms_version, terms_sha256, signed_at, signed_ip, signed_ua)
    VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $7, $8, $9::timestamptz, $10, $11) ON CONFLICT (user_id) DO NOTHING`,
  [userId, provider, account, country, name, ready, ...signed(signature)]);
}

function signSeller(queryable, { userId, name, signature }) {
  return queryable.query(`UPDATE store_sellers SET legal_name = $2, terms_version = $3, terms_sha256 = $4, signed_at = $5::timestamptz, signed_ip = $6,
      signed_ua = $7, closed_at = NULL, updated_at = now()
    WHERE user_id = $1`, [userId, name, ...signed(signature)]);
}

// Los hechos de una cuenta conectada (leídos de Stripe) → store_sellers. Una cuenta que vuelve a operar deja de estar desconectada.
function applyAccountFacts(queryable, facts) {
  return queryable.query(`UPDATE store_sellers SET charges_enabled = $2, payouts_enabled = $3, details_submitted = $4, updated_at = now(),
      disconnected_at = CASE WHEN $2 THEN NULL ELSE disconnected_at END
    WHERE provider_account_id = $1`, [facts.id, facts.chargesEnabled, facts.payoutsEnabled, facts.detailsSubmitted]);
}

module.exports = { SELLER_SQL, readSeller, insertSeller, signSeller, applyAccountFacts };
