'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { pgText, pgJson } = require('../identity-input');
const { isStorableText } = require('../postgres-storable');

test('las cuentas y las instalaciones admiten los mismos caracteres en texto, claves y perfiles', () => {
  const opts = { field: 'fixture', max: 32 };
  for (const value of ['valid 😀', 'ñ', 'x\0y', 'x\ud800', '\udc00y']) {
    const accepts = value === 'valid 😀' || value === 'ñ';
    const checks = [() => pgText(value, opts), () => pgJson({ [value]: [value] }, opts)];
    assert.equal(isStorableText(value), accepts);
    for (const check of checks) {
      if (accepts) assert.doesNotThrow(check);
      else assert.throws(check, { code: 'IDENTITY_INPUT_INVALID' });
    }
  }
});
