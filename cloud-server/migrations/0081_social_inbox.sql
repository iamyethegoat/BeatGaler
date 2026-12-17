BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 5 · Inbox (ADR-0006 draft, §1 M5-2). Additive and inert while BEATGALER_SOCIAL_ENABLED is off. cloud-server/social/inbox.js writes
-- every notice, inside the caller's transaction.

-- One row per notice kind; cloud-server/social/notification-kinds.js keeps the same rows and a test compares both: a new kind is an INSERT
-- here and a row there. grouped: one row per (user, kind, group_key) that counts and moves to the top on each new event.
-- Reserved, inserted by their wave: COWORK_INVITE and COWORK_ACTIVITY (Ola 6), SALE (Ola 7).
CREATE TABLE social_notification_kinds (
  kind text PRIMARY KEY CHECK (kind ~ '^[A-Z][A-Z_]{0,31}$'),
  retention_days integer NOT NULL CHECK (retention_days BETWEEN 1 AND 365),
  grouped boolean NOT NULL,
  introduced_in text NOT NULL CHECK (introduced_in ~ '^[0-9]{4}$')
);
INSERT INTO social_notification_kinds(kind, retention_days, grouped, introduced_in) VALUES
  ('FRIEND_REQUEST', 90, false, '0081'),
  ('FRIEND_ACCEPTED', 30, false, '0081'),
  ('BEAT_RECEIVED', 90, false, '0081'),
  ('COPY_SAVED', 30, true, '0081'),
  ('PACK_ACTIVITY', 30, true, '0081');

-- Per recipient: the next list position and the version of the summary (its ETag). Locking this row orders the writes to one Inbox.
CREATE TABLE social_inbox_state (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  next_seq bigint NOT NULL DEFAULT 1 CHECK (next_seq > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- seq orders the list; a grouped notice that changes takes a new seq (it goes back to the top). actor_user_id names the actor of a
-- single notice; a grouped one keeps its actors in subject_json.actorIds (up to 3). ref_id: the object the notice is about
-- (request_id, door_id), so its owner module can retract it.
CREATE TABLE social_notifications (
  user_id text NOT NULL REFERENCES social_inbox_state(user_id) ON DELETE CASCADE,
  seq bigint NOT NULL CHECK (seq > 0),
  kind text NOT NULL REFERENCES social_notification_kinds(kind),
  actor_user_id text REFERENCES users(id) ON DELETE CASCADE,
  group_key text CHECK (char_length(group_key) BETWEEN 1 AND 200),
  ref_id text CHECK (char_length(ref_id) BETWEEN 1 AND 128),
  subject_json text NOT NULL DEFAULT '{}' CHECK (octet_length(subject_json) <= 4096),
  count integer NOT NULL DEFAULT 1 CHECK (count > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, seq)
);
CREATE UNIQUE INDEX social_notifications_group_idx ON social_notifications(user_id, kind, group_key) WHERE group_key IS NOT NULL;
CREATE INDEX social_notifications_unread_idx ON social_notifications(user_id, seq) WHERE read_at IS NULL;
CREATE INDEX social_notifications_ref_idx ON social_notifications(kind, ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX social_notifications_actor_idx ON social_notifications(actor_user_id) WHERE actor_user_id IS NOT NULL;
CREATE INDEX social_notifications_expiry_idx ON social_notifications(expires_at);

-- SQLSTATE BGN04 = CATALOG_NATIVE_RULE (409): a grouped kind needs a group_key and a single one has none. An unknown kind is left to the
-- foreign key.
CREATE FUNCTION social_notification_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  g boolean;
BEGIN
  SELECT grouped INTO g FROM social_notification_kinds WHERE kind = NEW.kind;
  IF g IS NOT NULL AND g <> (NEW.group_key IS NOT NULL) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: a % notice % a group key', NEW.kind, CASE WHEN g THEN 'needs' ELSE 'cannot have' END
      USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER social_notifications_guard BEFORE INSERT OR UPDATE OF kind, group_key ON social_notifications
  FOR EACH ROW EXECUTE FUNCTION social_notification_guard();

COMMIT;
