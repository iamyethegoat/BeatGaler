'use strict';
// The number of each account (0128, 0130): in the order they joined, from 0, given once and never again. Against the throwaway PostgreSQL that
// `node scripts/run-cloud-tests.mjs --integration` creates for this file (DATABASE_URL).
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations, listMigrations } = require('../postgres-migrations');

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
test.after(() => pool.end());
const numberOf = async (id) => (await pool.query('SELECT member_number FROM users WHERE id = $1', [id])).rows[0].member_number;

test('the accounts of before are numbered by the day they joined; new ones follow, once their sign-up is complete', async () => {
  await applyMigrations(pool, listMigrations().filter(({ version }) => version < '0128'));
  await pool.query(`INSERT INTO users(id, provisional_id, created_at) VALUES
    ('third', NULL, '2026-12-09'), ('first', NULL, '2026-12-04'), ('closed', NULL, '2026-12-05'), ('second', NULL, '2026-12-07'), ('waiting', 'signup:waiting', '2026-12-06')`);
  await pool.query("UPDATE users SET username = 'goat#4821', username_source = 'beatgaler' WHERE id = 'second'");
  await pool.query("INSERT INTO account_tombstones(user_id, source, deleted_at) VALUES ('closed', 'ACCOUNT_DELETE', now())");
  await applyMigrations(pool);
  assert.deepEqual(await Promise.all(['first', 'second', 'third', 'closed', 'waiting'].map(numberOf)), [0, 1, 2, null, null]);

  await pool.query("INSERT INTO users(id, username) VALUES ('fourth', 'fourth')");
  await pool.query("UPDATE users SET provisional_id = NULL WHERE id = 'waiting'");
  assert.deepEqual([await numberOf('fourth'), await numberOf('waiting')], [3, 4]);

  await pool.query("UPDATE users SET provisional_id = NULL, username = 'renamed' WHERE id = 'fourth'");
  assert.equal(await numberOf('fourth'), 3, 'the number never changes');
  await pool.query("DELETE FROM users WHERE id = 'waiting'");
  await pool.query("INSERT INTO users(id) VALUES ('sixth')");
  assert.equal(await numberOf('sixth'), 5, 'the number of an account that left is not given again');

  const together = Array.from({ length: 12 }, (_, i) => `t${i}`);
  await Promise.all(together.map((id) => pool.query('INSERT INTO users(id) VALUES ($1)', [id])));
  assert.deepEqual((await Promise.all(together.map(numberOf))).sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 6));
});

test('the name of an account carries its number, whoever writes it', async () => {
  const nameOf = async (id) => (await pool.query('SELECT username FROM users WHERE id = $1', [id])).rows[0].username;
  assert.equal(await nameOf('second'), 'goat#1', 'the 4 digits of before');
  await pool.query("UPDATE users SET username = 'mika#0042' WHERE id = 'second'");
  assert.equal(await nameOf('second'), 'mika#1');
  await pool.query("INSERT INTO users(id, provisional_id) VALUES ('joining', 'signup:joining')");
  await pool.query("UPDATE users SET provisional_id = NULL, username = 'nine#9999' WHERE id = 'joining'");
  assert.equal(await nameOf('joining'), `nine#${await numberOf('joining')}`);
  await pool.query("UPDATE users SET username = 'goat17' WHERE id = 'second'");
  assert.equal(await nameOf('second'), 'goat17', 'an X username is written as it is');
  await pool.query("UPDATE users SET username = 'gone#1234' WHERE id = 'closed'");
  assert.deepEqual([await nameOf('closed'), await numberOf('closed')], ['gone#1234', null], 'a closed account takes no number');
});
