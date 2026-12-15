'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { emailHash, statusForUser } = require('../email-verification-authority');
const { importLegacyEmailVerifications } = require('../scripts/import-legacy-email-verifications.cjs');
const { loadIdentityRows } = require('../scripts/auth-identity-preflight.cjs');
const { analyzeIdentityPreflight } = require('../auth-identity-preflight');

function databaseUrl(base, database) {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

async function main() {
  const base = String(process.env.DATABASE_URL || '');
  if (!base) throw new Error('DATABASE_URL is required for the PostgreSQL identity integration test.');
  const name = `beatgaler_auth_identity_ci_${crypto.randomBytes(5).toString('hex')}`;
  const admin = new Pool({ connectionString: databaseUrl(base, 'postgres'), ssl: false, max: 1 });
  let poolA;
  let poolB;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = databaseUrl(base, name);
    poolA = new Pool({ connectionString: url, ssl: false, max: 4 });
    poolB = new Pool({ connectionString: url, ssl: false, max: 4 });
    await applyMigrations(poolA);

    const nullableOldEmail = await poolA.query(`
      SELECT is_nullable FROM information_schema.columns
      WHERE table_name='auth_email_changes' AND column_name='old_email'
    `);
    assert.equal(nullableOldEmail.rows[0]?.is_nullable, 'YES', 'X-only accounts need the first-email migration');

    await poolA.query("INSERT INTO users(id,username,username_source) VALUES('usr_x_a','pepito','x')");
    await poolA.query("INSERT INTO provider_identities(id,user_id,provider,provider_subject,profile) VALUES('prv_x_a','usr_x_a','x','x-a','{}'::jsonb)");

    // Another pool reads the committed verification row, and an email change invalidates it.
    await poolA.query("UPDATE users SET email='verified@example.com' WHERE id='usr_x_a'");
    await poolA.query(`INSERT INTO user_email_verifications(user_id,email_hash,verified_at)
      VALUES('usr_x_a',$1,now())`, [emailHash('verified@example.com')]);
    const verified = async () => (await statusForUser(poolB, 'usr_x_a')).email_verified;
    assert.equal(await verified(), true);
    await poolA.query("UPDATE users SET email='changed-again@example.com' WHERE id='usr_x_a'");
    assert.equal(await verified(), false);
    assert.equal((await poolA.query("SELECT count(*)::int AS n FROM user_email_verifications WHERE user_id='usr_x_a'")).rows[0].n, 0,
      'the email change trigger must invalidate the old verification row');

    const legacyState = { email_verified: {
      usr_x_a: { email_hash: emailHash('changed-again@example.com'), verified_at: '2026-10-21T12:00:00Z' },
    }, password_overrides: { usr_x_a: { passwordHash: 'test-only' } } };
    let report = analyzeIdentityPreflight({ ...await loadIdentityRows(poolB), lifecycleState: legacyState });
    assert.equal(report.blockers.some(row => row.code === 'PASSWORD_EMAIL_UNVERIFIED' && row.user_ids[0] === 'usr_x_a'), true,
      'legacy JSON alone cannot satisfy the PostgreSQL preflight');
    const dryRun = await importLegacyEmailVerifications(poolA, legacyState, { dryRun: true });
    assert.equal(dryRun.IMPORTED, 0);
    assert.equal((await poolA.query("SELECT count(*)::int AS n FROM user_email_verifications WHERE user_id='usr_x_a'")).rows[0].n, 0);
    const imported = await importLegacyEmailVerifications(poolA, legacyState);
    assert.equal(imported.IMPORTED, 1);
    assert.equal((await importLegacyEmailVerifications(poolA, legacyState)).IMPORTED, 0);
    report = analyzeIdentityPreflight({ ...await loadIdentityRows(poolB),
      lifecycleState: { password_overrides: legacyState.password_overrides } });
    assert.equal(report.blockers.some(row => row.code === 'PASSWORD_EMAIL_UNVERIFIED' && row.user_ids[0] === 'usr_x_a'), false,
      'the PostgreSQL row must satisfy the preflight without legacy JSON');
    console.log('auth identity PostgreSQL integration: PASS');
  } finally {
    if (poolA) await poolA.end();
    if (poolB) await poolB.end();
    // Let pg pools close normally. FORCE can terminate a connection that is
    // still finishing setup and emit an unhandled pool error after PASS.
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`).catch(() => {});
    await admin.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
