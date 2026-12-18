BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE catalog_beat_history (
  user_id text NOT NULL, generation_id text NOT NULL, beat_id text NOT NULL,
  history_id uuid NOT NULL DEFAULT gen_random_uuid(),
  beat_version bigint NOT NULL CHECK (beat_version > 0),
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  metadata_json text NOT NULL,
  actor_id text, state_at timestamptz,
  archived_at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL, changed_json text NOT NULL,
  PRIMARY KEY (user_id, generation_id, history_id),
  UNIQUE (user_id, generation_id, beat_id, history_id),
  UNIQUE (user_id, generation_id, beat_id, beat_version),
  FOREIGN KEY (user_id, generation_id, beat_id) REFERENCES catalog_beats ON DELETE RESTRICT
);
CREATE TABLE catalog_history_files (
  user_id text NOT NULL, generation_id text NOT NULL, beat_id text NOT NULL,
  history_id uuid NOT NULL, slot_key text NOT NULL, file_id text NOT NULL,
  PRIMARY KEY (user_id, generation_id, history_id, slot_key),
  FOREIGN KEY (user_id, generation_id, beat_id, history_id)
    REFERENCES catalog_beat_history(user_id, generation_id, beat_id, history_id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id, generation_id, beat_id, file_id)
    REFERENCES catalog_file_versions(user_id, generation_id, beat_id, file_id) ON DELETE RESTRICT
);
CREATE INDEX catalog_history_refs ON catalog_history_files(user_id,generation_id,file_id);

CREATE TABLE catalog_edit_audit (
  user_id text NOT NULL, generation_id text NOT NULL, beat_id text, grant_id uuid,
  actor_id text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL CHECK (action IN ('PATCH','BULK_PATCH','TAG_RENAME','REPLACE','RESTORE','INVITE','ACCEPT','CLOSE')),
  from_version bigint NOT NULL CHECK (from_version >= 0),
  to_version bigint NOT NULL CHECK (to_version = from_version + 1),
  restored_from uuid, operation_id text, slots text[] NOT NULL DEFAULT '{}', folder_id text,
  CHECK (beat_id IS NOT NULL OR grant_id IS NOT NULL),
  CHECK ((action='RESTORE') = (restored_from IS NOT NULL)),
  FOREIGN KEY (user_id,generation_id) REFERENCES catalog_generations ON DELETE RESTRICT
);
CREATE UNIQUE INDEX catalog_edit_effect ON catalog_edit_audit(user_id,generation_id,beat_id,to_version) WHERE beat_id IS NOT NULL;
CREATE UNIQUE INDEX catalog_grant_effect ON catalog_edit_audit(user_id,grant_id,to_version) WHERE beat_id IS NULL;
CREATE INDEX catalog_edit_date ON catalog_edit_audit(user_id,generation_id,beat_id,occurred_at DESC);
CREATE TRIGGER audit_fixed BEFORE UPDATE OR DELETE ON catalog_edit_audit FOR EACH ROW EXECUTE FUNCTION catalog_reject_change('immutable edit');
CREATE TRIGGER history_fixed BEFORE UPDATE ON catalog_beat_history FOR EACH ROW EXECUTE FUNCTION catalog_reject_change('immutable snapshot');
CREATE TRIGGER history_file_fixed BEFORE UPDATE ON catalog_history_files FOR EACH ROW EXECUTE FUNCTION catalog_reject_change('immutable reference');

-- Purge may release all references then delete the snapshot in the same transaction, never just a slot.
CREATE FUNCTION catalog_history_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM catalog_beat_history WHERE user_id=OLD.user_id
      AND generation_id=OLD.generation_id AND history_id=OLD.history_id) THEN
    RAISE EXCEPTION 'incomplete historical map' USING ERRCODE='BGN04';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER history_release AFTER DELETE ON catalog_history_files
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION catalog_history_release();
CREATE TRIGGER history_no_truncate BEFORE TRUNCATE ON catalog_history_files
  FOR EACH STATEMENT EXECUTE FUNCTION catalog_forbid_truncate();

-- Shared by admission and restore. A missing last part is detected by the total cipher size.
CREATE FUNCTION catalog_history_intact(u text,g text,b text,f text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE total bigint;
BEGIN
  SELECT size_bytes INTO total FROM catalog_file_versions
    WHERE user_id=u AND generation_id=g AND beat_id=b AND file_id=f AND status IN ('VERIFIED','RETIRED') FOR UPDATE;
  IF total IS NULL OR NOT EXISTS (SELECT FROM catalog_file_keys
    WHERE user_id=u AND generation_id=g AND beat_id=b AND file_id=f AND state='ACTIVE' FOR SHARE) THEN RETURN false; END IF;
  RETURN (SELECT count(*)>0 AND count(*)=max(part_index)+1 AND sum(size_bytes)=total
    AND bool_and(plain_size IS NOT NULL AND size_bytes IS NOT NULL AND document_id IS NOT NULL AND status='PRESENT')
    FROM (SELECT p.part_index,p.size_bytes,p.plain_size,o.document_id,o.status
      FROM catalog_file_parts p JOIN catalog_part_locations l USING(user_id,generation_id,file_id,part_index)
      JOIN catalog_media_objects o ON o.user_id=l.user_id AND o.object_id=l.object_id
      WHERE p.user_id=u AND p.generation_id=g AND p.file_id=f AND l.location='PRIMARY' AND l.reference_class='KNOWN'
      ORDER BY o.provider,o.chat_id,o.message_id FOR SHARE OF p,l,o) parts);
END $$;

CREATE FUNCTION catalog_history_admit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM catalog_current_files c JOIN catalog_beats b USING(user_id,generation_id,beat_id)
      JOIN catalog_beat_history h USING(user_id,generation_id,beat_id)
      WHERE c.user_id=NEW.user_id AND c.generation_id=NEW.generation_id AND c.beat_id=NEW.beat_id
        AND c.slot_key=NEW.slot_key AND c.file_id=NEW.file_id AND h.history_id=NEW.history_id AND h.beat_version=b.version)
    OR NOT catalog_history_intact(NEW.user_id,NEW.generation_id,NEW.beat_id,NEW.file_id) THEN
    RAISE EXCEPTION 'invalid historical file' USING ERRCODE='BGN04';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER history_admit BEFORE INSERT ON catalog_history_files FOR EACH ROW EXECUTE FUNCTION catalog_history_admit();

CREATE FUNCTION catalog_history_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='catalog_media_objects' THEN
    IF EXISTS (SELECT FROM catalog_part_locations l JOIN catalog_history_files h USING(user_id,generation_id,file_id)
        WHERE l.user_id=OLD.user_id AND l.object_id=OLD.object_id) THEN
      RAISE EXCEPTION 'historical object' USING ERRCODE='BGN04';
    END IF;
  ELSIF EXISTS (SELECT FROM catalog_history_files WHERE user_id=OLD.user_id AND generation_id=OLD.generation_id AND file_id=OLD.file_id) THEN
    RAISE EXCEPTION 'historical file' USING ERRCODE='BGN04';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER history_content BEFORE UPDATE ON catalog_file_versions FOR EACH ROW
  WHEN (NEW.status NOT IN ('VERIFIED','RETIRED') OR
    (OLD.role,OLD.size_bytes,OLD.declared_sha256,OLD.verified_sha256,OLD.revision,OLD.filename,OLD.mime)
    IS DISTINCT FROM (NEW.role,NEW.size_bytes,NEW.declared_sha256,NEW.verified_sha256,NEW.revision,NEW.filename,NEW.mime))
  EXECUTE FUNCTION catalog_history_protect();
CREATE TRIGGER history_key BEFORE UPDATE OF state OR DELETE ON catalog_file_keys FOR EACH ROW EXECUTE FUNCTION catalog_history_protect();
CREATE TRIGGER history_part BEFORE UPDATE OR DELETE ON catalog_file_parts FOR EACH ROW EXECUTE FUNCTION catalog_history_protect();
CREATE FUNCTION catalog_history_no_append() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM catalog_history_files WHERE user_id=NEW.user_id
      AND generation_id=NEW.generation_id AND file_id=NEW.file_id) THEN
    RAISE EXCEPTION 'immutable historical parts' USING ERRCODE='BGN04';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER history_no_append BEFORE INSERT ON catalog_file_parts FOR EACH ROW EXECUTE FUNCTION catalog_history_no_append();
CREATE TRIGGER history_location BEFORE UPDATE OF object_id,reference_class,provider,locator,location,user_id,generation_id,file_id,part_index OR DELETE
  ON catalog_part_locations FOR EACH ROW EXECUTE FUNCTION catalog_history_protect();
CREATE TRIGGER history_object BEFORE UPDATE ON catalog_media_objects FOR EACH ROW
  WHEN ((OLD.provider,OLD.chat_id,OLD.message_id,OLD.document_id,OLD.status) IS DISTINCT FROM
        (NEW.provider,NEW.chat_id,NEW.message_id,NEW.document_id,NEW.status))
  EXECUTE FUNCTION catalog_history_protect();
COMMIT;
