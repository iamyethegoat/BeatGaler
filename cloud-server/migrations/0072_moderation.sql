BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 4 · reports, holds and appeals (owner decisions of 16-dic: D3-D7). Additive.
-- Only signed-in accounts with a verified e-mail report (D3). Nothing is hidden on its own: the owner of BeatGaler reviews first (D4,
-- D5), so a hold is always a decision and there is no interim cause. Parties talk only through BeatGaler (D6): no contact copy is kept,
-- the address is read from users.email when a mail goes out. Repeat infringers are handled at the end (D7): nothing here yet.
-- Report: OPEN -> ACTIONED (a hold) | DISMISSED; ACTIONED -> RESTORED when an appeal is upheld. A hold hides its target from every door
-- and from the public gallery, never from its owner, and is lifted, not deleted. Idempotency uses catalog_requests (0070).
-- A deleted account takes its content's reports, holds and appeals with it; a deleted reporter leaves the report without a reporter.
CREATE TABLE moderation_reports (
  report_id text PRIMARY KEY CHECK (report_id ~ '^rp-[0-9a-f-]{36}$'),
  target_kind text NOT NULL CHECK (target_kind IN ('BEAT', 'FOLDER', 'PROFILE')),
  target_owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id text NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 256), -- beat_id | folder_id | profile_id
  reason text NOT NULL CHECK (reason IN ('COPYRIGHT', 'IMPERSONATION', 'SEXUAL', 'HATE_OR_HARASSMENT', 'VIOLENCE', 'SPAM', 'OTHER')),
  details text NOT NULL DEFAULT '' CHECK (char_length(details) <= 2000),
  evidence_json text NOT NULL DEFAULT '[]' CHECK (octet_length(evidence_json) <= 4096), -- [{url https, note <= 200}] <= 5; no files
  sworn boolean NOT NULL DEFAULT false, -- good-faith statement (COPYRIGHT)
  reporter_user_id text REFERENCES users(id) ON DELETE SET NULL,
  snapshot_json text NOT NULL CHECK (octet_length(snapshot_json) <= 8192), -- @, name, tags and cover (fileId/revision) when reported
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'ACTIONED', 'DISMISSED', 'RESTORED')),
  dedupe_key text NOT NULL CHECK (dedupe_key ~ '^[0-9a-f]{64}$'), -- sha256(reporter|kind|owner|target)
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by text CHECK (char_length(decided_by) <= 128),
  decision_note text CHECK (char_length(decision_note) <= 1000),
  CHECK ((state = 'OPEN') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX moderation_reports_dedupe_idx ON moderation_reports(dedupe_key) WHERE state = 'OPEN';
CREATE INDEX moderation_reports_queue_idx ON moderation_reports(state, created_at);
CREATE INDEX moderation_reports_target_idx ON moderation_reports(target_owner_id, target_kind, target_id);
CREATE INDEX moderation_reports_reporter_idx ON moderation_reports(reporter_user_id, created_at);

CREATE TABLE moderation_holds (
  hold_id text PRIMARY KEY CHECK (hold_id ~ '^mh-[0-9a-f-]{36}$'),
  target_owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_kind text NOT NULL CHECK (target_kind IN ('BEAT', 'FOLDER', 'PROFILE')),
  target_id text NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 256),
  report_id text REFERENCES moderation_reports(report_id) ON DELETE CASCADE, -- null: a hold without a report (a suspended profile)
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'LIFTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  lifted_at timestamptz,
  lifted_reason text CHECK (char_length(lifted_reason) <= 500),
  CHECK ((state = 'LIFTED') = (lifted_at IS NOT NULL))
);
CREATE UNIQUE INDEX moderation_holds_active_idx ON moderation_holds(target_owner_id, target_kind, target_id) WHERE state = 'ACTIVE';

-- Only the content's owner appeals, once per report, within 30 days of the decision (enforced in code).
CREATE TABLE moderation_appeals (
  appeal_id text PRIMARY KEY CHECK (appeal_id ~ '^ma-[0-9a-f-]{36}$'),
  report_id text NOT NULL UNIQUE REFERENCES moderation_reports(report_id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  statement text NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 2000),
  evidence_json text NOT NULL DEFAULT '[]' CHECK (octet_length(evidence_json) <= 4096),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'UPHELD', 'REJECTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by text CHECK (char_length(decided_by) <= 128),
  decision_note text CHECK (char_length(decision_note) <= 1000),
  CHECK ((state = 'OPEN') = (decided_at IS NULL))
);

-- Audit: one row per change. Ids without foreign keys so the trail outlives what it names.
CREATE TABLE moderation_events (
  event_id bigserial PRIMARY KEY,
  report_id text,
  hold_id text,
  appeal_id text,
  actor text NOT NULL CHECK (char_length(actor) <= 128), -- 'SYSTEM' | 'MODERATOR:<name>' | 'USER:<id>'
  kind text NOT NULL CHECK (kind IN ('REPORTED', 'HELD', 'LIFTED', 'ACTIONED', 'DISMISSED', 'APPEALED', 'APPEAL_UPHELD', 'APPEAL_REJECTED')),
  at timestamptz NOT NULL DEFAULT now(),
  detail text CHECK (octet_length(detail) <= 2048)
);
CREATE INDEX moderation_events_report_idx ON moderation_events(report_id, event_id);

-- Mail written in the same transaction as the change and sent later by a worker (claim_id/claim_until, as auth_delivery_outbox).
CREATE TABLE moderation_mail_outbox (
  mail_id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('REPORT_RECEIVED', 'REPORT_DECIDED', 'OWNER_DECISION', 'APPEAL_RECEIVED', 'APPEAL_DECIDED', 'MODERATOR_ALERT')),
  report_id text,
  to_user_id text REFERENCES users(id) ON DELETE CASCADE,
  to_moderators boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claim_id uuid,
  claim_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CHECK (num_nonnulls(to_user_id, nullif(to_moderators, false)) = 1)
);
CREATE INDEX moderation_mail_outbox_pending_idx ON moderation_mail_outbox(state, created_at) WHERE state IN ('PENDING', 'SENDING');

COMMIT;
