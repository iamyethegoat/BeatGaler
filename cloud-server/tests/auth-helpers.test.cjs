'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  ACCOUNTS_FILE_NAME,
  normalizeEmail,
  validEmailAsProvided,
  bearerTokenOptionalRequest,
  sha256String,
  sha256Bytes,
} = require('../auth-helpers');

test('normalizeEmail recorta, convierte a minúsculas y usa vacío para valores falsy', () => {
  assert.equal(normalizeEmail(' \tÉL@EXAMPLE.COM\u00a0'), 'él@example.com');
  assert.equal(normalizeEmail(' E\u0301@EXAMPLE.COM '), 'e\u0301@example.com');
  assert.equal(normalizeEmail(' E L@Example.com '), 'e l@example.com');
  assert.equal(normalizeEmail(''), '');
  assert.equal(normalizeEmail(0), '');
  assert.equal(normalizeEmail(null), '');
  assert.equal(normalizeEmail(42), '42');
});

const maxLengthEmail = `${'a'.repeat(250)}@b.c`;

test('validEmailAsProvided', () => {
  assert.equal(validEmailAsProvided('ÉL@EXAMPLE.COM'), true);
  assert.equal(validEmailAsProvided('\tÉL@EXAMPLE.COM\u00a0'), false);
  assert.equal(validEmailAsProvided(['A@B.C', 'D']), true);
  assert.equal(validEmailAsProvided('a b@c.d'), false);
  assert.equal(validEmailAsProvided('a@b'), false);
  assert.equal(validEmailAsProvided(''), false);
  assert.equal(validEmailAsProvided(undefined), false);
  assert.equal(validEmailAsProvided(maxLengthEmail), true);
  assert.equal(validEmailAsProvided(`${maxLengthEmail}d`), false);
  assert.equal(validEmailAsProvided([`${maxLengthEmail}d`]), true);
  assert.equal(validEmailAsProvided(`${'a'.repeat(249)}İ@b.c`), true);
});

test('bearerTokenOptionalRequest', () => {
  for (const [authorization, expected] of [
    ['Bearer token', 'token'],
    ['bEaReR\t  TökEn\u00a0 ', 'TökEn'],
    ['Bearer\u00a0a b', 'a b'],
    [' Bearer token', ''],
    ['Bearertoken', ''],
    ['Bearer', ''],
    ['Bearer  ', ''],
    ['', ''],
    [null, ''],
  ]) {
    assert.equal(bearerTokenOptionalRequest({ headers: { authorization } }), expected);
  }
  assert.equal(bearerTokenOptionalRequest({}), '');
  assert.equal(bearerTokenOptionalRequest(undefined), '');
  assert.equal(bearerTokenOptionalRequest(null), '');
});

const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const unicodeHash = 'f7a24842833517713fb17bc0ee13c6914086fa39a68768579ad20b911487467f';
const binaryHash = 'ea5dbf9596d187e9500f23e9a680109475341cf4e81f7e043f7d97152c10772f';

test('sha256String', () => {
  assert.equal(sha256String(' Éa '), unicodeHash);
  assert.equal(sha256String(''), emptyHash);
  assert.equal(sha256String(null), emptyHash);
  assert.equal(sha256String(false), emptyHash);
  assert.equal(sha256String(0), emptyHash);
  assert.equal(sha256String('0'), '5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9');
});

test('sha256Bytes acepta bytes sin coerción y siempre devuelve hex', () => {
  assert.equal(sha256Bytes(' Éa '), unicodeHash);
  assert.equal(sha256Bytes(''), emptyHash);
  assert.equal(sha256Bytes(Buffer.from([0xff, 0x00]), 'base64'), binaryHash);
  assert.throws(() => sha256Bytes(0), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('ACCOUNTS_FILE_NAME conserva el nombre del archivo heredado que leen las herramientas de cutover', () => {
  assert.equal(ACCOUNTS_FILE_NAME, 'accounts-data.json');
});
