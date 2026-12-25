'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomSecret, secretHash, sameHash, remainingMs } = require('../oauth-flow-primitives');

test('OAuth secrets use exactly 256 random bits and base64url', () => {
  const secret = randomSecret(size => {
    assert.equal(size, 32);
    return Buffer.alloc(size, 255);
  });
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Buffer.from(secret, 'base64url'), Buffer.alloc(32, 255));
  assert.throws(() => randomSecret(() => Buffer.alloc(31)), TypeError);
});

test('Flow cookie hashes are SHA-256 and equality rejects malformed and unequal values', () => {
  const hash = secretHash('abc');
  assert.equal(hash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sameHash(hash, secretHash('abc')), true);
  for (const different of [hash.slice(1), hash.toUpperCase(), 'q'.repeat(64), 'x' + hash, null, secretHash('abd')]) {
    assert.equal(sameHash(hash, different), false);
  }
  assert.throws(() => secretHash(''), TypeError);
});

test('time remaining uses the injected observation and excludes the exact deadline', () => {
  assert.deepEqual([9, 10, 11, 19, 20, 21].map(now => remainingMs({ startedAt: 10, now, limitMs: 10 })),
    [10, 10, 9, 1, 0, 0]);
});
