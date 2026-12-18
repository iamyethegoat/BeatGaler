BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 4 · public profiles (owner decisions of 16-dic: D8, D11). Additive.
-- Every account has one profile, created lazily by the catalog; outsiders only see it when it holds something public (D11).
-- The @ lives here, not in users.username (that one can carry '#' and X reassigns it). There is no handle history: a change frees the old
-- @ at once (D8, no hold) and handle_changed_at drives the 30-day cooldown. The real @ comes only from X; any other ends in 4 digits. That
-- rule, the reserved words and the check against other users' usernames live in code (handle-rules.js, profiles.js), under the
-- identity lock. Suspending a profile is a moderation hold (0072), so there is no state column.
CREATE TABLE catalog_public_profiles (
  user_id text PRIMARY KEY REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  profile_id text NOT NULL UNIQUE CHECK (profile_id ~ '^pf-[0-9a-f-]{36}$'), -- opaque id for cursors and routes: never usr_
  handle text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$' AND handle !~ '\.\.'), -- 3-20, lower case
  line text NOT NULL DEFAULT '' CHECK (char_length(line) <= 80 AND line !~ '[[:cntrl:]]'),
  colors text NOT NULL DEFAULT '' CHECK (colors ~ '^(#[0-9a-f]{6}(,#[0-9a-f]{6})?)?$'),
  profile_door_id text NOT NULL,
  handle_changed_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, profile_door_id) REFERENCES access_doors(owner_user_id, door_id)
);

-- SQLSTATE BGN04 = CATALOG_NATIVE_RULE (409): the profile's door is the owner's PROFILE door, OPEN and LISTEN_DOWNLOAD.
-- PROFILE never overrides the download switch of a public beat.
CREATE FUNCTION catalog_public_profile_door_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM access_doors d WHERE d.owner_user_id = NEW.user_id AND d.door_id = NEW.profile_door_id
      AND d.kind = 'PROFILE' AND d.mode = 'OPEN' AND d.rights = 'LISTEN_DOWNLOAD') THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a profile needs its own OPEN LISTEN_DOWNLOAD PROFILE door' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER catalog_public_profiles_door BEFORE INSERT OR UPDATE OF user_id, profile_door_id ON catalog_public_profiles
  FOR EACH ROW EXECUTE FUNCTION catalog_public_profile_door_guard();

-- Idempotent requests of the owner's commands that have no table of their own (profiles, folders, reports): same key and same content
-- give the stored result; a different content is 409 IDEMPOTENCY_MISMATCH. request_hash names the command, so keys never cross commands.
-- Keyed by account, not by library: whoever reports a beat may have no library.
CREATE TABLE catalog_requests (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result_json text NOT NULL CHECK (octet_length(result_json) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, idempotency_key)
);

COMMIT;
