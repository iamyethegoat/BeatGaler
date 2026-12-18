BEGIN;
SET LOCAL lock_timeout = '5s';

-- 2026-12-18: every usable door grants playback and download. Preserve all rows and triggers.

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

-- Dropping rights also removes its single-column CHECK.
ALTER TABLE access_doors DROP COLUMN rights;
ALTER TABLE access_door_kinds DROP COLUMN download_overrides_beat;
ALTER TABLE catalog_beat_sharing DROP COLUMN downloadable;

COMMIT;
