'use strict';
// Las comprobaciones de entrada del catálogo: qué pasa, y con qué código y motivo se rechaza lo demás.
const test = require('node:test');
const assert = require('node:assert/strict');
const { HASH_RE, isText, isDoorToken, iso, requireMatch, versionOf } = require('../../catalog/inputs');
const { ownerUnavailable, CatalogAuthorityError } = require('../../catalog/authority');
const { CatalogQueryError } = require('../../catalog/cursor');

const rejects = (fn, status, reason) => assert.throws(fn, (e) => e.status === status && (reason === null || e.detail.reason === reason));

test('textos, tokens de puerta y fechas', () => {
  assert.deepEqual([isText('a'), isText('x'.repeat(256)), isText(''), isText('x'.repeat(257)), isText(7)], [true, true, false, false, false]);
  assert.deepEqual([15, 16, 512, 513].map((n) => isDoorToken('t'.repeat(n))), [false, true, true, false]);
  assert.equal(isDoorToken(null), false);
  assert.deepEqual([iso(null), iso(undefined), iso(new Date(0))], [null, null, '1970-01-01T00:00:00.000Z']);
});

test('requireMatch devuelve el valor o 400 con su motivo; versionOf pide la versión (428) y la quiere decimal (400)', () => {
  const hash = 'a'.repeat(64);
  assert.equal(requireMatch(hash, HASH_RE, 'HASH'), hash);
  for (const bad of ['zz', undefined, null, 5, [hash]]) rejects(() => requireMatch(bad, HASH_RE, 'HASH'), 400, 'HASH');
  assert.deepEqual([versionOf('12'), versionOf(3)], ['12', '3']);
  for (const none of [null, undefined]) assert.throws(() => versionOf(none), { code: 'PRECONDITION_REQUIRED', status: 428 });
  for (const bad of ['0', '01', '-1', 'x', '']) rejects(() => versionOf(bad), 400, 'EXPECTED_VERSION');
});

test('ownerUnavailable: solo un 404 o un 409 del catálogo; lo demás sigue siendo un error', () => {
  assert.equal(ownerUnavailable(new CatalogAuthorityError('X', 409, 'x')), true);
  assert.equal(ownerUnavailable(new CatalogQueryError('X', 404, 'x')), true);
  assert.equal(ownerUnavailable(new CatalogAuthorityError('X', 503, 'x')), false);
  assert.equal(ownerUnavailable(Object.assign(new Error('x'), { status: 404 })), false);
});
