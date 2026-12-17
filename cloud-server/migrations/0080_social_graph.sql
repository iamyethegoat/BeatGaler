BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 5 · social graph (ADR-0006 draft, §1 M5-1). Additive and inert while BEATGALER_SOCIAL_ENABLED is off. Friends only, mutual: there are
-- no followers (owner, 16-dec). cloud-server/social/graph.js is the only writer; each command is one short transaction that takes the
-- advisory lock of both users in id order.

-- One row per friendship: the pair is ordered, so (a, b) and (b, a) cannot both exist. created_at is "friends since".
CREATE TABLE social_friendships (
  user_a text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX social_friendships_b_idx ON social_friendships(user_b, user_a);

-- A declined request stays DECLINED (the sender still sees it as pending) and declined_at keeps the 90-day shadow cooldown even if the
-- sender withdraws it afterwards. At most one PENDING request per pair, whatever its direction.
CREATE TABLE social_friend_requests (
  request_id text PRIMARY KEY CHECK (request_id ~ '^fr-[0-9a-f-]{36}$'),
  from_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELED', 'EXPIRED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  declined_at timestamptz,
  CHECK (from_user_id <> to_user_id),
  CHECK ((state = 'PENDING') = (resolved_at IS NULL)),
  CHECK (state <> 'DECLINED' OR declined_at IS NOT NULL)
);
CREATE UNIQUE INDEX social_friend_requests_live_idx ON social_friend_requests
  (least(from_user_id, to_user_id), greatest(from_user_id, to_user_id)) WHERE state = 'PENDING';
CREATE INDEX social_friend_requests_in_idx ON social_friend_requests(to_user_id, created_at DESC) WHERE state = 'PENDING';
CREATE INDEX social_friend_requests_out_idx ON social_friend_requests(from_user_id, created_at DESC) WHERE state IN ('PENDING', 'DECLINED');
CREATE INDEX social_friend_requests_declined_idx ON social_friend_requests(from_user_id, to_user_id, declined_at) WHERE declined_at IS NOT NULL;
CREATE INDEX social_friend_requests_resolved_idx ON social_friend_requests(resolved_at) WHERE resolved_at IS NOT NULL;
CREATE INDEX social_friend_requests_pending_age_idx ON social_friend_requests(created_at) WHERE state = 'PENDING';

CREATE TABLE social_blocks (
  blocker_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX social_blocks_blocked_idx ON social_blocks(blocked_id, blocker_id);

-- People status: up to 16 characters, gone after expires_at (24 h after it is set).
CREATE TABLE social_status (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 16),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotency of social commands: same key and same request → same result; another request → 409. Swept after 7 days.
CREATE TABLE social_requests (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result_json text NOT NULL CHECK (octet_length(result_json) <= 16384),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, idempotency_key)
);
CREATE INDEX social_requests_created_idx ON social_requests(created_at);

-- SQLSTATE BGN04 = CATALOG_NATIVE_RULE (409): a block, in either direction, forbids new friendships and requests. Blocking itself removes
-- the existing ones (graph.block), so this only backs up the code.
CREATE FUNCTION social_block_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a text;
  b text;
BEGIN
  IF TG_TABLE_NAME = 'social_friendships' THEN a := NEW.user_a; b := NEW.user_b;
  ELSE a := NEW.from_user_id; b := NEW.to_user_id;
  END IF;
  IF EXISTS (SELECT 1 FROM social_blocks WHERE (blocker_id = a AND blocked_id = b) OR (blocker_id = b AND blocked_id = a)) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: blocked users cannot connect' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || a;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER social_friendships_block_guard BEFORE INSERT ON social_friendships
  FOR EACH ROW EXECUTE FUNCTION social_block_guard();
CREATE TRIGGER social_friend_requests_block_guard BEFORE INSERT ON social_friend_requests
  FOR EACH ROW EXECUTE FUNCTION social_block_guard();

COMMIT;
