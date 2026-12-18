BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 2 · doors base (DISENO-OLA2 §1, §5; ADR-0005). Additive and inert while BEATGALER_DOORS_ENABLED is off.
-- One row per door kind. catalog/doors.js keeps the same rows in DOOR_KINDS and a test compares both: a new kind is an INSERT here
-- and a row there, never an ALTER. priority: the door `via` names when several qualify (lower first). scope: what the door covers.
-- restricted_only: only members pass. needs_token: usable only when reached by its token.
CREATE TABLE access_door_kinds (
  kind text PRIMARY KEY CHECK (kind ~ '^[A-Z][A-Z_]{0,31}$'),
  priority integer NOT NULL UNIQUE,
  download_overrides_beat boolean NOT NULL,
  scope text NOT NULL CHECK (scope IN ('ITEMS', 'PROFILE_PUBLIC')),
  restricted_only boolean NOT NULL,
  needs_token boolean NOT NULL,
  introduced_in text NOT NULL CHECK (introduced_in ~ '^[0-9]{4}$')
);
INSERT INTO access_door_kinds(kind, priority, download_overrides_beat, scope, restricted_only, needs_token, introduced_in) VALUES
  ('PURCHASE', 10, true, 'ITEMS', true, false, '0054'),
  ('COWORK', 20, true, 'ITEMS', true, false, '0054'),
  ('INBOX', 30, false, 'ITEMS', true, false, '0054'),
  ('PACK', 40, false, 'ITEMS', false, true, '0054'),
  ('LINK', 50, false, 'ITEMS', false, true, '0054'),
  ('PROFILE', 60, false, 'PROFILE_PUBLIC', false, false, '0054');

-- Sharing facts of a beat, independent of generations. privacy only decides PROFILE visibility.
CREATE TABLE catalog_beat_sharing (
  owner_user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  beat_id text NOT NULL CHECK (char_length(beat_id) BETWEEN 1 AND 256),
  privacy text NOT NULL DEFAULT 'PRIVATE' CHECK (privacy IN ('PRIVATE', 'PUBLIC')),
  downloadable boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, beat_id)
);

-- A door's scope comes from its kind. Only the hash of a LINK/PACK token is stored.
CREATE TABLE access_doors (
  owner_user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  door_id text NOT NULL CHECK (door_id ~ '^door-[0-9a-f-]{36}$'),
  kind text NOT NULL REFERENCES access_door_kinds(kind),
  mode text NOT NULL CHECK (mode IN ('OPEN', 'RESTRICTED')),
  rights text NOT NULL CHECK (rights IN ('LISTEN', 'LISTEN_DOWNLOAD')),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'REVOKED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  token_hash text UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  attrs_json text NOT NULL DEFAULT '{}' CHECK (octet_length(attrs_json) <= 8192),
  starts_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (owner_user_id, door_id),
  CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL))
);

-- SQLSTATE BGN04 = CATALOG_NATIVE_RULE (409): identity and kind are fixed, and the kind's rules hold on every write.
CREATE FUNCTION access_door_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k access_door_kinds%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.owner_user_id <> OLD.owner_user_id OR NEW.door_id <> OLD.door_id OR NEW.kind <> OLD.kind) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: door owner, id and kind are immutable' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || OLD.owner_user_id;
  END IF;
  SELECT * INTO k FROM access_door_kinds WHERE kind = NEW.kind; -- an unknown kind is left to the foreign key
  IF k.restricted_only AND NEW.mode <> 'RESTRICTED' THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % door is always RESTRICTED', NEW.kind USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  IF k.needs_token AND NEW.token_hash IS NULL THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % door needs a token', NEW.kind USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_doors_guard BEFORE INSERT OR UPDATE ON access_doors
  FOR EACH ROW EXECUTE FUNCTION access_door_guard();

CREATE TABLE access_door_beats (
  owner_user_id text NOT NULL,
  door_id text NOT NULL,
  beat_id text NOT NULL CHECK (char_length(beat_id) BETWEEN 1 AND 256),
  position integer CHECK (position >= 0),
  PRIMARY KEY (owner_user_id, door_id, beat_id),
  FOREIGN KEY (owner_user_id, door_id) REFERENCES access_doors(owner_user_id, door_id) ON DELETE CASCADE
);
CREATE INDEX access_door_beats_beat_idx ON access_door_beats(owner_user_id, beat_id);

-- A member is an account or the hash of an e-mail address. One row per member and door.
CREATE TABLE access_door_members (
  owner_user_id text NOT NULL,
  door_id text NOT NULL,
  member_user_id text,
  member_email_hash text CHECK (member_email_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'REVOKED')),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (owner_user_id, door_id) REFERENCES access_doors(owner_user_id, door_id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (owner_user_id, door_id, member_user_id, member_email_hash),
  CHECK (num_nonnulls(member_user_id, member_email_hash) = 1),
  CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL))
);

CREATE TABLE access_door_requests (
  owner_user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result_json text NOT NULL CHECK (octet_length(result_json) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, idempotency_key)
);

-- A beat's owner never changes: doors and file keys name it. The primary key already makes user_id the owner; this states it.
CREATE TRIGGER catalog_beats_owner_immutable BEFORE UPDATE OF user_id ON catalog_beats FOR EACH ROW
  WHEN (NEW.user_id <> OLD.user_id)
  EXECUTE FUNCTION catalog_reject_change('a beat owner is immutable');

COMMIT;
