BEGIN;
SET LOCAL lock_timeout = '5s';

-- Every account has a number, in the order it joined: the first one is #1. It is given once, when the account is complete (a sign-up that
-- never finishes takes none), never changes and is never given again. Accounts already closed take none.
ALTER TABLE users ADD COLUMN member_number integer UNIQUE;
UPDATE users u SET member_number = n.number
  FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS number FROM users
    WHERE provisional_id IS NULL AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = users.id)) n
  WHERE n.id = u.id;
CREATE SEQUENCE users_member_number_seq AS integer OWNED BY users.member_number;
SELECT setval('users_member_number_seq', COALESCE(max(member_number), 0) + 1, false) FROM users;

CREATE FUNCTION users_give_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.member_number := nextval('users_member_number_seq');
  RETURN NEW;
END $$;
CREATE TRIGGER users_give_number BEFORE INSERT OR UPDATE OF provisional_id ON users FOR EACH ROW
  WHEN (NEW.provisional_id IS NULL AND NEW.member_number IS NULL) EXECUTE FUNCTION users_give_number();

COMMIT;
