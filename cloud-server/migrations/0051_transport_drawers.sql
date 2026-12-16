BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 2 · shared drawers (DISENO-OLA2 §1, §3–§4; ADR-0005). Additive and inert: no code reads these tables yet, and every existing
-- bot becomes a TRANSPORT bot with no family. A drawer is a Telegram channel that stores the encrypted bytes of many libraries.

CREATE TABLE transport_drawer_families (
  family_id text PRIMARY KEY CHECK (family_id ~ '^[A-Z][A-Z0-9_-]{0,15}$'),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'DRAINING', 'RETIRED')),
  -- A channel admits 50 admins: MASTER plus at most 49 bots.
  max_admins integer NOT NULL DEFAULT 50 CHECK (max_admins BETWEEN 2 AND 50),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transport_drawers (
  drawer_id text PRIMARY KEY CHECK (drawer_id ~ '^dr-[A-Za-z0-9_-]{1,40}$'),
  family_id text NOT NULL REFERENCES transport_drawer_families(family_id),
  provider text NOT NULL DEFAULT 'telegram' CHECK (provider = 'telegram'),
  -- A channel id, short enough for catalog_media_objects.chat_id.
  chat_id text NOT NULL UNIQUE CHECK (chat_id ~ '^-100[1-9][0-9]{0,15}$'),
  master_id text NOT NULL,
  state text NOT NULL DEFAULT 'PROVISIONING' CHECK (state IN ('PROVISIONING', 'OPEN', 'SEALED', 'RETIRED')),
  -- Maintained at commit: they pick the least loaded OPEN drawer and decide when to seal.
  objects_count bigint NOT NULL DEFAULT 0 CHECK (objects_count >= 0),
  bytes_count bigint NOT NULL DEFAULT 0 CHECK (bytes_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  opened_at timestamptz,
  sealed_at timestamptz
);

ALTER TABLE transport_bots
  ADD COLUMN role text NOT NULL DEFAULT 'TRANSPORT' CHECK (role IN ('TRANSPORT', 'VISITOR', 'FORWARDER')),
  ADD COLUMN family_id text REFERENCES transport_drawer_families(family_id),
  ADD COLUMN telegram_user_id text UNIQUE CHECK (telegram_user_id ~ '^[0-9]{1,20}$'),
  ADD COLUMN flood_until timestamptz;

CREATE TABLE transport_drawer_members (
  drawer_id text NOT NULL REFERENCES transport_drawers(drawer_id),
  bot_id text NOT NULL REFERENCES transport_bots(id),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'ACTIVE', 'MISSING', 'REPAIRING', 'REMOVED')),
  -- TRANSPORT bots may only post; VISITOR bots are read-only admins.
  rights text NOT NULL CHECK (rights IN ('POST_ONLY', 'READ_ONLY')),
  verified_at timestamptz,
  missing_since timestamptz,
  repair_attempts integer NOT NULL DEFAULT 0 CHECK (repair_attempts >= 0),
  PRIMARY KEY (drawer_id, bot_id)
);

-- A browser session holds a lease on one bot; renewals keep the bot, a handover opens a new lease that replaces the old one.
CREATE TABLE direct_session_leases (
  session_id text PRIMARY KEY CHECK (session_id ~ '^ds-[0-9a-f-]{36}$'),
  user_id text NOT NULL,
  web_session_hash text NOT NULL CHECK (web_session_hash ~ '^[0-9a-f]{64}$'),
  bot_id text NOT NULL REFERENCES transport_bots(id),
  family_id text NOT NULL REFERENCES transport_drawer_families(family_id),
  status text NOT NULL CHECK (status IN ('RESERVED', 'ACTIVE', 'RELEASED', 'EXPIRED', 'REPLACED')),
  replaces text REFERENCES direct_session_leases(session_id),
  created_at timestamptz NOT NULL DEFAULT now(),
  bound_at timestamptz,
  expires_at timestamptz NOT NULL,
  renewals integer NOT NULL DEFAULT 0 CHECK (renewals >= 0),
  released_at timestamptz
);
CREATE INDEX direct_session_leases_bot_live_idx ON direct_session_leases(bot_id, expires_at) WHERE status IN ('RESERVED', 'ACTIVE');
CREATE INDEX direct_session_leases_user_idx ON direct_session_leases(user_id, created_at);

-- Audit: membership drift seen by the monitor and admin-log events, joined with the leases to attribute them.
CREATE TABLE drawer_membership_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  drawer_id text NOT NULL REFERENCES transport_drawers(drawer_id),
  bot_id text REFERENCES transport_bots(id),
  kind text NOT NULL CHECK (kind IN ('MISSING', 'READDED', 'ADMIN_LOG_DELETE', 'ADMIN_LOG_EDIT', 'ADMIN_LOG_LEAVE', 'RIGHTS_DRIFT')),
  message_id bigint CHECK (message_id > 0),
  observed_at timestamptz NOT NULL DEFAULT now(),
  detail text CHECK (octet_length(detail) <= 4096)
);

COMMIT;
