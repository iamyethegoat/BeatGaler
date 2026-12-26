BEGIN;
SET LOCAL lock_timeout = '5s';

-- The names a profile had keep leading to it: its invite link and its page were already shared with them. A name is still free the moment
-- it is left (0070, D8): whoever takes it owns it, and only a name nobody has now is looked up here.
CREATE TABLE catalog_past_handles (
  handle text PRIMARY KEY,
  user_id text NOT NULL REFERENCES catalog_public_profiles(user_id) ON DELETE CASCADE,
  left_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalog_past_handles_user ON catalog_past_handles(user_id);

CREATE FUNCTION catalog_keep_past_handle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO catalog_past_handles(handle, user_id) VALUES (OLD.handle, OLD.user_id)
    ON CONFLICT (handle) DO UPDATE SET user_id = EXCLUDED.user_id, left_at = now();
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_public_profiles_past_handle AFTER UPDATE OF handle ON catalog_public_profiles FOR EACH ROW
  WHEN (OLD.handle <> NEW.handle) EXECUTE FUNCTION catalog_keep_past_handle();

-- Whose profile a name leads to: who has it now or, if nobody does, who had it last.
CREATE FUNCTION catalog_handle_owner(wanted text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT user_id FROM catalog_public_profiles WHERE handle = wanted), (SELECT user_id FROM catalog_past_handles WHERE handle = wanted))
$$;

-- Names left before today: the one the account was given when it joined («producer#1234» was @producer1234).
INSERT INTO catalog_past_handles(handle, user_id, left_at)
  SELECT replace(lower(u.username), '#', ''), p.user_id, p.handle_changed_at FROM catalog_public_profiles p JOIN users u ON u.id = p.user_id
    WHERE p.handle_changed_at IS NOT NULL AND u.username ~ '#[0-9]{4}$' AND replace(lower(u.username), '#', '') <> p.handle
  ON CONFLICT (handle) DO NOTHING;

COMMIT;
