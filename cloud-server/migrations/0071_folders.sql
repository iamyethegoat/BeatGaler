BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 4 · folders and publication date (owner decisions of 16-dic: D1, D2/Q7). Additive.
-- A beat is in at most one folder (D1), so its folder is a column of its sharing row: no membership table. The folder decides the
-- visibility of all its beats (Q7): a composite foreign key ties (owner, folder, privacy) to (owner, folder, visibility), so a beat in a
-- folder can never differ from it, and ON UPDATE CASCADE makes PUBLIC/PRIVATE on the folder reach every beat in the same statement.
-- Deleting a folder takes its beats out of it (SET NULL on folder_id); leaving a folder makes a beat PRIVATE (security first: nothing stays
-- public that the owner did not publish on its own). Files and metadata stay as they are.
-- No sharing row still means PRIVATE and not downloadable. Rows of purged beats are ignored by readers (they join ACTIVE beats).

ALTER TABLE catalog_beat_sharing ADD COLUMN published_at timestamptz, ADD COLUMN folder_id text;
UPDATE catalog_beat_sharing SET published_at = updated_at WHERE privacy = 'PUBLIC';
ALTER TABLE catalog_beat_sharing ADD CONSTRAINT catalog_beat_sharing_published_check CHECK ((privacy = 'PUBLIC') = (published_at IS NOT NULL));
-- The public gallery: newest publication first, by keyset.
CREATE INDEX catalog_beat_sharing_public_idx ON catalog_beat_sharing(owner_user_id, published_at DESC, beat_id COLLATE "C" DESC) WHERE privacy = 'PUBLIC';

CREATE TABLE catalog_folders (
  user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  folder_id text NOT NULL CHECK (folder_id ~ '^fo-[0-9a-f-]{36}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60 AND name !~ '^\s' AND name !~ '\s$' AND name !~ '[[:cntrl:]]'), -- NFC in code
  visibility text NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE', 'PUBLIC')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, folder_id),
  UNIQUE (user_id, folder_id, visibility) -- target of the beats' foreign key
);
CREATE UNIQUE INDEX catalog_folders_name_idx ON catalog_folders(user_id, lower(name));

ALTER TABLE catalog_beat_sharing ADD CONSTRAINT catalog_beat_sharing_folder_fk FOREIGN KEY (owner_user_id, folder_id, privacy)
  REFERENCES catalog_folders(user_id, folder_id, visibility) ON UPDATE CASCADE ON DELETE SET NULL (folder_id);
CREATE INDEX catalog_beat_sharing_folder_idx ON catalog_beat_sharing(owner_user_id, folder_id) WHERE folder_id IS NOT NULL;

-- Every write of a sharing row, also the folder's cascade:
--  - a beat in a folder takes the folder's visibility; otherwise SQLSTATE BGN04 (409), not a foreign-key error;
--  - a beat that leaves a folder (taken out, or the folder deleted) becomes PRIVATE; moving it to another folder takes that folder's;
--  - published_at: now() when the beat becomes PUBLIC (again PUBLIC after PRIVATE moves it to the top), kept while it stays PUBLIC,
--    NULL when PRIVATE;
--  - a privacy change that the writer did not version (the cascade) still bumps version and updated_at.
CREATE FUNCTION catalog_beat_sharing_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.folder_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM catalog_folders f
      WHERE f.user_id = NEW.owner_user_id AND f.folder_id = NEW.folder_id AND f.visibility = NEW.privacy) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a beat in a folder takes the folder visibility' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.owner_user_id;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.folder_id IS NOT NULL AND NEW.folder_id IS NULL THEN
    NEW.privacy := 'PRIVATE';
  END IF;
  NEW.published_at := CASE WHEN NEW.privacy = 'PRIVATE' THEN NULL
    WHEN TG_OP = 'UPDATE' AND OLD.privacy = 'PUBLIC' THEN OLD.published_at ELSE now() END;
  IF TG_OP = 'UPDATE' AND NEW.privacy <> OLD.privacy AND NEW.version = OLD.version THEN
    NEW.version := OLD.version + 1;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER catalog_beat_sharing_write BEFORE INSERT OR UPDATE ON catalog_beat_sharing
  FOR EACH ROW EXECUTE FUNCTION catalog_beat_sharing_write();

-- Feed events: SHARING_CHANGED (doors and privacy, the yellow and green dots) and FOLDERS_CHANGED (folders and their beats).
ALTER TABLE catalog_events DROP CONSTRAINT catalog_events_kind_check,
  ADD CONSTRAINT catalog_events_kind_check CHECK (kind IN ('BEAT_PATCHED', 'BEAT_TRASHED', 'BEAT_RESTORED', 'TAGS_RENAMED', 'OPERATION_STATUS',
    'SHARING_CHANGED', 'FOLDERS_CHANGED'));

COMMIT;
