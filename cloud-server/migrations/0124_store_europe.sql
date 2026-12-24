BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 7 · buyers in Europe (docs/plans/tienda/CONTRATO.md §13). Additive and inert while BEATGALER_STORE_EUROPE is empty. A producer who opens
-- Europe gets a second payment account for those buyers; everything else about selling (signature, country, closing) stays the same. The
-- order already says which account took its payment (seller_account_id).
ALTER TABLE store_sellers
  ADD COLUMN europe_account_id text UNIQUE CHECK (europe_account_id ~ '^biz_[A-Za-z0-9]{1,64}$'),
  -- What the provider last said of it: ACTION (the producer has something to do), CHECKING (under review), READY.
  ADD COLUMN europe_state text CHECK (europe_state IN ('ACTION', 'CHECKING', 'READY')),
  ADD CHECK ((europe_account_id IS NULL) = (europe_state IS NULL));

-- Those payment pages do not expire by themselves: the store looks for the ones it has to close.
CREATE INDEX store_orders_europe_idx ON store_orders(created_at) WHERE seller_account_id LIKE 'biz\_%' AND status IN ('PENDING', 'EXPIRED');

COMMIT;
