'use strict';

const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations.js');
const { createPostgresPool } = require('../postgres-runtime-config.js');
const { importLegacyControlPlane, buildLegacyRows } = require('../legacy-import-executor.js');
const { exportLegacyAccounts } = require('../legacy-exporter.js');
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope.js');

const env = {
  ...process.env,
  BEATGALER_POSTGRES_ENABLED: 'true',
  BEATGALER_POSTGRES_SSL_MODE: 'disable',
  BEATGALER_POSTGRES_POOL_MAX: '8',
  DATABASE_URL: process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/beatgaler_ci',
};

const poolA = createPostgresPool(Pool, env);
const poolB = createPostgresPool(Pool, env);
const key = Buffer.alloc(32, 9);
const seal = (plaintext, { aad }) => encryptSecretForStorage(plaintext, { key, keyVersion: 7, aad });
const unseal = (stored, { aad }) => decryptSecretFromStorage(stored, { resolveKey: () => key, aad });

async function main() {
  await poolA.query('DROP SCHEMA public CASCADE');
  await poolA.query('CREATE SCHEMA public');

  const migrations = require('../postgres-migrations.js').listMigrations();
  const [raceA, raceB] = await Promise.all([
    applyMigrations(poolA),
    applyMigrations(poolB),
  ]);
  const appliedTotal = raceA.applied.length + raceB.applied.length;
  assert.equal(appliedTotal, migrations.length, 'each migration must be applied exactly once across racing runners');
  assert.equal(raceA.skipped.length + raceB.skipped.length, migrations.length, 'the second runner should skip already-applied migrations');

  const third = await applyMigrations(poolA);
  assert.deepEqual(third.applied, []);
  assert.deepEqual(third.skipped, migrations.map(item => item.version));

  const ledger = await poolA.query('SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version');
  assert.deepEqual(ledger.rows.map(row => row.version), migrations.map(item => item.version));
  assert(ledger.rows.every(row => /^[0-9a-f]{64}$/.test(row.checksum_sha256)));

  const auth = {
    users: [{
      id: 'live-u1',
      username: 'liveproducer',
      usernameSource: 'beatgaler',
      email: 'live@example.com',
      passwordSalt: '11'.repeat(16),
      passwordHash: '22'.repeat(64),
      createdAt: 1000,
      storageChatId: '-1005001',
      storageChatTitle: 'Live Vault',
      storageCreatedAt: 2000,
      mfaSecret: 'LIVE-TOTP-SECRET',
      providers: {
        google: {
          id: 'google-live-1',
          accessToken: 'LIVE-ACCESS-SECRET',
          refreshToken: 'LIVE-REFRESH-SECRET',
          tokenExpiresAt: 999999,
        },
      },
      planState: { basePlanId: 'paid_entry', grants: [] },
    }],
    sessions: {
      ['a'.repeat(64)]: { userId: 'live-u1', createdAt: 1000, expiresAt: 900000 },
    },
  };

  const countsA = await importLegacyControlPlane(poolA, auth, { encryptSecretForStorage: seal });
  const countsB = await importLegacyControlPlane(poolA, auth, { encryptSecretForStorage: seal });
  assert.deepEqual(countsA, countsB, 're-import must be deterministic in row counts');

  const users = await poolA.query('SELECT id, username, password_hash, password_salt FROM users WHERE id=$1', ['live-u1']);
  assert.equal(users.rows.length, 1);
  assert.equal(users.rows[0].username, 'liveproducer');
  assert.equal(users.rows[0].password_hash, '22'.repeat(64));
  assert.equal(users.rows[0].password_salt, '11'.repeat(16));

  const sessions = await poolA.query('SELECT session_key_hash FROM auth_sessions WHERE user_id=$1', ['live-u1']);
  assert.equal(sessions.rows.length, 1);
  assert.equal(sessions.rows[0].session_key_hash, 'a'.repeat(64));

  const provider = (await poolA.query(`SELECT access_token_ciphertext, access_token_nonce, refresh_token_ciphertext,
      refresh_token_nonce, secret_key_version FROM provider_identities WHERE user_id=$1`, ['live-u1'])).rows[0];
  assert(Buffer.isBuffer(provider.access_token_ciphertext));
  assert(!provider.access_token_ciphertext.includes(Buffer.from('LIVE-ACCESS-SECRET')));
  assert.equal(decryptSecretFromStorage({
    ciphertext: provider.access_token_ciphertext,
    nonce: provider.access_token_nonce,
    keyVersion: provider.secret_key_version,
  }, { resolveKey: () => key, aad: 'provider:google:live-u1:access' }), 'LIVE-ACCESS-SECRET');

  const mfa = (await poolA.query('SELECT secret_ciphertext, secret_nonce, secret_key_version FROM mfa_factors WHERE user_id=$1', ['live-u1'])).rows[0];
  assert.equal(decryptSecretFromStorage({
    ciphertext: mfa.secret_ciphertext,
    nonce: mfa.secret_nonce,
    keyVersion: mfa.secret_key_version,
  }, { resolveKey: () => key, aad: 'mfa:live-u1:totp' }), 'LIVE-TOTP-SECRET');

  // INDEX-era ledger rows that production databases still hold: postgres-restore.verify.cjs checks they survive the
  // dump/restore drill (2 operations, the rev-2 observation and the orphan debt referencing it).
  const vault = (await poolA.query('SELECT id FROM vaults WHERE user_id=$1', ['live-u1'])).rows[0];
  const indexRef = 'c'.repeat(64);
  await poolA.query(`INSERT INTO direct_operations(id,idempotency_key,vault_id,operation_type,state,produced_object_ids)
    VALUES ('op-orphan-live','op-orphan-live-key',$1,'upload','EXTERNAL_EFFECT','["message-kept","message-orphan"]'::jsonb),
           ('op-good-live','op-good-live-key',$1,'replace_asset','COMMITTED','["message-new"]'::jsonb)`, [vault.id]);
  await poolA.query(`INSERT INTO index_observations(vault_id,pinned_message_id,revision,manifest_sha256)
    VALUES ($1,'index-msg-2','rev-2',$2)`, [vault.id, indexRef]);
  await poolA.query(`INSERT INTO garbage_journal(id,idempotency_key,vault_id,operation_id,object_kind,object_id,reason,state,
      index_commit_ref,completed_at)
    VALUES ('gc-live-1','gc-live-key-1',$1,NULL,'media','message-777','orphan_upload','done','index-rev-live-1',now()),
           ('gc-orphan-live','gc-orphan-live-key',$1,'op-orphan-live','media','message-orphan','orphan_upload','pending',$2,NULL)`,
  [vault.id, indexRef]);

  // Simulate an authoritative PG write after migration, then prove rollback export retains it and decrypts recoverable secrets.
  await poolA.query("INSERT INTO users(id,username,email,created_at,updated_at) VALUES('postcut-u2','postcut','postcut@example.com',now(),now())");
  await poolA.query("INSERT INTO entitlements(id,user_id,plan_id,source,starts_at) VALUES('postcut-ent','postcut-u2','highest_paid','base_plan',now())");
  const exported = await exportLegacyAccounts(poolA, { decryptSecretFromStorage: unseal });
  const exportedU1 = exported.users.find(user => user.id === 'live-u1');
  const exportedU2 = exported.users.find(user => user.id === 'postcut-u2');
  assert(exportedU1 && exportedU2, 'rollback export must retain pre- and post-cutover users');
  assert.equal(exportedU1.providers.google.accessToken, 'LIVE-ACCESS-SECRET');
  assert.equal(exportedU1.providers.google.refreshToken, 'LIVE-REFRESH-SECRET');
  assert.equal(exportedU1.mfaSecret, 'LIVE-TOTP-SECRET');
  assert.equal(exportedU2.planState.basePlanId, 'highest_paid');
  assert.equal(exported.sessions['a'.repeat(64)].userId, 'live-u1');
  const rollbackRows = buildLegacyRows(exported);
  assert.equal(rollbackRows.users.length, 2, 'legacy-compatible rollback state must validate through importer mapping');

  // The session-era cap of four active leases per transport bot was retired by migration 0010.
  // Five simultaneous ACTIVE leases must now be accepted; operational backpressure is a separate concern.
  await poolA.query("INSERT INTO transport_bots(id) VALUES('bot-live-cap')");
  for (let i = 1; i <= 5; i += 1) {
    const userId = `cap-u${i}`;
    const vaultId = `cap-v${i}`;
    await poolA.query('INSERT INTO users(id, created_at, updated_at) VALUES($1, now(), now())', [userId]);
    await poolA.query('INSERT INTO vaults(id,user_id,telegram_chat_id,created_at,updated_at) VALUES($1,$2,$3,now(),now())', [vaultId, userId, `cap-chat-${i}`]);
    await poolA.query(`INSERT INTO direct_leases(id,transport_bot_id,vault_id,installation_id,generation,credential_version,status,started_at,last_heartbeat_at)
      VALUES($1,'bot-live-cap',$2,$3,1,1,'ACTIVE',now(),now())`, [`cap-l${i}`, vaultId, `cap-install-${i}`]);
  }
  const activeLeaseCount = (await poolA.query(
    "SELECT COUNT(*)::int AS n FROM direct_leases WHERE transport_bot_id='bot-live-cap' AND status='ACTIVE'",
  )).rows[0].n;
  assert.equal(activeLeaseCount, 5, 'PostgreSQL must not enforce an architectural four-active-lease cap');

  // Run the new authority cutover against its own isolated PostgreSQL database so
  // this check cannot mutate the recovery dataset above.
  execFileSync(process.execPath, [path.join(__dirname, 'postgres-cutover.integration.cjs')], {
    stdio: 'inherit',
    env,
  });

  console.log('PASS live PostgreSQL: migrations, encrypted import/export, no artificial four-lease cap, controlled authority cutover');
}

main()
  .finally(async () => { await Promise.allSettled([poolA.end(), poolB.end()]); })
  .catch(error => { console.error(error); process.exitCode = 1; });
