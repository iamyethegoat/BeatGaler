BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 3 · Quick Packs and single-beat links (ADR-0005). Additive and inert while BEATGALER_DOORS_ENABLED is off.
-- A Quick Pack is a PACK door and a beat link a LINK door; their beats are the rows of access_door_beats. PAUSED turns a token door off
-- and back on with the same link; REVOKED stays final. token_kek_version names the key that derived the token, so the owner can copy the
-- link again while only its hash is stored. Every new token door names its key; a token door from before 0060 (none outside tests: the
-- doors flag was never on) keeps a NULL version, hence NOT VALID.
ALTER TABLE access_doors DROP CONSTRAINT access_doors_state_check,
  ADD CONSTRAINT access_doors_state_check CHECK (state IN ('ACTIVE', 'PAUSED', 'REVOKED')),
  ADD COLUMN token_kek_version integer CHECK (token_kek_version > 0),
  ADD CONSTRAINT access_doors_token_kek_check CHECK (token_hash IS NULL OR token_kek_version IS NOT NULL) NOT VALID;
CREATE INDEX access_doors_owner_kind_idx ON access_doors(owner_user_id, kind, state);
-- Owner decisions D1 and D3 (16-dic): a pack or link that allows downloads is enough, as with Cowork; every beat is born non-downloadable.
UPDATE access_door_kinds SET download_overrides_beat = true WHERE kind IN ('PACK', 'LINK');

-- 0054 plus: a token is fixed once set, a revoked door stays revoked and only a token door can be paused.
CREATE OR REPLACE FUNCTION access_door_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k access_door_kinds%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.owner_user_id <> OLD.owner_user_id OR NEW.door_id <> OLD.door_id OR NEW.kind <> OLD.kind) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: door owner, id and kind are immutable' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || OLD.owner_user_id;
  END IF;
  IF TG_OP = 'UPDATE' AND ((OLD.token_hash IS NOT NULL AND NEW.token_hash IS DISTINCT FROM OLD.token_hash)
      OR (OLD.token_kek_version IS NOT NULL AND NEW.token_kek_version IS DISTINCT FROM OLD.token_kek_version)) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a door token is fixed once set' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || OLD.owner_user_id;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'REVOKED' AND NEW.state <> 'REVOKED' THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a revoked door stays revoked' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || OLD.owner_user_id;
  END IF;
  SELECT * INTO k FROM access_door_kinds WHERE kind = NEW.kind; -- an unknown kind is left to the foreign key
  IF k.restricted_only AND NEW.mode <> 'RESTRICTED' THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % door is always RESTRICTED', NEW.kind USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  IF k.needs_token AND NEW.token_hash IS NULL THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % door needs a token', NEW.kind USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  IF NEW.state = 'PAUSED' AND NOT k.needs_token THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % door cannot be paused', NEW.kind USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE access_door_packs (
  owner_user_id text NOT NULL,
  door_id text NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80 AND title = btrim(title) AND title !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, door_id),
  FOREIGN KEY (owner_user_id, door_id) REFERENCES access_doors(owner_user_id, door_id) ON DELETE CASCADE
);

-- At most one link per beat, for ever: it is turned off, never replaced.
CREATE TABLE access_door_links (
  owner_user_id text NOT NULL,
  beat_id text NOT NULL CHECK (char_length(beat_id) BETWEEN 1 AND 256),
  door_id text NOT NULL,
  PRIMARY KEY (owner_user_id, beat_id),
  UNIQUE (owner_user_id, door_id),
  FOREIGN KEY (owner_user_id, door_id) REFERENCES access_doors(owner_user_id, door_id) ON DELETE CASCADE
);

-- Anonymous counters of a door (owner decision 16-dic): plays, downloads and saved copies. No visitor is recorded.
CREATE TABLE access_door_stats (
  owner_user_id text NOT NULL,
  door_id text NOT NULL,
  plays bigint NOT NULL DEFAULT 0 CHECK (plays >= 0),
  downloads bigint NOT NULL DEFAULT 0 CHECK (downloads >= 0),
  saves bigint NOT NULL DEFAULT 0 CHECK (saves >= 0),
  last_played_at timestamptz,
  PRIMARY KEY (owner_user_id, door_id),
  FOREIGN KEY (owner_user_id, door_id) REFERENCES access_doors(owner_user_id, door_id) ON DELETE CASCADE
);

-- SQLSTATE BGN04: a pack row belongs to a PACK door and a link row to a LINK door (a missing door is left to the foreign key).
CREATE FUNCTION access_door_kind_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k text;
BEGIN
  SELECT kind INTO k FROM access_doors WHERE owner_user_id = NEW.owner_user_id AND door_id = NEW.door_id;
  IF FOUND AND k <> TG_ARGV[0] THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: % needs a % door', TG_TABLE_NAME, TG_ARGV[0] USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_door_packs_kind BEFORE INSERT OR UPDATE OF owner_user_id, door_id ON access_door_packs
  FOR EACH ROW EXECUTE FUNCTION access_door_kind_guard('PACK');
CREATE TRIGGER access_door_links_kind BEFORE INSERT OR UPDATE OF owner_user_id, door_id ON access_door_links
  FOR EACH ROW EXECUTE FUNCTION access_door_kind_guard('LINK');

-- SQLSTATE BGN04: no door holds more than 500 beats (the plan limits are counted in code; this is the absolute ceiling). The doors an
-- INSERT touched are locked in a fixed order before counting, so two concurrent statements cannot both pass with a stale count.
CREATE FUNCTION access_door_beats_cap() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner_id text;
BEGIN
  PERFORM 1 FROM access_doors a WHERE (a.owner_user_id, a.door_id) IN (SELECT owner_user_id, door_id FROM new_rows)
    ORDER BY a.owner_user_id, a.door_id FOR NO KEY UPDATE;
  SELECT n.owner_user_id INTO owner_id FROM (SELECT DISTINCT owner_user_id, door_id FROM new_rows) n
    WHERE (SELECT count(*) FROM access_door_beats b WHERE b.owner_user_id = n.owner_user_id AND b.door_id = n.door_id) > 500 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a door holds at most 500 beats' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || owner_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER access_door_beats_cap AFTER INSERT ON access_door_beats REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION access_door_beats_cap();

COMMIT;
