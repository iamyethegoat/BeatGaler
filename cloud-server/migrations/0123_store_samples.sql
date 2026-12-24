BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 7 · beats with samples that are not cleared yet (docs/plans/tienda/CONTRATO.md). A row = the producer declared them; no row = the
-- beat has none. The buyer sees it before paying and it goes in the contract. Orders keep their own frozen copy (license_json and
-- terms_text of store_orders), so changing or deleting a row never touches a past sale. It outlives taking the beat off sale.
CREATE TABLE store_beat_samples (
  owner_user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  beat_id text NOT NULL CHECK (char_length(beat_id) BETWEEN 1 AND 256),
  -- Which samples, in the producer's words, so the buyer knows what to clear. Optional.
  which text CHECK (char_length(which) BETWEEN 1 AND 200),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, beat_id)
);

-- Same as 0120, plus the declarations of the closed store.
CREATE OR REPLACE FUNCTION store_close_seller(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE store_sellers SET closed_at = coalesce(closed_at, now()), charges_enabled = false, payouts_enabled = false, updated_at = now()
    WHERE user_id = p_user;
  DELETE FROM store_listings WHERE owner_user_id = p_user;
  DELETE FROM store_beat_samples WHERE owner_user_id = p_user;
  WITH closed AS (UPDATE store_orders SET status = 'EXPIRED', closed_at = now() WHERE seller_user_id = p_user AND status = 'PENDING'
      RETURNING order_id),
    freed AS (DELETE FROM store_exclusive_holds h USING closed c WHERE h.order_id = c.order_id AND h.expires_at IS NOT NULL)
  INSERT INTO store_order_events(order_id, kind, detail_json) SELECT order_id, 'EXPIRED', '{"reason":"SELLER_CLOSED"}' FROM closed;
END $$;

COMMIT;
