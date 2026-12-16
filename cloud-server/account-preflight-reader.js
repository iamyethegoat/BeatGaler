'use strict';

// E5 · P10. Reads, in ONE read-only REPEATABLE READ transaction, every row that the P7 classifier
// (identity-account-preflight.js) needs before 0047 is applied. It decides nothing in SQL: no filter, no normalization,
// no winner. The result only feeds analyzeAccountPreflight, which reports codes and counts; values never leave the boot.
// `imports` is empty: this cut imports nothing from JSON (no users; accounts-data.json is removed at deploy).

const SECTIONS = Object.freeze({
  users: 'SELECT id, username, email, password_hash FROM users',
  providers: 'SELECT user_id, provider, provider_subject FROM provider_identities',
  tombstones: 'SELECT user_id FROM account_tombstones',
  signups: `SELECT id, email_normalized, status, verified_at, activated_user_id, expires_at, password_hash, password_salt,
      link_token_hash, manual_code_hash, continuation_hash, challenge_expires_at FROM pending_signups`,
  ledger: 'SELECT signup_id, step, state, external_ref FROM auth_provisioning_ledger',
  outbox: 'SELECT signup_id, kind, state FROM auth_delivery_outbox',
  emailChanges: 'SELECT state, old_notice_sent_at FROM auth_email_changes',
  vaults: 'SELECT user_id FROM vaults',
  payments: 'SELECT user_id FROM billing_payments',
});

// Tables created by migrations that the P7 preflight may run BEFORE: it runs while 0047 is pending, and the database being
// upgraded can be older than 0043 (production runs 0042). Such a table holds no rows yet, so its section is empty, but only
// while its migration is not applied: an applied migration whose table is missing still fails closed on the query.
const INTRODUCED_BY = Object.freeze({ tombstones: ['account_tombstones', '0043'] });

async function pendingAndAbsent(client, [table, version]) {
  const { rows: [row] } = await client.query(`SELECT to_regclass($1) IS NULL AS absent,
      NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = $2) AS pending`, [`public.${table}`, version]);
  return row.absent && row.pending;
}

async function readAccountPreflightSnapshot(pool) {
  const client = await pool.connect();
  let failed = null;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = { now: (await client.query('SELECT clock_timestamp() AS now')).rows[0].now,
      imports: { sessions: [], tokens: [], notices: [] } };
    for (const [name, sql] of Object.entries(SECTIONS)) {
      const pending = INTRODUCED_BY[name] && await pendingAndAbsent(client, INTRODUCED_BY[name]);
      snapshot[name] = pending ? [] : (await client.query(sql)).rows;
    }
    await client.query('COMMIT');
    return snapshot;
  } catch (error) {
    failed = error;
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(failed ?? undefined);
  }
}

module.exports = { PREFLIGHT_PENDING_TABLES: INTRODUCED_BY, PREFLIGHT_SECTIONS: SECTIONS, readAccountPreflightSnapshot };
