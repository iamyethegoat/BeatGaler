BEGIN;
SET LOCAL lock_timeout = '5s';

-- Telegram is the only provider. DELETING and DELETED already persist across worker restarts.
CREATE INDEX catalog_message_physical ON catalog_media_objects(chat_id,message_id);
CREATE FUNCTION catalog_has_history_ref(u text,g text,f text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT FROM catalog_history_files WHERE user_id=u AND generation_id=g AND file_id=f)
$$;

CREATE FUNCTION catalog_lock_message(chat text,msg bigint) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('catalog:telegram:'||chat||':'||msg::text,0))
$$;

CREATE FUNCTION catalog_message_admit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item record; target text;
BEGIN
  IF TG_TABLE_NAME='catalog_part_locations' THEN
    target:=NEW.object_id;
    IF target IS NULL THEN RETURN NEW; END IF;
  END IF;
  FOR item IN
    SELECT chat_id,message_id FROM catalog_media_objects WHERE user_id=NEW.user_id AND object_id=target
    UNION ALL
    SELECT o.chat_id,o.message_id FROM catalog_part_locations l JOIN catalog_media_objects o USING(user_id,object_id)
      WHERE target IS NULL AND l.user_id=NEW.user_id AND l.generation_id=NEW.generation_id AND l.file_id=NEW.file_id
    ORDER BY chat_id,message_id
  LOOP
    PERFORM catalog_lock_message(item.chat_id,item.message_id);
    IF EXISTS (SELECT FROM catalog_media_objects WHERE chat_id=item.chat_id AND message_id=item.message_id
        AND status IN ('DELETING','DELETED')) THEN
      RAISE EXCEPTION 'message unavailable' USING ERRCODE='BGN04';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER message_location BEFORE INSERT OR UPDATE OF object_id ON catalog_part_locations
  FOR EACH ROW EXECUTE FUNCTION catalog_message_admit();
CREATE TRIGGER message_current BEFORE INSERT OR UPDATE OF file_id ON catalog_current_files
  FOR EACH ROW EXECUTE FUNCTION catalog_message_admit();
CREATE TRIGGER message_history BEFORE INSERT ON catalog_history_files
  FOR EACH ROW EXECUTE FUNCTION catalog_message_admit();
COMMIT;
