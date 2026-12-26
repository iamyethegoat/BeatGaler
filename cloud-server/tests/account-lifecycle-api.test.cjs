'use strict';

// Deleting an account is covered by account-lifecycle.test.cjs on the memory port.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('static guard: Cloud production code has no _test member accesses', () => {
  const result = spawnSync('git', [
    'grep', '-nE', String.raw`(\.\s*_test\b|\[\s*['"]_test['"]\s*\])`,
    '--', 'cloud-server/*.js', 'cloud-server/*.cjs', 'cloud-server/*.mjs', ':!cloud-server/tests',
  ], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 1, result.stdout || result.stderr);
});
