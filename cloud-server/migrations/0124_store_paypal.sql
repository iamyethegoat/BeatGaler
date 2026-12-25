BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 7 · PayPal as the second payment provider of the store (docs/plans/tienda/CONTRATO.md §13). Additive: every row that exists is
-- STRIPE and behaves as before. A producer has one provider, given by their country; their orders keep it for ever.
ALTER TABLE store_sellers ADD COLUMN provider text NOT NULL DEFAULT 'STRIPE' CHECK (provider IN ('STRIPE', 'PAYPAL'));
ALTER TABLE store_sellers DROP CONSTRAINT store_sellers_provider_account_id_check;
ALTER TABLE store_sellers ADD CONSTRAINT store_sellers_provider_account_id_check CHECK (
  (provider = 'STRIPE' AND provider_account_id ~ '^acct_[A-Za-z0-9]{1,64}$') OR (provider = 'PAYPAL' AND provider_account_id ~ '^[2-9A-HJ-NP-Z]{13}$'));
-- One payment account, one open store. A closed one (the account was deleted) lets its PayPal be connected again.
ALTER TABLE store_sellers DROP CONSTRAINT store_sellers_provider_account_id_key;
CREATE UNIQUE INDEX store_sellers_provider_account_id_key ON store_sellers(provider_account_id) WHERE closed_at IS NULL;

ALTER TABLE store_orders ADD COLUMN provider text NOT NULL DEFAULT 'STRIPE' CHECK (provider IN ('STRIPE', 'PAYPAL'));
-- PayPal only: approving doesn't charge, our server does. CAPTURING: its files are frozen and the charge was, or is about to be, asked
-- for. REVIEW: PayPal is still deciding. MISMATCH: it charged something else; nothing is delivered and the operator looks at it.
ALTER TABLE store_orders ADD COLUMN capture_state text CHECK (capture_state IN ('CAPTURING', 'REVIEW', 'MISMATCH'));
-- PayPal only: when the periodic pass reads the order again in PayPal; NULL = never.
ALTER TABLE store_orders ADD COLUMN check_at timestamptz;
CREATE INDEX store_orders_check_idx ON store_orders(check_at) WHERE check_at IS NOT NULL;

-- PayPal's event ids have hyphens (WH-…).
ALTER TABLE store_webhook_events DROP CONSTRAINT store_webhook_events_event_id_check;
ALTER TABLE store_webhook_events ADD CONSTRAINT store_webhook_events_event_id_check CHECK (event_id ~ '^[A-Za-z0-9_-]{1,255}$');

-- "Connect PayPal", between leaving for PayPal and coming back: the producer's signature and the 1 USD order they approve there so that
-- PayPal says who they are. Single use. It is NEVER charged: it is not an order of the store and nothing that charges reads this table.
CREATE TABLE store_paypal_connects (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  paypal_order_id text NOT NULL CHECK (paypal_order_id ~ '^[A-Z0-9]{1,36}$'),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 2 AND 120),
  terms_version text NOT NULL CHECK (terms_version ~ '^v[0-9]{1,4}$'),
  terms_sha256 text NOT NULL CHECK (terms_sha256 ~ '^[0-9a-f]{64}$'),
  signed_at timestamptz NOT NULL,
  signed_ip text CHECK (char_length(signed_ip) <= 64),
  signed_ua text CHECK (char_length(signed_ua) <= 512),
  expires_at timestamptz NOT NULL
);

-- Same as 0120, plus the provider.
CREATE OR REPLACE FUNCTION store_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.order_id <> OLD.order_id OR NEW.seller_user_id <> OLD.seller_user_id OR NEW.seller_account_id <> OLD.seller_account_id OR NEW.provider <> OLD.provider
    OR NEW.beat_id <> OLD.beat_id OR NEW.tier <> OLD.tier OR NEW.files <> OLD.files OR NEW.amount_minor <> OLD.amount_minor
    OR NEW.fee_minor <> OLD.fee_minor OR NEW.terms_sha256 <> OLD.terms_sha256 OR NEW.terms_text <> OLD.terms_text
    OR NEW.license_json <> OLD.license_json OR NEW.accepted_at <> OLD.accepted_at OR NEW.buyer_country <> OLD.buyer_country OR NEW.token_hash <> OLD.token_hash
    OR (OLD.buyer_user_id IS NOT NULL AND NEW.buyer_user_id IS DISTINCT FROM OLD.buyer_user_id) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: what an order sold, its price and its contract never change' USING ERRCODE = 'BGN04';
  END IF;
  -- REFUNDED, REVOKED and EXPIRED are final. A late "paid" never reopens them.
  IF OLD.status IN ('REFUNDED', 'REVOKED', 'EXPIRED') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a closed order never reopens' USING ERRCODE = 'BGN04';
  END IF;
  RETURN NEW;
END $$;

-- Same as 0123, plus the PayPal trip; an order PayPal is being asked to charge, or is reviewing, is left to end on its own (its files are
-- already frozen): closing it here could keep the buyer's money without a delivery.
CREATE OR REPLACE FUNCTION store_close_seller(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE store_sellers SET closed_at = coalesce(closed_at, now()), charges_enabled = false, payouts_enabled = false, updated_at = now()
    WHERE user_id = p_user;
  DELETE FROM store_listings WHERE owner_user_id = p_user;
  DELETE FROM store_beat_samples WHERE owner_user_id = p_user;
  DELETE FROM store_paypal_connects WHERE user_id = p_user;
  WITH closed AS (UPDATE store_orders SET status = 'EXPIRED', closed_at = now() WHERE seller_user_id = p_user AND status = 'PENDING' AND capture_state IS NULL
      RETURNING order_id),
    freed AS (DELETE FROM store_exclusive_holds h USING closed c WHERE h.order_id = c.order_id AND h.expires_at IS NOT NULL)
  INSERT INTO store_order_events(order_id, kind, detail_json) SELECT order_id, 'EXPIRED', '{"reason":"SELLER_CLOSED"}' FROM closed;
END $$;

COMMIT;
