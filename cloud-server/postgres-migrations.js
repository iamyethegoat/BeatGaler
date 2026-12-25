'use strict';

const { sha256Bytes: sha256 } = require('./auth-helpers');
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const MIGRATION_NAME_RE = /^\d{4}_[a-z0-9_]+\.sql$/;
const MIGRATION_LOCK_KEY = 'beatgaler:postgres-migrations:v1';

function migrationChecksums(sql) {
  const lfSql = sql.replace(/\r\n/g, '\n');
  return {
    canonical: sha256(lfSql),
    crlf: sha256(lfSql.replace(/\n/g, '\r\n')),
  };
}

function listMigrations(dir = MIGRATIONS_DIR) {
  const names = fs.readdirSync(dir)
    .filter(name => name.endsWith('.sql'))
    .sort();

  for (const name of names) {
    if (!MIGRATION_NAME_RE.test(name)) {
      throw new Error(`Invalid PostgreSQL migration filename: ${name}`);
    }
  }

  const versions = new Set();
  return names.map(name => {
    const version = name.slice(0, 4);
    if (versions.has(version)) {
      throw new Error(`Duplicate PostgreSQL migration version: ${version}`);
    }
    versions.add(version);
    const filePath = path.join(dir, name);
    const sql = fs.readFileSync(filePath, 'utf8');
    if (!/^\s*BEGIN;/i.test(sql) || !/COMMIT;\s*$/i.test(sql)) {
      throw new Error(`Migration must be transaction-bounded: ${name}`);
    }
    return Object.freeze({
      version,
      name,
      path: filePath,
      sql,
      checksumSha256: migrationChecksums(sql).canonical,
    });
  });
}

function migrationBody(sql) {
  const withoutBegin = String(sql).replace(/^\s*BEGIN;\s*/i, '');
  const withoutCommit = withoutBegin.replace(/\s*COMMIT;\s*$/i, '');
  if (withoutCommit === withoutBegin) throw new Error('Migration is missing terminal COMMIT.');
  return withoutCommit.trim();
}

async function ensureMigrationLedger(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      checksum_sha256 text NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function applyMigrations(pool, migrations = listMigrations()) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('PostgreSQL pool with connect() is required.');
  const client = await pool.connect();
  const applied = [];
  const skipped = [];
  let locked = false;
  try {
    // Serialize the very first bootstrap too. CREATE TABLE IF NOT EXISTS is not
    // sufficient when two fresh server instances concurrently create the same
    // relation/type in PostgreSQL's catalogs.
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
    locked = true;
    await ensureMigrationLedger(client);

    for (const migration of migrations) {
      const checksums = migrationChecksums(migration.sql);
      const existing = await client.query(
        'SELECT checksum_sha256 FROM schema_migrations WHERE version = $1',
        [migration.version],
      );
      if (existing.rows.length) {
        if (existing.rows[0].checksum_sha256 !== checksums.canonical
          && existing.rows[0].checksum_sha256 !== checksums.crlf) {
          throw new Error(`Applied migration ${migration.version} checksum mismatch.`);
        }
        skipped.push(migration.version);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(migrationBody(migration.sql));
        await client.query(
          'INSERT INTO schema_migrations(version, checksum_sha256) VALUES ($1, $2)',
          [migration.version, checksums.canonical],
        );
        await client.query('COMMIT');
        applied.push(migration.version);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }

    return Object.freeze({ applied, skipped });
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]);
    } finally {
      client.release();
    }
  }
}

// T16 (NATIVO r2.1 §11): un binario más viejo que la DB no arranca. Si schema_migrations contiene versiones que este código no conoce,
// se lanza CATALOG_SCHEMA_AHEAD y el arranque se niega (fail-closed). No modifica la DB.
async function assertKnownMigrations(pool, migrations = listMigrations()) {
  if (!pool || typeof pool.query !== 'function') throw new Error('PostgreSQL pool with query() is required.');
  const known = new Set(migrations.map((m) => m.version));
  const rows = (await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows;
  const unknown = rows.map((r) => String(r.version)).filter((v) => !known.has(v));
  if (unknown.length) {
    const error = new Error(`CATALOG_SCHEMA_AHEAD: the database has migrations this binary does not know (${unknown.join(', ')}); refusing to start with an older binary.`);
    error.code = 'CATALOG_SCHEMA_AHEAD'; error.unknown = unknown;
    throw error;
  }
  return Object.freeze({ known: known.size, applied: rows.length, unknown: [] });
}

module.exports = {
  MIGRATIONS_DIR,
  MIGRATION_LOCK_KEY,
  listMigrations,
  migrationBody,
  applyMigrations,
  assertKnownMigrations,
};
