BEGIN;
SET LOCAL lock_timeout = '5s';

-- 2026-12-18: every usable door grants playback and download of the MP3 and its cover (MASTER, ARTWORK). PROJECT and FILES:n only through
-- a door whose kind grants all files (grants_all_files: PURCHASE and COWORK); catalog/doors.js mirrors it in DOOR_KINDS. Preserve all rows
-- and triggers.

CREATE OR REPLACE FUNCTION catalog_public_profile_door_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM access_doors d WHERE d.owner_user_id = NEW.user_id AND d.door_id = NEW.profile_door_id
      AND d.kind = 'PROFILE' AND d.mode = 'OPEN') THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a profile needs its own OPEN PROFILE door' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION catalog_saved_copy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Una rama por tabla: cada una solo nombra columnas de la suya (PL/pgSQL no corta el AND antes de resolver NEW.<campo>).
  IF TG_TABLE_NAME = 'access_door_beats' THEN
    IF catalog_is_saved_copy(NEW.owner_user_id, NEW.beat_id) THEN
      RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a saved copy cannot be shared' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'catalog_beat_sharing' THEN
    IF NEW.privacy <> 'PRIVATE' AND catalog_is_saved_copy(NEW.owner_user_id, NEW.beat_id) THEN
      RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a saved copy is always private' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
    END IF;
  ELSIF catalog_is_saved_copy(NEW.user_id, NEW.beat_id) THEN -- catalog_transfer_operations, solo REPLACE (WHEN del disparador)
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a saved copy keeps its files' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

-- Archive of what the drops below would lose, so this migration can be undone (rollback note at the end). One row per source row:
-- its primary key, the dropped column and its value as text. Nothing in the app reads it; the catalog backup carries it (catalog_*),
-- and it goes with the library (ON DELETE CASCADE), like the rows it copies.
CREATE TABLE catalog_access_0084_archive (
  source_table text NOT NULL,
  owner_user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  item_id text NOT NULL, -- access_doors.door_id or catalog_beat_sharing.beat_id
  column_name text NOT NULL,
  value text NOT NULL CHECK (value IN ('LISTEN', 'LISTEN_DOWNLOAD', 'true', 'false')),
  archived_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_table, owner_user_id, item_id),
  CHECK ((source_table, column_name) IN (('access_doors', 'rights'), ('catalog_beat_sharing', 'downloadable')))
);
REVOKE ALL ON catalog_access_0084_archive FROM PUBLIC;
INSERT INTO catalog_access_0084_archive(source_table, owner_user_id, item_id, column_name, value)
  SELECT 'access_doors', owner_user_id, door_id, 'rights', rights FROM access_doors;
INSERT INTO catalog_access_0084_archive(source_table, owner_user_id, item_id, column_name, value)
  SELECT 'catalog_beat_sharing', owner_user_id, beat_id, 'downloadable', downloadable::text FROM catalog_beat_sharing;
-- download_overrides_beat is seed data (0054, 0060: true for PURCHASE, COWORK and PACK), not an owner's choice. It is not archived (a
-- seeded table compares equal on restore); instead the migration stops if any row differs, so the rollback can rebuild it from the seed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM access_door_kinds WHERE download_overrides_beat IS DISTINCT FROM (kind IN ('PURCHASE', 'COWORK', 'PACK'))) THEN
    RAISE EXCEPTION '0084: access_door_kinds.download_overrides_beat differs from its seed; archive it before dropping the column';
  END IF;
END $$;

-- Dropping rights also removes its single-column CHECK.
ALTER TABLE access_doors DROP COLUMN rights;
ALTER TABLE access_door_kinds DROP COLUMN download_overrides_beat;
ALTER TABLE catalog_beat_sharing DROP COLUMN downloadable;

-- What a door opens is a property of its kind: a new kind states it in its INSERT (no default).
ALTER TABLE access_door_kinds ADD COLUMN grants_all_files boolean NOT NULL DEFAULT false;
UPDATE access_door_kinds SET grants_all_files = true WHERE kind IN ('PURCHASE', 'COWORK');
ALTER TABLE access_door_kinds ALTER COLUMN grants_all_files DROP DEFAULT;

-- Rollback by hand from the archive: docs/operations/rollback-0084.sql, explained in docs/adr/0005-cajones-cifrado-puertas.md (never run by
-- the runner).

COMMIT;
