'use strict';
// Ola 3 · S2 — tokens derivados de las puertas PACK y LINK (door-tokens.js), sin base de datos. El valor esperado se calcula aquí con la
// receta del contrato (HKDF de la clave del anillo → HMAC de `${ownerId}|${doorId}` → 16 bytes base64url), no con el módulo.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { TOKEN_BYTES, TOKEN_RE, createDoorTokens, tokenHashOf, sharePath } = require('../../catalog/door-tokens.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');

const KEY1 = crypto.randomBytes(32);
const KEY2 = crypto.randomBytes(32);
const ring = (active = 1) => testKeyring({ 1: KEY1, 2: KEY2 }, active);
const DOOR = 'door-0b5c6a52-8a43-4f39-9d55-2f0a6f3c1e01';
const expected = (key, ownerId, doorId) => crypto.createHmac('sha256', Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), 'bg-door-token:v1', 32)))
  .update(`${ownerId}|${doorId}`).digest().subarray(0, 16).toString('base64url');

test('el token se deriva del anillo: 128 bits, 22 caracteres, el mismo en cada proceso con el mismo anillo; solo se guarda su sha256', () => {
  const a = createDoorTokens({ keyring: ring() }).tokenFor({ ownerId: 'u1', doorId: DOOR });
  const b = createDoorTokens({ keyring: ring() }).tokenFor({ ownerId: 'u1', doorId: DOOR }); // otro proceso, el mismo anillo
  assert.equal(TOKEN_BYTES, 16);
  assert.match(a.token, TOKEN_RE);
  assert.equal(Buffer.from(a.token, 'base64url').length, 16);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { token: expected(KEY1, 'u1', DOOR), tokenHash: crypto.createHash('sha256').update(a.token).digest('hex'), kekVersion: 1 });
  assert.equal(tokenHashOf(a.token), a.tokenHash);
});

test('otro dueño, otra puerta u otra versión de la clave dan otro token; una versión vieja sigue dando el suyo', () => {
  const tokens = createDoorTokens({ keyring: ring(2) });
  const base = tokens.tokenFor({ ownerId: 'u1', doorId: DOOR });
  assert.equal(base.kekVersion, 2, 'la versión activa por defecto');
  assert.equal(base.token, expected(KEY2, 'u1', DOOR));
  const old = tokens.tokenFor({ ownerId: 'u1', doorId: DOOR, kekVersion: 1 });
  assert.deepEqual([old.token, old.kekVersion], [expected(KEY1, 'u1', DOOR), 1]);
  const others = [tokens.tokenFor({ ownerId: 'u2', doorId: DOOR }), tokens.tokenFor({ ownerId: 'u1', doorId: DOOR.replace(/1$/, '2') }), old];
  assert.equal(new Set([base, ...others].map((t) => t.token)).size, 4);
  assert.throws(() => tokens.tokenFor({ ownerId: 'u1', doorId: DOOR, kekVersion: 3 }), /unavailable/);
});

test('rutas y entradas: /p/ para un pack, /l/ para un enlace; sin anillo, dueño o puerta no hay token', () => {
  assert.equal(sharePath('PACK', 'abc'), '/p/abc');
  assert.equal(sharePath('LINK', 'abc'), '/l/abc');
  assert.throws(() => createDoorTokens({}), /keyring/);
  const tokens = createDoorTokens({ keyring: ring() });
  for (const bad of [{ doorId: DOOR }, { ownerId: 'u1' }, { ownerId: '', doorId: DOOR }, { ownerId: 'u1', doorId: DOOR, kekVersion: 0 }, { ownerId: 'u1', doorId: DOOR, kekVersion: '1' }]) {
    assert.throws(() => tokens.tokenFor(bad), TypeError, JSON.stringify(bad));
  }
});
