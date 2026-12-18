BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE access_door_kinds SET requires_friend = true WHERE kind = 'COWORK';
INSERT INTO social_notification_kinds(kind, retention_days, grouped, introduced_in) VALUES ('COWORK_INVITE', 7, false, '0091');

CREATE TABLE catalog_cowork (
  user_id text NOT NULL, generation_id text NOT NULL,
  grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- An invite link has no guest until its first acceptance. Only the token hash is stored.
  guest_id text REFERENCES users(id) ON DELETE RESTRICT CHECK (guest_id<>user_id),
  token_hash text UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'), token_kek_version integer CHECK (token_kek_version>0),
  beat_id text, folder_id text, door_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','ACTIVE','CLOSED')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
  accepted_at timestamptz, closed_at timestamptz, reason text, closed_by text,
  CHECK (num_nonnulls(beat_id,folder_id)=1 OR (state='CLOSED' AND num_nonnulls(beat_id,folder_id)=0)),
  CHECK ((state='CLOSED')=(closed_at IS NOT NULL) AND (state='CLOSED')=(reason IS NOT NULL)),
  CHECK ((door_id IS NULL)=(accepted_at IS NULL)),
  CHECK (state='CLOSED' OR (state='ACTIVE')=(door_id IS NOT NULL)),
  CHECK ((token_hash IS NULL)=(token_kek_version IS NULL)),
  CHECK (guest_id IS NOT NULL OR (token_hash IS NOT NULL AND state<>'ACTIVE')),
  UNIQUE (user_id,door_id),
  UNIQUE (user_id,generation_id,grant_id,guest_id),
  FOREIGN KEY (user_id,generation_id) REFERENCES catalog_generations ON DELETE RESTRICT,
  FOREIGN KEY (user_id,generation_id,beat_id) REFERENCES catalog_beats ON DELETE RESTRICT,
  FOREIGN KEY (user_id,folder_id) REFERENCES catalog_folders ON DELETE RESTRICT,
  FOREIGN KEY (user_id,door_id) REFERENCES access_doors ON DELETE RESTRICT
);
CREATE UNIQUE INDEX cowork_beat ON catalog_cowork(user_id,generation_id,beat_id,guest_id) WHERE beat_id IS NOT NULL AND state<>'CLOSED';
CREATE UNIQUE INDEX cowork_folder ON catalog_cowork(user_id,generation_id,folder_id,guest_id) WHERE folder_id IS NOT NULL AND state<>'CLOSED';
CREATE UNIQUE INDEX cowork_beat_link ON catalog_cowork(user_id,generation_id,beat_id) WHERE beat_id IS NOT NULL AND guest_id IS NULL AND state<>'CLOSED';
CREATE UNIQUE INDEX cowork_folder_link ON catalog_cowork(user_id,generation_id,folder_id) WHERE folder_id IS NOT NULL AND guest_id IS NULL AND state<>'CLOSED';
CREATE INDEX cowork_guest ON catalog_cowork(guest_id,state,created_at DESC);

CREATE FUNCTION catalog_cowork_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='INSERT' AND (NEW.state<>'PENDING' OR NEW.version<>1)) OR
    (TG_OP='UPDATE' AND (OLD.state='CLOSED' OR OLD.state=NEW.state OR NEW.version<>OLD.version+1 OR
      (OLD.user_id,OLD.generation_id,OLD.grant_id,OLD.beat_id,OLD.folder_id,OLD.expires_at,OLD.token_hash,OLD.token_kek_version)
      IS DISTINCT FROM (NEW.user_id,NEW.generation_id,NEW.grant_id,NEW.beat_id,NEW.folder_id,NEW.expires_at,NEW.token_hash,NEW.token_kek_version)
      OR (NEW.guest_id IS DISTINCT FROM OLD.guest_id AND (OLD.guest_id IS NOT NULL OR NEW.state<>'ACTIVE'))
      OR (NEW.state='CLOSED' AND (NEW.door_id,NEW.accepted_at) IS DISTINCT FROM (OLD.door_id,OLD.accepted_at)))) THEN
    RAISE EXCEPTION 'invalid grant transition' USING ERRCODE='BGN04';
  END IF;
  IF NEW.state<>'CLOSED' AND ((NEW.guest_id IS NOT NULL AND NOT EXISTS (SELECT FROM social_friendships WHERE
      user_a=least(NEW.user_id,NEW.guest_id) AND user_b=greatest(NEW.user_id,NEW.guest_id) FOR SHARE))
      OR catalog_is_saved_copy(NEW.user_id,NEW.beat_id)) THEN
    RAISE EXCEPTION 'invalid collaborator' USING ERRCODE='BGN04';
  END IF;
  IF NEW.state='ACTIVE' AND (NEW.expires_at<=now() OR NOT EXISTS (SELECT FROM access_doors d
      JOIN access_door_members m USING(owner_user_id,door_id)
      WHERE d.owner_user_id=NEW.user_id AND d.door_id=NEW.door_id AND d.kind='COWORK'
        AND d.mode='RESTRICTED' AND d.state='ACTIVE'
        AND m.state='ACTIVE' AND m.member_user_id=NEW.guest_id)) THEN
    RAISE EXCEPTION 'invalid cowork door' USING ERRCODE='BGN04';
  END IF;
  IF NEW.state='CLOSED' THEN
    UPDATE access_doors SET state='REVOKED', revoked_at=now(), version=version+1
      WHERE owner_user_id=NEW.user_id AND door_id=NEW.door_id AND state='ACTIVE';
  END IF;
  IF NEW.state='CLOSED' THEN NEW.folder_id:=NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cowork_guard BEFORE INSERT OR UPDATE ON catalog_cowork FOR EACH ROW EXECUTE FUNCTION catalog_cowork_guard();

CREATE FUNCTION catalog_cowork_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO catalog_edit_audit(user_id,generation_id,grant_id,folder_id,actor_id,action,from_version,to_version)
    VALUES(NEW.user_id,NEW.generation_id,NEW.grant_id,coalesce(NEW.folder_id,OLD.folder_id),
      CASE NEW.state WHEN 'ACTIVE' THEN NEW.guest_id WHEN 'CLOSED' THEN coalesce(NEW.closed_by,'system') ELSE NEW.user_id END,
      CASE NEW.state WHEN 'PENDING' THEN 'INVITE' WHEN 'ACTIVE' THEN 'ACCEPT' ELSE 'CLOSE' END,NEW.version-1,NEW.version);
  RETURN NEW;
END $$;
CREATE TRIGGER cowork_audit AFTER INSERT OR UPDATE ON catalog_cowork FOR EACH ROW EXECUTE FUNCTION catalog_cowork_audit();

CREATE FUNCTION catalog_end_friendship() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE catalog_cowork SET state='CLOSED',reason='UNFRIEND',closed_at=now(),version=version+1
    WHERE state<>'CLOSED' AND (user_id,guest_id) IN ((OLD.user_a,OLD.user_b),(OLD.user_b,OLD.user_a));
  RETURN OLD;
END $$;
CREATE TRIGGER cowork_unfriend AFTER DELETE ON social_friendships FOR EACH ROW EXECUTE FUNCTION catalog_end_friendship();

CREATE TABLE catalog_cowork_requests (
  user_id text NOT NULL REFERENCES catalog_libraries ON DELETE RESTRICT,
  actor_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result_json text NOT NULL CHECK (octet_length(result_json)<=16384),
  PRIMARY KEY (user_id,actor_id,idempotency_key)
);

ALTER TABLE catalog_transfer_operations ADD UNIQUE(user_id,generation_id,operation_id,beat_id,kind);
CREATE TABLE catalog_cowork_operations (
  user_id text NOT NULL, generation_id text NOT NULL, beat_id text NOT NULL, operation_id text NOT NULL,
  kind text NOT NULL DEFAULT 'REPLACE' CHECK (kind='REPLACE'),
  actor_id text NOT NULL, grant_id uuid NOT NULL, grant_version bigint NOT NULL CHECK (grant_version>0),
  PRIMARY KEY (user_id,operation_id),
  FOREIGN KEY (user_id,generation_id,operation_id,beat_id,kind)
    REFERENCES catalog_transfer_operations(user_id,generation_id,operation_id,beat_id,kind) ON DELETE RESTRICT,
  FOREIGN KEY (user_id,generation_id,grant_id,actor_id)
    REFERENCES catalog_cowork(user_id,generation_id,grant_id,guest_id) ON DELETE RESTRICT
);
CREATE TRIGGER cowork_operation_fixed BEFORE UPDATE OR DELETE ON catalog_cowork_operations
  FOR EACH ROW EXECUTE FUNCTION catalog_reject_change('immutable delegation');

CREATE FUNCTION catalog_cowork_bind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM catalog_cowork c WHERE c.user_id=NEW.user_id AND c.generation_id=NEW.generation_id
      AND c.grant_id=NEW.grant_id AND c.guest_id=NEW.actor_id AND c.version=NEW.grant_version AND c.state='ACTIVE'
      AND (c.beat_id=NEW.beat_id OR EXISTS (SELECT FROM catalog_beat_sharing s WHERE s.owner_user_id=c.user_id
        AND s.folder_id=c.folder_id AND s.beat_id=NEW.beat_id)) FOR SHARE) THEN
    RAISE EXCEPTION 'invalid delegated operation' USING ERRCODE='BGN04';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cowork_bind BEFORE INSERT ON catalog_cowork_operations FOR EACH ROW EXECUTE FUNCTION catalog_cowork_bind();

-- Only a delegated writer may advance a bound transfer. S8 authorizes first, then sets the transaction-local operation id.
CREATE FUNCTION catalog_cowork_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM catalog_cowork_operations WHERE user_id=OLD.user_id AND operation_id=OLD.operation_id)
      AND current_setting('beatgaler.cowork_operation',true) IS DISTINCT FROM OLD.operation_id THEN
    RAISE EXCEPTION 'delegated transfer' USING ERRCODE='BGN04';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cowork_transfer BEFORE UPDATE OR DELETE ON catalog_transfer_operations
  FOR EACH ROW EXECUTE FUNCTION catalog_cowork_transfer_guard();
CREATE TRIGGER cowork_part BEFORE UPDATE OR DELETE ON catalog_operation_parts
  FOR EACH ROW EXECUTE FUNCTION catalog_cowork_transfer_guard();
COMMIT;
