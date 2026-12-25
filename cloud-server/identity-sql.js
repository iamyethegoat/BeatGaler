'use strict';

// SQL fragments shared by the account queries. Inside them `u` is always the row of `users`.

const LIVE_USER = `u.provisional_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`;
const UNIQUE_EMAIL = `NOT EXISTS (SELECT 1 FROM users other
  WHERE other.id <> u.id AND lower(btrim(other.email)) = lower(btrim(u.email)))`;

const ms = column => `(extract(epoch from ${column}) * 1000)::float8`;
const NOW_MS = `SELECT ${ms('clock_timestamp()')} AS now`;

module.exports = { LIVE_USER, NOW_MS, UNIQUE_EMAIL, ms };
