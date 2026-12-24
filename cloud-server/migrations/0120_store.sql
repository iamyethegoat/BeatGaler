BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 7 · beat store (docs/plans/tienda/CONTRATO.md). Additive and inert while BEATGALER_STORE_ENABLED is off: only cloud-server/store/
-- writes these tables. Each producer sells with their own Stripe account (direct charge): BeatGaler never holds money, cards or balances.
-- An order, its contract and its files do not depend on the seller: no foreign key to the seller's account, library or beat, so they
-- outlive all three.

-- One row per producer who started "Connect Stripe". The flags mirror the connected account (webhook account.updated).
CREATE TABLE store_sellers (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider_account_id text NOT NULL UNIQUE CHECK (provider_account_id ~ '^acct_[A-Za-z0-9]{1,64}$'),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 2 AND 120),
  charges_enabled boolean NOT NULL DEFAULT false,
  payouts_enabled boolean NOT NULL DEFAULT false,
  details_submitted boolean NOT NULL DEFAULT false,
  disconnected_at timestamptz,
  -- The producer's signature when turning on selling: which terms (store/licenses.js SELLER_TERMS), when, and from where.
  terms_version text NOT NULL CHECK (terms_version ~ '^v[0-9]{1,4}$'),
  terms_sha256 text NOT NULL CHECK (terms_sha256 ~ '^[0-9a-f]{64}$'),
  signed_at timestamptz NOT NULL,
  signed_ip text CHECK (char_length(signed_ip) <= 64),
  signed_ua text CHECK (char_length(signed_ua) <= 512),
  -- The account was deleted (store_close_seller, below): nothing sells any more.
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A row = this beat sells this license at this price (US cents). The five licenses are fixed in store/licenses.js.
CREATE TABLE store_listings (
  owner_user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  beat_id text NOT NULL CHECK (char_length(beat_id) BETWEEN 1 AND 256),
  tier text NOT NULL CHECK (tier IN ('BASIC', 'PREMIUM', 'TRACKOUT', 'UNLIMITED', 'EXCLUSIVE')),
  price_minor integer NOT NULL CHECK (price_minor BETWEEN 100 AND 1000000),
  include_project boolean NOT NULL DEFAULT false CHECK (NOT include_project OR tier = 'EXCLUSIVE'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, beat_id, tier)
);

-- The order: what was bought, from whom, for how much, and the contract frozen at checkout. Amount, license and files are set by the
-- server. The buyer's e-mail is stored encrypted (server keyring); the guest link is derived, only its hash is stored.
CREATE TABLE store_orders (
  order_id uuid PRIMARY KEY,
  seller_user_id text NOT NULL,
  seller_account_id text NOT NULL,
  beat_id text NOT NULL,
  beat_name text NOT NULL CHECK (char_length(beat_name) BETWEEN 1 AND 512),
  tier text NOT NULL CHECK (tier IN ('BASIC', 'PREMIUM', 'TRACKOUT', 'UNLIMITED', 'EXCLUSIVE')),
  files text[] NOT NULL CHECK (files <@ ARRAY['MP3', 'WAV', 'STEMS', 'PROJECT'] AND 'MP3' = ANY(files)),
  buyer_user_id text,
  buyer_email_enc text NOT NULL CHECK (octet_length(buyer_email_enc) <= 2048),
  buyer_legal_name text NOT NULL CHECK (char_length(buyer_legal_name) BETWEEN 2 AND 120),
  buyer_country text NOT NULL CHECK (buyer_country ~ '^[A-Z]{2}$'), -- declared by the buyer before paying
  -- What Stripe says after the payment: the billing address typed at checkout and the country that issued the card.
  billing_country text CHECK (billing_country ~ '^[A-Z]{2}$'),
  billing_region text CHECK (char_length(billing_region) <= 64),
  card_country text CHECK (card_country ~ '^[A-Z]{2}$'),
  amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 100 AND 1000000),
  fee_minor integer NOT NULL DEFAULT 0 CHECK (fee_minor BETWEEN 0 AND amount_minor),
  currency text NOT NULL DEFAULT 'usd' CHECK (currency = 'usd'),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'REFUNDED', 'DISPUTED', 'REVOKED', 'EXPIRED')),
  provider_session_id text UNIQUE,
  provider_payment_id text,
  terms_version text NOT NULL CHECK (terms_version ~ '^v[0-9]{1,4}$'),
  terms_sha256 text NOT NULL CHECK (terms_sha256 ~ '^[0-9a-f]{64}$'),
  terms_text text NOT NULL CHECK (octet_length(terms_text) <= 32768),
  license_json text NOT NULL CHECK (octet_length(license_json) <= 8192),
  accepted_at timestamptz NOT NULL,
  accept_ip text CHECK (char_length(accept_ip) <= 64),
  accept_ua text CHECK (char_length(accept_ua) <= 512),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_kek_version integer NOT NULL CHECK (token_kek_version > 0),
  -- The second payment of one exclusive is refunded by the server: PENDING until Stripe accepts the refund.
  refund_state text CHECK (refund_state IN ('PENDING', 'DONE')),
  -- Delivery: the frozen files (store_order_files) exist from delivered_at; source_* say what they were taken from.
  delivered_at timestamptz,
  source_version bigint,
  beat_meta_json text CHECK (octet_length(beat_meta_json) <= 16384),
  -- The buyer's copy in their own library, once claimed.
  copy_beat_id text,
  mail_sent_at timestamptz,
  -- The newest dispute event applied (Stripe's own time): an older one arriving late changes nothing.
  dispute_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  closed_at timestamptz,
  CHECK (status NOT IN ('PAID', 'DISPUTED') OR paid_at IS NOT NULL),
  CHECK (delivered_at IS NULL OR paid_at IS NOT NULL)
);
CREATE INDEX store_orders_seller_idx ON store_orders(seller_user_id, created_at DESC);
CREATE INDEX store_orders_buyer_idx ON store_orders(buyer_user_id, created_at DESC) WHERE buyer_user_id IS NOT NULL;
CREATE INDEX store_orders_payment_idx ON store_orders(provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE INDEX store_orders_pending_idx ON store_orders(created_at) WHERE status = 'PENDING';

CREATE FUNCTION store_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.order_id <> OLD.order_id OR NEW.seller_user_id <> OLD.seller_user_id OR NEW.seller_account_id <> OLD.seller_account_id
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
CREATE TRIGGER store_orders_guard BEFORE UPDATE ON store_orders FOR EACH ROW EXECUTE FUNCTION store_order_guard();
CREATE FUNCTION store_forbid_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CATALOG_CASCADE_FORBIDDEN: % rows are never deleted', TG_TABLE_NAME USING ERRCODE = 'BGC02';
END $$;
CREATE TRIGGER store_orders_no_delete BEFORE DELETE ON store_orders FOR EACH ROW EXECUTE FUNCTION store_forbid_delete();

-- At most one live exclusive per beat: reserved while its checkout is open (expires_at) or sold for good (expires_at NULL).
CREATE TABLE store_exclusive_holds (
  seller_user_id text NOT NULL,
  beat_id text NOT NULL,
  order_id uuid NOT NULL UNIQUE REFERENCES store_orders(order_id),
  expires_at timestamptz,
  PRIMARY KEY (seller_user_id, beat_id)
);

-- The files of a paid order, frozen at delivery: the same Telegram messages as the seller's files (no byte is copied), with their own
-- key hold (catalog_key_holds, holder 'order:<order_id>', reason PURCHASED). The guest link and the buyer's copy are served from here,
-- never from the seller's library.
CREATE TABLE store_order_files (
  order_id uuid NOT NULL REFERENCES store_orders(order_id),
  slot_key text NOT NULL CHECK (slot_key ~ '^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$'),
  role text NOT NULL,
  filename text,
  mime text,
  revision bigint NOT NULL,
  size_bytes bigint,
  declared_sha256 text,
  verified_sha256 text,
  key_id uuid NOT NULL,
  scheme text NOT NULL CHECK (scheme IN ('BGE1')),
  plain_sha256 text,
  -- The file of the buyer's copy that came from this row (claim); a refund retires it.
  copy_file_id text,
  PRIMARY KEY (order_id, slot_key)
);
CREATE TABLE store_order_parts (
  order_id uuid NOT NULL,
  slot_key text NOT NULL,
  part_index integer NOT NULL CHECK (part_index >= 0),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  plain_size bigint NOT NULL CHECK (plain_size > 0),
  declared_sha256 text,
  verified_sha256 text,
  verification_level text,
  checksum_sha256 text,
  chat_id text NOT NULL,
  message_id bigint NOT NULL,
  document_id text NOT NULL,
  sender_id text,
  topic_id bigint,
  PRIMARY KEY (order_id, slot_key, part_index),
  FOREIGN KEY (order_id, slot_key) REFERENCES store_order_files(order_id, slot_key)
);
-- The purge keeps a message a live order still reads (catalog/purge.js crossUserLiveRefs).
CREATE INDEX store_order_parts_message_idx ON store_order_parts(chat_id, message_id);

-- Proof of delivery for a dispute: every step of an order (checkout, payment, delivery, each file access, refund) with time, IP and browser.
CREATE TABLE store_order_events (
  event_seq bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES store_orders(order_id),
  kind text NOT NULL CHECK (kind ~ '^[A-Z][A-Z_]{0,39}$'),
  at timestamptz NOT NULL DEFAULT now(),
  ip text CHECK (char_length(ip) <= 64),
  ua text CHECK (char_length(ua) <= 512),
  detail_json text NOT NULL DEFAULT '{}' CHECK (octet_length(detail_json) <= 4096)
);
CREATE INDEX store_order_events_order_idx ON store_order_events(order_id, event_seq);
CREATE TRIGGER store_order_events_no_delete BEFORE DELETE ON store_order_events FOR EACH ROW EXECUTE FUNCTION store_forbid_delete();

-- Stripe Connect webhooks: received first (verified signature, one row per event id), processed later with a lease and retries.
-- Polar's inbox (billing_webhook_events) is tied to subscriptions and customers; this one only needs the event.
CREATE TABLE store_webhook_events (
  event_id text PRIMARY KEY CHECK (event_id ~ '^[A-Za-z0-9_]{1,255}$'),
  event_type text NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 160),
  account_id text,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'RECEIVED' CHECK (state IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error_code text CHECK (last_error_code ~ '^[A-Z0-9_:-]{1,128}$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX store_webhook_events_ready_idx ON store_webhook_events(next_attempt_at) WHERE state = 'RECEIVED';

-- A saved copy that was bought (or improved by a purchase) does not count against the plan's copy limit.
ALTER TABLE catalog_beat_copies ADD COLUMN purchase_order_id uuid;

-- Inbox notices of the store (social/notification-kinds.js keeps the same rows).
INSERT INTO social_notification_kinds(kind, retention_days, grouped, introduced_in) VALUES
  ('SALE', 90, false, '0120'),
  ('PURCHASE_READY', 90, false, '0120');

-- Copyright takedown: an ACTIVE hold on a beat already stops its sale (it is no longer public). The operator may also pause the
-- downloads of what was already bought, for as long as that hold is active (operator/moderation-cli.js "purchases").
ALTER TABLE moderation_holds ADD COLUMN pause_purchases boolean NOT NULL DEFAULT false;

-- Deleting an account ends its selling in the transaction that writes its tombstone (0117 account_close), so it all happens or none
-- does: the seller is closed, its prices go, and its unpaid orders are closed with their exclusive reservations. A payment that still
-- arrives for one of them finds the order EXPIRED and is refunded whole, with nothing delivered (store/webhooks.js). Paid orders, their
-- contracts and their files are not touched, and neither is anything the account bought. Idempotent; does nothing without a store.
-- store.checkout holds the seller's row (FOR SHARE) while it creates an order, so none appears after this.
CREATE FUNCTION store_close_seller(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE store_sellers SET closed_at = coalesce(closed_at, now()), charges_enabled = false, payouts_enabled = false, updated_at = now()
    WHERE user_id = p_user;
  DELETE FROM store_listings WHERE owner_user_id = p_user;
  WITH closed AS (UPDATE store_orders SET status = 'EXPIRED', closed_at = now() WHERE seller_user_id = p_user AND status = 'PENDING'
      RETURNING order_id),
    freed AS (DELETE FROM store_exclusive_holds h USING closed c WHERE h.order_id = c.order_id AND h.expires_at IS NOT NULL)
  INSERT INTO store_order_events(order_id, kind, detail_json) SELECT order_id, 'EXPIRED', '{"reason":"SELLER_CLOSED"}' FROM closed;
END $$;
-- 0117 stays as it is: its account_close becomes the base and the one deleteAccount calls adds the store.
ALTER FUNCTION account_close(text) RENAME TO account_close_base;
CREATE FUNCTION account_close(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM account_close_base(p_user);
  PERFORM store_close_seller(p_user);
END $$;

COMMIT;
