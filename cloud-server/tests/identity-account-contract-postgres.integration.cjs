'use strict';

// E5 · P9-B. The common port suite (identity-account-contract.cjs) on PostgreSQL, with the real modules composed by
// identity-accounts.js. It creates its own database with a random name on the server the runner verified, applies every
// migration, and drops it at the end. Run only through `node scripts/run-cloud-tests.mjs --integration`.
//
// The pool has ONE client: a command that opened a second client while holding the first would wait and fail by timeout,
// so a nested connection cannot pass unseen. The OAuth guard epoch is held by a separate client, like the single Cloud.
// OAuth runs the real P5 engine (oauth-flows) with an injected cookie proof and readStart from PostgreSQL. `loseNextCommit` makes
// the next COMMIT of a port command lose its acknowledgement (applied or rolled back), so ev and the seal decide in PG.
const { randomBytes } = require('node:crypto');
const { Client, Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sha256String } = require('../auth-helpers');
const { createIdentityTransactions } = require('../identity-transaction');
const { createPostgresAccounts } = require('../identity-accounts');
const { createOAuthStart } = require('../identity-oauth-evidence');
const { createOAuthFlows } = require('../oauth-flows');
const { createIdentityVaults } = require('../identity-vaults');
const { deterministicId } = require('../identity-primitives');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { FIXTURE_FEATURES, POSTGRES_PENDING, defineAccountContract } = require('./identity-account-contract.cjs');

const GUARD_KEY = "x'424753434c4f5544'::bigint";
const state = {};

function databaseUrl(base, name) {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

async function admin(work) {
  const client = new Client({ connectionString: databaseUrl(state.base, 'postgres'), ssl: false });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function setup() {
  state.base = runnerDatabase().url;
  state.name = `bg_p9b_${randomBytes(6).toString('hex')}`;
  await admin(client => client.query(`CREATE DATABASE "${state.name}"`));
  state.created = true;
  const url = databaseUrl(state.base, state.name);
  state.pool = new Pool({ connectionString: url, ssl: false, max: 1, connectionTimeoutMillis: 3000 });
  await applyMigrations(state.pool);
  state.epoch = randomBytes(16).toString('hex');
  state.guard = new Client({ connectionString: url, ssl: false,
    application_name: `beatgaler-single-cloud-guard:${state.epoch}` });
  await state.guard.connect();
  await state.guard.query(`SELECT pg_advisory_lock(${GUARD_KEY})`);
  state.keyring = { key: randomBytes(32), keyVersion: 1 };
  state.pepper = randomBytes(32).toString('hex');
}

async function teardown() {
  await state.guard?.end().catch(() => {});
  await state.pool?.end().catch(() => {});
  if (state.created) await admin(client => client.query(`DROP DATABASE IF EXISTS "${state.name}" WITH (FORCE)`));
}

// The executor's pool, with one armed COMMIT that loses its acknowledgement after committing or rolling back.
const lossy = { armed: null };
const lossyPool = {
  async connect() {
    const client = await state.pool.connect();
    return {
      query(arg, values) {
        if (arg === 'COMMIT' && lossy.armed !== null) {
          const applied = lossy.armed;
          lossy.armed = null;
          return client.query(applied ? 'COMMIT' : 'ROLLBACK').then(() => {
            throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
          });
        }
        return client.query(arg, values);
      },
      release: error => client.release(error),
      on: (...args) => client.on(...args),
      removeListener: (...args) => client.removeListener(...args),
    };
  },
  query: (sql, values) => state.pool.query(sql, values),
};

function open(oauthFlows, alerts) {
  return createPostgresAccounts({ pool: state.pool, transactions: createIdentityTransactions({ pool: lossyPool }),
    keyring: state.keyring, signupPepper: state.pepper, oauthFlows, providerRegistrationOpen: true,
    alert: event => alerts.push(event) });
}

const hex = bytes => randomBytes(bytes).toString('hex');
const q = (sql, values) => state.pool.query(sql, values);

const seed = {
  async user({ username, email, password = null, verified = true, exactName = null, usernameSource = 'beatgaler' }) {
    const id = `usr_${hex(8)}`;
    await q(`INSERT INTO users (id, username, username_source, email, password_hash, password_hash_algorithm, password_salt)
      VALUES ($1, $2, $7, $3, $4, $5, $6)`, [id, exactName ?? `${username}#${String(Number.parseInt(hex(2), 16) % 10_000)
      .padStart(4, '0')}`, email, password?.hash ?? null, password?.algorithm ?? null, password?.salt ?? null,
    usernameSource]);
    if (verified && email) {
      await q(`INSERT INTO user_email_verifications (user_id, email_hash, verified_at) VALUES ($1, $2, now())`,
        [id, sha256String(email.trim().toLowerCase())]);
    }
    return id;
  },
  // A live reservation of `token` (5 minutes) on an installation without owner.
  async reservation(installationId, token) {
    await q(`INSERT INTO account_installations (installation_id, reserved_by, reserved_until)
      VALUES ($1, $2, clock_timestamp() + interval '5 minutes')`, [installationId, token]);
  },
  async installation(userId, installationId) {
    await q('INSERT INTO account_installations (installation_id, user_id, linked_at) VALUES ($1, $2, now())',
      [installationId, userId]);
  },
  async vault(userId, { title = null } = {}) {
    await q('INSERT INTO vaults (id, user_id, title) VALUES ($1, $2, $3)', [deterministicId('vlt', userId), userId, title]);
  },
  async capability(userId, sessionHash) {
    const hash = hex(32);
    await q(`INSERT INTO direct_capabilities (capability_hash, internal_operation_id, user_id, tenant_id, installation_id,
        auth_session_hash, session_id, generation, vault_scope, operation_type, object_scope, status, issued_at, expires_at)
      VALUES ($1, $2, $3, $3, 'install-capability', $4, 'session', 1, 'vault', 'upload', '{}'::jsonb, 'ACTIVE', now(),
        now() + interval '1 hour')`, [hash, `op_${hex(8)}`, userId, sessionHash]);
    return hash;
  },
  async provider(userId, provider, subject) {
    await q(`INSERT INTO provider_identities (id, user_id, provider, provider_subject, profile)
      VALUES ($1, $2, $3, $4, '{}'::jsonb)`, [`prv_${hex(8)}`, userId, provider, subject]);
  },
  async token(userId, { expired }) {
    const hash = hex(32);
    await q(`INSERT INTO account_tokens (token_hash, user_id, kind, issued_at, expires_at)
      VALUES ($1, $2, 'password_reset', now() - interval '2 hours', now() + ($3::int * interval '1 hour'))`,
    [hash, userId, expired ? -1 : 1]);
    return hash;
  },
};

defineAccountContract({ name: 'postgres', pending: POSTGRES_PENDING, features: FIXTURE_FEATURES, setup, teardown,
  create: async () => {
    lossy.armed = null;
    const oauth = createOAuthFlows({ proveCookie: ({ proof }) => typeof proof === 'string' && proof.length > 0,
      readStart: createOAuthStart(state.pool, state.epoch) });
    return fixture(oauth);
  } });

function fixture(oauth) {
  const alerts = [];
  return {
    locks: true,
    alerts,
    port: open(oauth, alerts),
    reopen: () => open(oauth, alerts),
    oauth,
    seed,
    epoch: state.epoch,
    loseNextCommit: applied => { lossy.armed = applied === true; },
    emailChangeAttempts: async userId => (await q('SELECT attempt_count FROM auth_email_changes WHERE user_id = $1',
      [userId])).rows[0]?.attempt_count ?? null,
    signupFailures: async signupId => (await q('SELECT challenge_failures FROM pending_signups WHERE id = $1', [signupId]))
      .rows[0]?.challenge_failures ?? null,
    installationOwner: async installationId => (await q(
      'SELECT user_id FROM account_installations WHERE installation_id = $1', [installationId])).rows[0]?.user_id ?? null,
    vaults: createIdentityVaults({ pool: state.pool, transactions: createIdentityTransactions({ pool: state.pool }) }),
    notices: async userId => (await q('SELECT type, details FROM account_notices WHERE user_id = $1 ORDER BY created_at, id',
      [userId])).rows,
    capabilityStatus: async hash => (await q('SELECT status FROM direct_capabilities WHERE capability_hash = $1', [hash]))
      .rows[0]?.status ?? null,
    ageSession: async (sessionHash, { startedMsAgo, expiresInMs }) => {
      await q(`UPDATE auth_sessions SET created_at = statement_timestamp() - interval '1 millisecond' * $2,
        expires_at = statement_timestamp() + interval '1 millisecond' * $3 WHERE session_key_hash = $1`,
      [sessionHash, startedMsAgo, expiresInMs]);
    },
    // E2: ages the account's reset code and email-change request past their expiry (sql feature).
    expireAccountCodes: async userId => {
      await q(`UPDATE account_tokens SET issued_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
        WHERE user_id = $1 AND kind = 'password_reset'`, [userId]);
      await q("UPDATE auth_email_changes SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [userId]);
    },
    tokenExists: async hash => (await q('SELECT 1 FROM account_tokens WHERE token_hash = $1', [hash])).rowCount === 1,
  };
}
