BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 7 · sales to countries where the buyer pays a tax (VAT). Additive and inert: without a row here, an order works exactly as before.
-- The platform cannot take a fee from accounts in other countries, so such an order is paid with two charges: the license, in the producer's
-- account, and the tax, in the platform's. With Stripe, on one card; with PayPal, in one approval. This row freezes the tax and says how far the two charges have got. One per order, whoever
-- takes the money: store/tax-payment.js moves the ones paid with Stripe and store/paypal-tax.js follows the ones paid with PayPal; the quarterly summary (store/tax-report.js) reads them all.
-- Evidence of where the buyer is (kept with the order, which is never deleted): store_orders already has buyer_country (declared), card_country,
-- billing_country and accept_ip. In these orders the card's country is written, and compared with the declared one, BEFORE charging.
CREATE TABLE store_order_taxes (
  order_id uuid PRIMARY KEY REFERENCES store_orders(order_id),
  -- Frozen at checkout.
  provider text NOT NULL DEFAULT 'STRIPE' CHECK (provider IN ('STRIPE', 'PAYPAL')),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  tax_name text NOT NULL CHECK (char_length(tax_name) BETWEEN 1 AND 24),
  rate_bps integer NOT NULL CHECK (rate_bps BETWEEN 1 AND 5000),
  base_minor integer NOT NULL CHECK (base_minor > 0),
  tax_minor integer NOT NULL CHECK (tax_minor BETWEEN 1 AND base_minor),
  expires_at timestamptz NOT NULL, -- the buyer has until then to pay
  -- CARD: waiting for a card. FORWARD: charging. BACK: giving everything back. COLLECTED: the sale is made and its tax is in.
  -- CLOSED: nothing was charged. REFUNDED: the tax was in and went back.
  state text NOT NULL DEFAULT 'CARD' CHECK (state IN ('CARD', 'FORWARD', 'BACK', 'COLLECTED', 'CLOSED', 'REFUNDED')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0), -- one per card tried
  customer_id text CHECK (char_length(customer_id) <= 128), -- holds the card on the platform while paying; deleted at the end
  card_id text CHECK (char_length(card_id) <= 128),
  license_payment_id text CHECK (char_length(license_payment_id) <= 128),
  tax_payment_id text CHECK (char_length(tax_payment_id) <= 128),
  tax_refund_id text CHECK (char_length(tax_refund_id) <= 128), -- NULL with REFUNDED: it was already back when we got there
  problem text CHECK (problem ~ '^[A-Z][A-Z_]{0,39}$'), -- why the last card did not work, or why it was given back
  collected_at timestamptz, -- the tax
  refunded_at timestamptz,
  -- Unfinished work: NULL until nothing is left to do. next_attempt_at says when the periodic pass looks at it again.
  settled_at timestamptz,
  tries integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  next_attempt_at timestamptz NOT NULL,
  last_error_code text CHECK (last_error_code ~ '^[A-Z0-9_:-]{1,128}$'),
  lease_token uuid, -- who is working on it now
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state NOT IN ('COLLECTED', 'REFUNDED') OR (license_payment_id IS NOT NULL AND tax_payment_id IS NOT NULL AND collected_at IS NOT NULL)),
  CHECK ((state = 'REFUNDED') = (refunded_at IS NOT NULL)),
  CHECK (settled_at IS NULL OR state IN ('COLLECTED', 'CLOSED', 'REFUNDED'))
);
CREATE INDEX store_order_taxes_due_idx ON store_order_taxes(next_attempt_at) WHERE settled_at IS NULL;
CREATE INDEX store_order_taxes_payment_idx ON store_order_taxes(tax_payment_id) WHERE tax_payment_id IS NOT NULL;
CREATE INDEX store_order_taxes_collected_idx ON store_order_taxes(collected_at) WHERE collected_at IS NOT NULL;
CREATE INDEX store_order_taxes_refunded_idx ON store_order_taxes(refunded_at) WHERE refunded_at IS NOT NULL;

CREATE FUNCTION store_tax_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM store_orders o WHERE o.order_id = NEW.order_id AND o.amount_minor = NEW.base_minor AND o.buyer_country = NEW.country) THEN
      RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a tax is on the price and the country of its order' USING ERRCODE = 'BGN04';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.order_id <> OLD.order_id OR NEW.provider <> OLD.provider OR NEW.country <> OLD.country OR NEW.tax_name <> OLD.tax_name OR NEW.rate_bps <> OLD.rate_bps
    OR NEW.base_minor <> OLD.base_minor OR NEW.tax_minor <> OLD.tax_minor OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: the tax of an order never changes' USING ERRCODE = 'BGN04';
  END IF;
  -- Once both charges are in, the only way out is giving the tax back; CLOSED and REFUNDED are final.
  IF (OLD.collected_at IS NOT NULL AND (NEW.state NOT IN ('COLLECTED', 'BACK', 'REFUNDED') OR NEW.collected_at IS DISTINCT FROM OLD.collected_at
      OR NEW.license_payment_id <> OLD.license_payment_id OR NEW.tax_payment_id <> OLD.tax_payment_id))
    OR (OLD.state IN ('CLOSED', 'REFUNDED') AND NEW.state <> OLD.state) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a finished tax payment never reopens' USING ERRCODE = 'BGN04';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER store_order_taxes_guard BEFORE INSERT OR UPDATE ON store_order_taxes FOR EACH ROW EXECUTE FUNCTION store_tax_guard();
CREATE TRIGGER store_order_taxes_no_delete BEFORE DELETE ON store_order_taxes FOR EACH ROW EXECUTE FUNCTION store_forbid_delete();

-- A license whose money went back (refunded, lost in a dispute, not deliverable) takes its tax with it: whoever writes that on the order, in that
-- same transaction, leaves the tax ready to go back. Never before: a refund we asked for may still fail (refund_state PENDING), and the buyer would
-- keep one half of it. The periodic pass gives it back.
CREATE FUNCTION store_tax_follow_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE store_order_taxes SET state = 'BACK', problem = 'LICENSE_REFUNDED', settled_at = NULL, tries = 0, next_attempt_at = now()
    WHERE order_id = NEW.order_id AND state = 'COLLECTED';
  RETURN NULL;
END $$;
CREATE TRIGGER store_orders_tax_follow AFTER UPDATE OF status, refund_state ON store_orders FOR EACH ROW
  WHEN (NEW.refund_state = 'DONE' OR (NEW.refund_state IS NULL AND NEW.status IN ('REFUNDED', 'REVOKED'))) EXECUTE FUNCTION store_tax_follow_order();

COMMIT;
