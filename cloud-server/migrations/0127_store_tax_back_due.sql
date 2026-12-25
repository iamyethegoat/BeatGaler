BEGIN;
SET LOCAL lock_timeout = '5s';

-- The tax of a license whose money went back (0125) is ready at once. The periodic pass compares next_attempt_at with the clock of the server,
-- not with the one of the database: now() left it for the next pass whenever the database was a few milliseconds ahead.
CREATE OR REPLACE FUNCTION store_tax_follow_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE store_order_taxes SET state = 'BACK', problem = 'LICENSE_REFUNDED', settled_at = NULL, tries = 0, next_attempt_at = 'epoch'
    WHERE order_id = NEW.order_id AND state = 'COLLECTED';
  RETURN NULL;
END $$;

COMMIT;
