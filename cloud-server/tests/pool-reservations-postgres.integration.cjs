'use strict';

// Las reservas del pool en PostgreSQL efímero. Solo con el runner y su centinela.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { applyMigrations } = require('../postgres-migrations');
const { openAccounts, passwordProof, seedAccount } = require('./helpers/identity-postgres.cjs');

async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 2, connectionTimeoutMillis: 3000 });
  try {
    await applyMigrations(pool);
    const account = await seedAccount(pool, 'limits', 501);
    const other = await seedAccount(pool, 'limits-other', 502);
    const { accounts, sessions } = openAccounts(pool);
    const proof = await passwordProof(accounts, account);
    const otherProof = await passwordProof(accounts, other);
    const issue = (installationId, accountProof = proof) => sessions.issue({ userId: accountProof.userId, proof: accountProof, installationId });
    await pool.query(`INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at)
      SELECT md5(n::text) || md5(n::text),$1,now()-n*interval '1 second',
        CASE WHEN n=501 THEN now()-interval '1 second' ELSE now()+interval '1 day' END
      FROM generate_series(1,501) n`, [account.id]);
    // With only one pool slot free, issue must complete using its own transaction client.
    const held = await pool.connect();
    try {
      assert.match(await issue(), /^[A-Za-z0-9_-]{43}$/);
    } finally {
      held.release();
    }
    const trimmed = (await pool.query('SELECT count(*)::int AS count FROM auth_sessions WHERE user_id=$1', [account.id])).rows[0].count;
    const old = (await pool.query("SELECT count(*)::int AS count FROM auth_sessions WHERE session_key_hash IN (repeat(md5('500'),2),repeat(md5('501'),2))")).rows[0].count;

    await pool.query(`INSERT INTO account_installations(installation_id,user_id,linked_at)
      SELECT 'seed-' || n,$1,now() FROM generate_series(1,999) n`, [account.id]);
    const outcomes = await Promise.allSettled(['new-a','new-b'].map(installationId => issue(installationId)));
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(item => item.status === 'rejected').reason.code, 'INSTALLATION_LIMIT');
    await issue('seed-1');
    await assert.rejects(issue('seed-1', otherProof), { code: 'INSTALLATION_CONFLICT' });
    await assert.rejects(issue('x'.repeat(161), otherProof), { code: 'INSTALLATION_ID_INVALID' });
    assert.deepEqual({ trimmed, old }, { trimmed: 500, old: 0 }, 'S1 removes expired and oldest sessions');
    console.log('pool-reservations-postgres: PASS');
  } finally {
    await pool.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
