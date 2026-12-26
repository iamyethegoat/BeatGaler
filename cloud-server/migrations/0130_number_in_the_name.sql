BEGIN;
SET LOCAL lock_timeout = '5s';

-- The account's number is its identifier for life (owner, 26-dic): it starts at 0, and it is what follows the name in the @ («goat7») and in
-- the account name («goat#7»), instead of 4 digits of their own. An @ that is an X username has no number.
UPDATE users SET member_number = -member_number WHERE member_number IS NOT NULL; -- in two steps: every number stays unique on the way
UPDATE users SET member_number = -member_number - 1 WHERE member_number IS NOT NULL;
ALTER SEQUENCE users_member_number_seq MINVALUE 0 START 0;
SELECT setval('users_member_number_seq', COALESCE(max(member_number), -1) + 1, false) FROM users;

-- Whoever writes an account name with «#…» gets the account's number there: the code that makes names never has to know it.
CREATE OR REPLACE FUNCTION users_give_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.member_number IS NULL AND (TG_OP = 'INSERT' OR OLD.provisional_id IS NOT NULL) THEN
    NEW.member_number := nextval('users_member_number_seq');
  END IF;
  IF NEW.member_number IS NOT NULL THEN -- an account closed before there were numbers has none
    NEW.username := regexp_replace(NEW.username, '#[0-9]+$', '#' || NEW.member_number);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER users_give_number ON users;
CREATE TRIGGER users_give_number BEFORE INSERT OR UPDATE OF provisional_id, username ON users FOR EACH ROW
  WHEN (NEW.provisional_id IS NULL) EXECUTE FUNCTION users_give_number();
UPDATE users SET username = username WHERE provisional_id IS NULL AND member_number IS NOT NULL AND username ~ '#[0-9]+$';

-- The @ of today, from «goat1234» to «goat7»; the old one keeps leading to its profile (0129). A name never ends in a digit, so an @ says
-- whose number it is. One that is already taken stays as it was.
UPDATE catalog_public_profiles p SET handle = n.handle, version = p.version + 1, updated_at = now()
  FROM (SELECT q.user_id, CASE WHEN length(q.name) < 2 THEN 'user' ELSE q.name END || q.member_number AS handle
    FROM (SELECT p.user_id, u.member_number, rtrim(p.handle, '0123456789') AS name FROM catalog_public_profiles p JOIN users u ON u.id = p.user_id
      WHERE u.member_number IS NOT NULL AND p.handle ~ '[0-9]{4}$' AND NOT (u.username_source = 'x' AND lower(u.username) = p.handle)) q) n
  WHERE n.user_id = p.user_id AND length(n.handle) <= 20 AND n.handle <> p.handle
    AND NOT EXISTS (SELECT 1 FROM catalog_public_profiles o WHERE o.handle = n.handle)
    AND NOT EXISTS (SELECT 1 FROM users o WHERE lower(o.username) = n.handle AND o.id <> n.user_id);

COMMIT;
