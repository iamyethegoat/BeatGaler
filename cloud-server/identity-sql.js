'use strict';

// SQL fragments shared by the account queries. Inside them `u` is always the row of `users`.

const LIVE_USER = `u.provisional_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`;
const UNIQUE_EMAIL = `NOT EXISTS (SELECT 1 FROM users other
  WHERE other.id <> u.id AND lower(btrim(other.email)) = lower(btrim(u.email)))`;

const ms = column => `(extract(epoch from ${column}) * 1000)::float8`;
const NOW_MS = `SELECT ${ms('clock_timestamp()')} AS now`;
// A vault is ready for a provisional while nothing has used the account yet (Ola 2: a vault has no chat to share).
const vaultUse = user => `EXISTS (SELECT 1 FROM vaults vv WHERE vv.user_id = ${user}) AND (
  EXISTS (SELECT 1 FROM catalog_libraries x WHERE x.user_id = ${user})
  OR EXISTS (SELECT 1 FROM library_beats x WHERE x.user_id = ${user})
  OR EXISTS (SELECT 1 FROM entitlements x WHERE x.user_id = ${user})
  OR EXISTS (SELECT 1 FROM billing_customers x WHERE x.user_id = ${user})
  OR EXISTS (SELECT 1 FROM billing_checkout_requests x WHERE x.user_id = ${user}))`;

module.exports = { LIVE_USER, NOW_MS, UNIQUE_EMAIL, ms, vaultUse };
