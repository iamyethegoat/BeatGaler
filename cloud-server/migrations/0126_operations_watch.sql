BEGIN;
SET LOCAL lock_timeout = '5s';

-- What is stuck, and who tells the owner (stuck-work.js, stuck-watch.js). Additive.
-- The catalog worker says it is alive: one row, written by its loop.
CREATE TABLE worker_heartbeat (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  owner text NOT NULL CHECK (char_length(owner) <= 128),
  seen_at timestamptz NOT NULL DEFAULT now()
);

-- The problems that are open now. A mail goes out when one opens or closes, never while it lasts.
CREATE TABLE operations_problems (
  problem text PRIMARY KEY CHECK (problem ~ '^[A-Z_]{1,64}$'),
  opened_at timestamptz NOT NULL DEFAULT now()
);

-- That mail leaves through the outbox of the moderation notices, with its lines already written.
ALTER TABLE moderation_mail_outbox ADD COLUMN detail text CHECK (char_length(detail) <= 2000);
ALTER TABLE moderation_mail_outbox DROP CONSTRAINT moderation_mail_outbox_kind_check;
ALTER TABLE moderation_mail_outbox ADD CONSTRAINT moderation_mail_outbox_kind_check CHECK (kind IN
  ('REPORT_RECEIVED', 'REPORT_DECIDED', 'OWNER_DECISION', 'APPEAL_RECEIVED', 'APPEAL_DECIDED', 'MODERATOR_ALERT', 'OPERATIONS_ALERT'));

COMMIT;
