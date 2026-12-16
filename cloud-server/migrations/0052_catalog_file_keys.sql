BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 2 · per-file encryption BGE1 (DISENO-OLA2 §1–§2; ADR-0005). Additive and inert. NULL plain_size marks a plaintext part
-- written before the one-shot move to drawers: history only, never written again.
-- The Cloud keeps only keys wrapped with its KEK (bound to key_id and owner); never a raw key, never file bytes.
-- Sizes and hashes that already exist keep describing the bytes Telegram holds, now encrypted. Each part is encrypted on its own and
-- has its own final chunk, so its plain size lives on the part row and its encrypted size follows from it.

-- BGE1 chunk: 65,536 encrypted bytes = 65,520 plain + 16-byte tag; the last chunk of a part is shorter.
CREATE FUNCTION catalog_bge1_cipher_size(plain bigint) RETURNS bigint LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT plain + 16 * ((plain + 65519) / 65520)
$$;

ALTER TABLE catalog_operation_parts ADD COLUMN plain_size bigint CHECK (plain_size > 0),
  ADD CONSTRAINT catalog_operation_parts_cipher_size_check CHECK (plain_size IS NULL OR declared_size = catalog_bge1_cipher_size(plain_size));
ALTER TABLE catalog_file_parts ADD COLUMN plain_size bigint CHECK (plain_size > 0),
  ADD CONSTRAINT catalog_file_parts_cipher_size_check CHECK (plain_size IS NULL OR size_bytes IS NOT DISTINCT FROM catalog_bge1_cipher_size(plain_size));

-- Staged with the operation, before any ticket (C7.8 extended): one key per slot, shared by the slot's parts. It never changes.
CREATE TABLE catalog_operation_keys (
  user_id text NOT NULL,
  operation_id text NOT NULL,
  slot_key text NOT NULL CHECK (slot_key ~ '^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$'),
  key_id uuid NOT NULL UNIQUE,
  scheme text NOT NULL CHECK (scheme IN ('BGE1')),
  wrapped_key text NOT NULL CHECK (octet_length(wrapped_key) <= 1024),
  kek_version integer NOT NULL CHECK (kek_version > 0),
  plain_sha256 text CHECK (plain_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (user_id, operation_id, slot_key),
  FOREIGN KEY (user_id, operation_id) REFERENCES catalog_transfer_operations(user_id, operation_id) ON DELETE CASCADE
);

-- Installed at commit, in the same transaction. No foreign key on purpose: a key outlives library cascades and only its own guard
-- lets it go (ACTIVE → DESTROYED, then DELETE without an ACTIVE hold). plain_sha256 is the content id.
CREATE TABLE catalog_file_keys (
  key_id uuid PRIMARY KEY,
  user_id text NOT NULL,
  generation_id text NOT NULL,
  file_id text NOT NULL,
  beat_id text NOT NULL,
  scheme text NOT NULL CHECK (scheme IN ('BGE1')),
  wrapped_key text CHECK (octet_length(wrapped_key) <= 1024),
  kek_version integer CHECK (kek_version > 0),
  plain_sha256 text CHECK (plain_sha256 ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'DESTROYED')),
  destroyed_at timestamptz,
  destroy_reason text CHECK (char_length(destroy_reason) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, generation_id, file_id),
  -- Destroying a key drops its wrapped copy (crypto-shredding).
  CHECK ((state = 'ACTIVE') = (wrapped_key IS NOT NULL)),
  CHECK ((wrapped_key IS NULL) = (kek_version IS NULL)),
  CHECK ((state = 'DESTROYED') = (destroyed_at IS NOT NULL))
);

-- Empty in Ola 2: saved copies and purchases (waves 3–6) hold a key here; the snapshot of its objects survives the owner's deletion.
-- Released holds go with the key; an ACTIVE hold blocks its deletion.
CREATE TABLE catalog_key_holds (
  key_id uuid NOT NULL REFERENCES catalog_file_keys(key_id) ON DELETE CASCADE,
  holder_user_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('SAVED', 'PURCHASED')),
  object_refs_json text NOT NULL CHECK (octet_length(object_refs_json) <= 8192),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'RELEASED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key_id, holder_user_id, reason)
);

-- An encrypted MAIN carries its own key. Entry offsets stay in plain space; size_bytes and sha256 describe the encrypted document.
ALTER TABLE catalog_prefix_packs
  ADD COLUMN key_id uuid UNIQUE,
  ADD COLUMN scheme text CHECK (scheme IN ('BGE1')),
  ADD COLUMN wrapped_key text CHECK (octet_length(wrapped_key) <= 1024),
  ADD COLUMN kek_version integer CHECK (kek_version > 0),
  ADD COLUMN plain_size bigint CHECK (plain_size > 0),
  ADD CONSTRAINT catalog_prefix_packs_key_check CHECK (num_nulls(key_id, scheme, wrapped_key, kek_version, plain_size) IN (0, 5)),
  ADD CONSTRAINT catalog_prefix_packs_cipher_size_check CHECK (plain_size IS NULL OR size_bytes = catalog_bge1_cipher_size(plain_size));

-- Guards. SQLSTATE BGN04 = CATALOG_NATIVE_RULE, BGC02 = CATALOG_CASCADE_FORBIDDEN (library-tx answers 409 for both).
-- Rejects the change a trigger selected (WHEN clause or every row); the reason is the trigger argument.
CREATE FUNCTION catalog_reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CATALOG_NATIVE_RULE: %', TG_ARGV[0] USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || OLD.user_id;
END $$;

CREATE TRIGGER catalog_operation_keys_immutable BEFORE UPDATE ON catalog_operation_keys
  FOR EACH ROW EXECUTE FUNCTION catalog_reject_change('a staged file key never changes');

CREATE TRIGGER catalog_file_keys_identity BEFORE UPDATE ON catalog_file_keys FOR EACH ROW
  WHEN (NEW.key_id <> OLD.key_id OR NEW.user_id <> OLD.user_id OR NEW.generation_id <> OLD.generation_id OR NEW.file_id <> OLD.file_id
    OR NEW.beat_id <> OLD.beat_id OR NEW.scheme <> OLD.scheme OR NEW.plain_sha256 IS DISTINCT FROM OLD.plain_sha256)
  EXECUTE FUNCTION catalog_reject_change('file key identity and owner are immutable');
CREATE TRIGGER catalog_file_keys_destroyed BEFORE UPDATE ON catalog_file_keys FOR EACH ROW
  WHEN (OLD.state = 'DESTROYED' AND NEW.state <> 'DESTROYED')
  EXECUTE FUNCTION catalog_reject_change('a destroyed file key never comes back');

CREATE FUNCTION catalog_file_key_delete_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'DESTROYED' OR EXISTS (SELECT 1 FROM catalog_key_holds h WHERE h.key_id = OLD.key_id AND h.state = 'ACTIVE') THEN
    RAISE EXCEPTION 'CATALOG_CASCADE_FORBIDDEN: file key % is not DESTROYED or is still held', OLD.key_id
      USING ERRCODE = 'BGC02', DETAIL = 'user_id=' || OLD.user_id;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER catalog_file_keys_delete_guard BEFORE DELETE ON catalog_file_keys
  FOR EACH ROW EXECUTE FUNCTION catalog_file_key_delete_guard();
CREATE TRIGGER catalog_file_keys_truncate_guard BEFORE TRUNCATE ON catalog_file_keys
  FOR EACH STATEMENT EXECUTE FUNCTION catalog_forbid_truncate();

COMMIT;
