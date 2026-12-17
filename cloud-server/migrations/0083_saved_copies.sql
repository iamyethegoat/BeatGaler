BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 5 · saved copies (ADR-0006 draft, §1 M5-4; owner, 16-dec). Additive and inert while nothing saves a copy (S8 mounts the route).
-- A copy is a new beat of the receiver that points at the author's Telegram messages: no byte is copied. BGE1 binds each chunk to its
-- key_id, so the copy keeps the author's key_id and key, wrapped again for the receiver (AAD bg-file-key-hold:v1|key|holder|reason|BGE1)
-- in catalog_key_holds: one hold per file of the receiver. Destroying the author's key (crypto-shredding) still works: each hold has its
-- own wrap. Saving needs a door that allows downloading (one switch, "Allow download"), so a copy always carries every slot and has no
-- rights column.

-- Empty since 0052 (nothing wrote it): its key changes from (key, holder, reason) to one row per file of the holder, because one file
-- may be current in two beats of the author and both can be saved. The snapshot of object refs goes: the copy has its own
-- catalog_media_objects rows naming the same messages.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM catalog_key_holds) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: catalog_key_holds must be empty before 0083' USING ERRCODE = 'BGN04';
  END IF;
END $$;
ALTER TABLE catalog_key_holds DROP CONSTRAINT catalog_key_holds_pkey;
ALTER TABLE catalog_key_holds
  DROP COLUMN object_refs_json,
  ADD COLUMN holder_generation_id text NOT NULL,
  ADD COLUMN holder_file_id text NOT NULL,
  ADD COLUMN wrapped_key text CHECK (octet_length(wrapped_key) <= 1024),
  ADD COLUMN kek_version integer CHECK (kek_version > 0),
  ADD COLUMN released_at timestamptz,
  ADD PRIMARY KEY (holder_user_id, holder_generation_id, holder_file_id),
  -- Releasing a hold drops its wrapped copy, as destroying a key does.
  ADD CONSTRAINT catalog_key_holds_wrap_check CHECK ((state = 'ACTIVE') = (wrapped_key IS NOT NULL) AND (wrapped_key IS NULL) = (kek_version IS NULL)),
  ADD CONSTRAINT catalog_key_holds_released_check CHECK ((state = 'RELEASED') = (released_at IS NOT NULL));
CREATE INDEX catalog_key_holds_key_idx ON catalog_key_holds(key_id) WHERE state = 'ACTIVE';

-- Provenance: the receiver's beat that is a copy. No foreign key to the author: the copy outlives the author's account. No cascade from
-- the beat either. A copy is saved once per source beat while ACTIVE; RELEASED (the copy was purged) is final.
CREATE TABLE catalog_beat_copies (
  user_id text NOT NULL,
  generation_id text NOT NULL,
  beat_id text NOT NULL,
  source_owner_id text NOT NULL,
  source_beat_id text NOT NULL CHECK (char_length(source_beat_id) BETWEEN 1 AND 256),
  source_version bigint NOT NULL CHECK (source_version > 0),
  via_kind text NOT NULL REFERENCES access_door_kinds(kind),
  via_door_id text NOT NULL CHECK (via_door_id ~ '^door-[0-9a-f-]{36}$'),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'RELEASED')),
  saved_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  PRIMARY KEY (user_id, generation_id, beat_id),
  FOREIGN KEY (user_id, generation_id, beat_id) REFERENCES catalog_beats(user_id, generation_id, beat_id),
  CHECK (source_owner_id <> user_id),
  CHECK ((state = 'RELEASED') = (released_at IS NOT NULL))
);
CREATE UNIQUE INDEX catalog_beat_copies_once_idx ON catalog_beat_copies(user_id, source_owner_id, source_beat_id) WHERE state = 'ACTIVE';

CREATE TABLE catalog_copy_requests (
  user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result_json text NOT NULL CHECK (octet_length(result_json) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, idempotency_key)
);

-- References to one message across libraries: the purge keeps a message another user still reads (catalog/purge.js crossUserLiveRefs).
CREATE INDEX catalog_media_objects_message_idx ON catalog_media_objects(provider, chat_id, message_id);

-- Guards. SQLSTATE BGN04 = CATALOG_NATIVE_RULE (library-tx answers 409).
CREATE FUNCTION catalog_key_hold_reject() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CATALOG_NATIVE_RULE: %', TG_ARGV[0] USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || OLD.holder_user_id;
END $$;
CREATE TRIGGER catalog_key_holds_identity BEFORE UPDATE ON catalog_key_holds FOR EACH ROW
  WHEN (NEW.key_id <> OLD.key_id OR NEW.holder_user_id <> OLD.holder_user_id OR NEW.holder_generation_id <> OLD.holder_generation_id
    OR NEW.holder_file_id <> OLD.holder_file_id OR NEW.reason <> OLD.reason OR (OLD.state = 'RELEASED' AND NEW.state <> 'RELEASED'))
  EXECUTE FUNCTION catalog_key_hold_reject('a key hold keeps its identity and a released hold never comes back');

CREATE TRIGGER catalog_beat_copies_identity BEFORE UPDATE ON catalog_beat_copies FOR EACH ROW
  WHEN (NEW.user_id <> OLD.user_id OR NEW.generation_id <> OLD.generation_id OR NEW.beat_id <> OLD.beat_id
    OR NEW.source_owner_id <> OLD.source_owner_id OR NEW.source_beat_id <> OLD.source_beat_id OR NEW.source_version <> OLD.source_version
    OR NEW.via_kind <> OLD.via_kind OR NEW.via_door_id <> OLD.via_door_id OR NEW.saved_at <> OLD.saved_at
    OR (OLD.state = 'RELEASED' AND NEW.state <> 'RELEASED'))
  EXECUTE FUNCTION catalog_reject_change('a saved copy keeps its provenance and a released copy never comes back');

-- A saved copy is never shared again: no door, never PUBLIC nor downloadable by others, and its files are never replaced.
CREATE FUNCTION catalog_is_saved_copy(owner text, beat text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM catalog_beat_copies c WHERE c.user_id = owner AND c.beat_id = beat AND c.state = 'ACTIVE')
$$;
CREATE FUNCTION catalog_saved_copy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Una rama por tabla: cada una solo nombra columnas de la suya (PL/pgSQL no corta el AND antes de resolver NEW.<campo>).
  IF TG_TABLE_NAME = 'access_door_beats' THEN
    IF catalog_is_saved_copy(NEW.owner_user_id, NEW.beat_id) THEN
      RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a saved copy cannot be shared' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'catalog_beat_sharing' THEN
    IF (NEW.privacy <> 'PRIVATE' OR NEW.downloadable) AND catalog_is_saved_copy(NEW.owner_user_id, NEW.beat_id) THEN
      RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a saved copy is always private' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
    END IF;
  ELSIF catalog_is_saved_copy(NEW.user_id, NEW.beat_id) THEN -- catalog_transfer_operations, solo REPLACE (WHEN del disparador)
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a saved copy keeps its files' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_door_beats_saved_copy BEFORE INSERT ON access_door_beats
  FOR EACH ROW EXECUTE FUNCTION catalog_saved_copy_guard();
CREATE TRIGGER catalog_beat_sharing_saved_copy BEFORE INSERT OR UPDATE ON catalog_beat_sharing
  FOR EACH ROW EXECUTE FUNCTION catalog_saved_copy_guard();
CREATE TRIGGER catalog_transfer_operations_saved_copy BEFORE INSERT ON catalog_transfer_operations
  FOR EACH ROW WHEN (NEW.kind = 'REPLACE') EXECUTE FUNCTION catalog_saved_copy_guard();

COMMIT;
