'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readCatalogConfig } = require('../catalog/config');
const { createCatalogAuthority } = require('../catalog/authority');
const { createCatalogQueries } = require('../catalog/queries');
const { postgresConfig } = require('../postgres-runtime-config');

const catalogFlags = [
  ['BEATGALER_CATALOG_GATEWAY_ENABLED', 'gatewayEnabled'],
  ['BEATGALER_CATALOG_G2_APPROVED', 'g2Approved'],
  ['BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED', 'reusedBotRiskAccepted'],
  ['BEATGALER_CATALOG_DIRECT_ENABLED', 'directEnabled'],
];
const key = { kid: 'sample', secret: '12'.repeat(32), retired: false };
const cases = [
  ...catalogFlags.map(([variable, field]) => [variable, field, false, [[' TrUe ', true], ['1', false], ['bad', false]]]),
  ['BEATGALER_DEPLOYMENT_ENV', 'production', false, [[' PrOd ', true], ['development', false], ['bad', false]]],
  ['NODE_ENV', 'production', false, [[' PrOdUcTiOn ', true], ['prod', true], ['bad', false]]],
  ['BEATGALER_CATALOG_WORKER_HEALTH_MS', 'workerHealthMs', 60_000, [['2500', 2500], ['', 60_000], [' ', 0], ['-1', -1], ['bad', NaN]]],
  ['BEATGALER_CATALOG_WORKER_POLL_MS', 'workerPollMs', 1000, [['2e3', 2000], ['', 1000], [' ', 0], ['0', 0], ['bad', NaN]]],
  ['BEATGALER_CATALOG_DIRECT_PREWARM_BOTS', 'directPrewarmBots', 3, [['2.5', 2.5], ['', 3], [' ', 0], ['Infinity', Infinity], ['bad', NaN]]],
  ['BEATGALER_CATALOG_JOURNAL_DIR', 'journalDir', '', [['  sample-dir  ', 'sample-dir'], ['  ', ''], ['???', '???']]],
  ['BEATGALER_CATALOG_CURSOR_KEYS', 'cursorKeys', null, [
    [JSON.stringify([key]), { keys: [key] }],
    [JSON.stringify([{ kid: 'utf8', secret: 'é'.repeat(16), retired: 'true' }]), {
      keys: [{ kid: 'utf8', secret: 'c3a9'.repeat(16), retired: false }],
    }],
    [' ', null],
    ['not json', { error: 'BEATGALER_CATALOG_CURSOR_KEYS must be a JSON array' }],
    ['[]', { error: 'cursor signer requires at least one key' }],
    [JSON.stringify([{ ...key, retired: true }]), { error: 'cursor signer needs one active (non-retired) key' }],
  ]],
];

for (const [variable, field, absent, values] of cases) {
  test(`catálogo caracteriza ${variable}`, () => {
    assert.deepEqual(readCatalogConfig({})[field], absent);
    for (const [input, expected] of values) {
      assert.deepEqual(readCatalogConfig({ [variable]: input })[field], expected);
    }
  });
}

test('el entorno de despliegue prevalece sobre NODE_ENV salvo si está vacío', () => {
  for (const [deployment, expected] of [['', true], [' ', false], ['typo', false], ['prod', true]]) {
    const config = readCatalogConfig({ BEATGALER_DEPLOYMENT_ENV: deployment, NODE_ENV: 'production' });
    assert.equal(config.production, expected);
  }
});

test('la configuración y las claves son inmutables y no siguen cambios en env', () => {
  const env = { BEATGALER_CATALOG_CURSOR_KEYS: JSON.stringify([key]), BEATGALER_CATALOG_JOURNAL_DIR: ' first ' };
  const config = readCatalogConfig(env);
  env.BEATGALER_CATALOG_JOURNAL_DIR = 'second';
  env.BEATGALER_CATALOG_CURSOR_KEYS = 'bad';
  assert.equal(config.journalDir, 'first');
  assert.deepEqual(config.cursorKeys.keys, [key]);
  for (const value of [config, config.cursorKeys, config.cursorKeys.keys, config.cursorKeys.keys[0]]) {
    assert.ok(Object.isFrozen(value));
  }
});

test('el borrado de cuentas no se puede encender y las consultas rechazan claves inválidas sin revelar valores de entrada', () => {
  const invalid = readCatalogConfig({ BEATGALER_CATALOG_CURSOR_KEYS: '[{"kid":"private-fixture","secret":"x"}]' });
  const authority = createCatalogAuthority();
  assert.throws(() => createCatalogQueries({ authority, catalogConfig: invalid }), {
    message: 'cursor key must have at least 32 bytes of secret',
  });
  for (const flag of [' TrUe ', ' 1 ']) {
    assert.throws(() => readCatalogConfig({ BEATGALER_ACCOUNT_DELETION_ENABLED: flag }), /BEATGALER_ACCOUNT_DELETION_ENABLED cannot be enabled/);
  }
  const accepted = readCatalogConfig({ BEATGALER_ACCOUNT_DELETION_ENABLED: 'false' });
  assert.equal(createCatalogQueries({ authority, catalogConfig: accepted }).keySource, 'ephemeral');
});

test('URL y límites siguen la configuración PostgreSQL compartida', () => {
  const url = 'postgres://test@127.0.0.1:54329/postgres';
  assert.throws(() => postgresConfig({}), /requires DATABASE_URL/);
  assert.equal(postgresConfig({ DATABASE_URL: ` ${url} ` }).connectionString, url);
  assert.equal(postgresConfig({ DATABASE_URL: ' nonempty ' }).connectionString, 'nonempty');
  assert.deepEqual(postgresConfig({ DATABASE_URL: url }).ssl, { rejectUnauthorized: true });
  assert.equal(postgresConfig({ DATABASE_URL: url, BEATGALER_POSTGRES_SSL_MODE: 'DISABLE' }).ssl, false);
  assert.throws(() => postgresConfig({ DATABASE_URL: url, BEATGALER_POSTGRES_SSL_MODE: ' require ' }), /must be disable or require/);
  for (const [variable, field, absent, valid, invalid] of [
    ['BEATGALER_POSTGRES_POOL_MAX', 'max', 10, '2', '101'],
    ['BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS', 'connectionTimeoutMillis', 5000, '1e2', '99'],
    ['BEATGALER_POSTGRES_IDLE_TIMEOUT_MS', 'idleTimeoutMillis', 30000, ' 1000 ', '999'],
    ['BEATGALER_POSTGRES_STATEMENT_TIMEOUT_MS', 'statementTimeoutMillis', 15000, '300000', '12.5'],
  ]) {
    assert.equal(postgresConfig({ DATABASE_URL: url })[field], absent);
    assert.equal(postgresConfig({ DATABASE_URL: url, [variable]: valid })[field], Number(valid));
    assert.throws(() => postgresConfig({ DATABASE_URL: url, [variable]: invalid }), new RegExp(variable));
  }
});
