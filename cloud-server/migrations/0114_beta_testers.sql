BEGIN;

-- Beta testers (owner, 2026-12-23): the owner hands out personal links (beatgaler.com/beta/<code>), each good for one
-- account. Redeeming one gives Producer free until the beta ends, as a grant in `entitlements` (source 'beta_tester').
-- The dates live in cloud-server/beta-testers.js.
CREATE TABLE beta_links (
  code text PRIMARY KEY CHECK (code ~ '^[a-z0-9]{10}$'),
  created_by text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A redeemed link stays redeemed even if that account is deleted later (redeemed_at remains).
  redeemed_by text REFERENCES users(id) ON DELETE SET NULL,
  redeemed_at timestamptz
);
CREATE INDEX beta_links_created_idx ON beta_links(created_at DESC);

-- One beta grant per account for life: an expired or revoked one never opens a second place. The index also answers the
-- checkout's "was a beta tester" question.
CREATE UNIQUE INDEX entitlements_beta_tester_once_per_user_idx
  ON entitlements(user_id)
  WHERE source = 'beta_tester';

COMMIT;
