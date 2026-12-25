'use strict';

// E5 · P10 (corte, unión 1). Boot contract of the Cloud with PostgreSQL as the ONLY account authority (contract §10.3):
//
//   exclusion → single-Cloud lock + epoch → schema check and P7 preflight (only while 0047 is pending)
//   → migrate (0047 included) → exact schema, tombstones and preflight → compose → listen.
//
// No DATABASE_URL or PostgreSQL unavailable fail before anything listens. Every step is injected so the order is testable; the
// defaults are the product modules. Nothing here retries or reconnects: losing the lock closes the authority and exits.

const { listMigrations, applyMigrations, assertKnownMigrations } = require('./postgres-migrations');
const { analyzeAccountPreflight } = require('./identity-account-preflight');
const { readAccountPreflightSnapshot } = require('./account-preflight-reader');

const AUTHORITY_VERSION = '0047';

function stop(kind, message, code) {
  const error = new Error(`${kind} ${message}`);
  error.code = code;
  return error;
}

// Exclusion: before any connection. Accounts live only in PostgreSQL.
function assertAccountAuthorityConfig(env) {
  if (!String(env?.DATABASE_URL || '').trim()) {
    throw stop('STOP-ENV', 'ACCOUNT_AUTHORITY_POSTGRES_REQUIRED: DATABASE_URL is required.', 'ACCOUNT_AUTHORITY_POSTGRES_REQUIRED');
  }
}

// Versions applied, without changing anything. A missing ledger is a fresh database.
async function readAppliedVersions(pool) {
  const { rows: [{ present }] } = await pool.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
  if (!present) return [];
  return (await pool.query('SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version')).rows;
}

// After migrating: every known migration is applied with its checksum, and nothing unknown (CATALOG_SCHEMA_AHEAD).
async function assertExactSchema(pool, migrations = listMigrations()) {
  await assertKnownMigrations(pool, migrations);
  const applied = new Map((await readAppliedVersions(pool)).map(row => [String(row.version), row.checksum_sha256]));
  const missing = migrations.filter(migration => !applied.has(migration.version)).map(migration => migration.version);
  if (missing.length) {
    throw stop('STOP-ENV', `ACCOUNT_SCHEMA_INCOMPLETE: missing migrations ${missing.join(', ')}.`, 'ACCOUNT_SCHEMA_INCOMPLETE');
  }
  return Object.freeze({ versions: migrations.length });
}

// Counts only. A tombstoned account must have no live session: otherwise the data contradicts the deletion.
async function assertTombstones(pool) {
  const { rows: [row] } = await pool.query(`SELECT count(*)::int AS live FROM auth_sessions s
    JOIN account_tombstones t ON t.user_id = s.user_id WHERE s.expires_at > statement_timestamp()`);
  if (row.live !== 0) {
    throw stop('STOP-DATA', `ACCOUNT_TOMBSTONE_SESSIONS: ${row.live} live sessions of deleted accounts.`, 'ACCOUNT_TOMBSTONE_SESSIONS');
  }
}

function assertPreflight(result) {
  if (result?.status === 'READY') return result;
  const blockers = (result?.blockers ?? []).map(({ code, count }) => `${code}=${count}`).join(', ');
  throw stop(result?.status === 'APPROVAL_REQUIRED' ? 'STOP-APPROVAL' : 'STOP-DATA',
    `ACCOUNT_PREFLIGHT_${result?.status ?? 'INVALID'}: ${blockers || 'no result'}.`, 'ACCOUNT_PREFLIGHT_BLOCKED');
}

async function defaultClosePools(pools) {
  await Promise.allSettled(Object.values(pools ?? {}).filter(pool => typeof pool?.end === 'function').map(pool => pool.end()));
}

// Runs the boot contract up to (not including) listen. Returns what the caller needs to compose and serve.
async function bootAccountAuthority({
  env, openPools, acquireGuard, compose, onLost, log = () => {}, closePools = defaultClosePools,
  migrations = listMigrations(), migrate = applyMigrations, readApplied = readAppliedVersions,
  readPreflight = readAccountPreflightSnapshot, analyzePreflight = analyzeAccountPreflight,
  exactSchema = assertExactSchema, tombstones = assertTombstones,
}) {
  assertAccountAuthorityConfig(env);
  const steps = [];
  const pools = await openPools();
  const { pool } = pools;
  let guard = null;
  let authority = null;
  let lost = false;
  try {
    guard = await acquireGuard({ onLost: () => {
      lost = true;
      authority?.close('CLOUD_AUTHORITY_LOCK_LOST');
      onLost();
    } });
    if (!/^[0-9a-f]{32}$/.test(String(guard?.epoch))) throw stop('STOP-ENV', 'CLOUD_AUTHORITY_EPOCH_MISSING.', 'CLOUD_AUTHORITY_EPOCH_MISSING');
    steps.push('lock');

    // Schema check before migrating: a database ahead of this binary stops here, and while 0047 is pending on a
    // database that already holds accounts, P7 classifies every row first.
    const applied = new Set((await readApplied(pool)).map(row => String(row.version)));
    const known = new Set(migrations.map(migration => migration.version));
    const ahead = [...applied].filter(version => !known.has(version));
    if (ahead.length) {
      throw stop('STOP-ENV', `CATALOG_SCHEMA_AHEAD: the database has migrations this binary does not know (${ahead.join(', ')}).`,
        'CATALOG_SCHEMA_AHEAD');
    }
    steps.push('schema');
    if (applied.size > 0 && !applied.has(AUTHORITY_VERSION)) {
      const result = assertPreflight(analyzePreflight(await readPreflight(pool)));
      log(`[control-plane] account preflight before ${AUTHORITY_VERSION}: ${JSON.stringify(result.counts)}`);
      steps.push('preflight');
    }
    guard.assertHeld();
    const migrated = await migrate(pool, migrations);
    steps.push('migrate');
    guard.assertHeld();
    await exactSchema(pool, migrations);
    await tombstones(pool);
    steps.push('tombstones');
    guard.assertHeld();
    authority = await compose({ ...pools, epoch: guard.epoch });
    if (lost) authority.close('CLOUD_AUTHORITY_LOCK_LOST');
    guard.assertHeld();
    steps.push('compose');
    return Object.freeze({ ...pools, guard, authority, migrations: migrated, steps: Object.freeze(steps) });
  } catch (error) {
    authority?.close('BOOT_FAILED');
    await closePools(pools).catch(() => {});
    throw Object.assign(error, { bootSteps: [...steps] });
  }
}

// Explicit injection for tests only (X80-C §3 «puerto memoria por inyección explícita en composición del server.js
// real»): a test hands the boot of server.js a function that returns `{ authority }` (the P8-A memory port composed like
// identity-authority) instead of opening PostgreSQL. It is consumed once, and refused outright in production.
let injected = null;

function injectAccountAuthorityForTests(boot, env) {
  if (!env || typeof env !== 'object') throw new TypeError('The environment of the injected boot is required.');
  if (String(env?.NODE_ENV || '').trim().toLowerCase() === 'production') {
    throw stop('STOP-ENV', 'ACCOUNT_AUTHORITY_INJECTION_REFUSED: no injected authority in production.',
      'ACCOUNT_AUTHORITY_INJECTION_REFUSED');
  }
  if (typeof boot !== 'function') throw new TypeError('An injected account authority boot must be a function.');
  injected = boot;
}

// The boot server.js runs: the injected one (consumed once, never in production) or the PostgreSQL contract above.
function takeAccountAuthorityBoot(env) {
  const boot = injected;
  injected = null;
  if (!boot) return bootAccountAuthority;
  if (String(env?.NODE_ENV || '').trim().toLowerCase() === 'production') {
    throw stop('STOP-ENV', 'ACCOUNT_AUTHORITY_INJECTION_REFUSED: no injected authority in production.',
      'ACCOUNT_AUTHORITY_INJECTION_REFUSED');
  }
  return boot;
}

module.exports = { AUTHORITY_VERSION, assertAccountAuthorityConfig, assertExactSchema, assertPreflight, assertTombstones,
  bootAccountAuthority, injectAccountAuthorityForTests, readAppliedVersions, takeAccountAuthorityBoot };
