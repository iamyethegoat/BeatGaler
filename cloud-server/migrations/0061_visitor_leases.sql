BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 3 · visitor leases (ADR-0005). Additive and inert while BEATGALER_DOORS_ENABLED is off. A visitor without an account who opens a
-- pack or link leases a read-only VISITOR bot: its user_id is 'vs-' plus the first 32 hex of the visitor hash (no visitors table), with the
-- door it came through and the hash of its origin, for the caps and to attribute what a bot does in the drawers.
ALTER TABLE direct_session_leases
  ADD COLUMN principal text NOT NULL DEFAULT 'USER' CHECK (principal IN ('USER', 'VISITOR')),
  ADD COLUMN door_id text CHECK (door_id ~ '^door-[0-9a-f-]{36}$'),
  ADD COLUMN origin_hash text CHECK (origin_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT direct_session_leases_visitor_check CHECK ((principal = 'VISITOR') = (door_id IS NOT NULL) AND (principal = 'VISITOR') = (origin_hash IS NOT NULL));
CREATE INDEX direct_session_leases_visitor_live_idx ON direct_session_leases(door_id, origin_hash, expires_at)
  WHERE principal = 'VISITOR' AND status IN ('RESERVED', 'ACTIVE');

-- SQLSTATE BGN04: an account leases only TRANSPORT bots and a visitor only VISITOR bots. A visitor's temporary key could post with a
-- transport bot; a VISITOR bot only reads. A missing bot is left to the foreign key.
CREATE FUNCTION direct_session_lease_role_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r text;
BEGIN
  SELECT role INTO r FROM transport_bots WHERE id = NEW.bot_id;
  IF FOUND AND r <> (CASE NEW.principal WHEN 'VISITOR' THEN 'VISITOR' ELSE 'TRANSPORT' END) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % lease cannot use a % bot', NEW.principal, r USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER direct_session_leases_role BEFORE INSERT OR UPDATE OF bot_id, principal ON direct_session_leases
  FOR EACH ROW EXECUTE FUNCTION direct_session_lease_role_guard();

COMMIT;
