'use strict';

// Traspaso del contexto de arranque (cloud-boot). Sin autoridad JSON ni contexto por defecto; en
// cualquier entorno, server-core sin un arranque preparado por server.js (autoridad PG abierta + composición de cuentas)
// lanza antes de escuchar. En producción, además, faltar una entrada de guarda obligatoria lanza y la nombra.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STOP_NO_BOOT = 'STOP: server-core loaded without a prepared cloud boot; refusing to start (server.js must prepare the boot).';

if (process.argv[2] === '--child') {
  // Proceso hijo: carga server-core directamente (sin server.js) y, si la carga no lanza, intenta escuchar.
  const express = require('express');
  const originalListen = express.application.listen;
  express.application.listen = function listen(_port, _host, callback) {
    const server = originalListen.call(this, 0, '127.0.0.1', callback);
    server.once('listening', () => { console.log('CHILD_LISTENING'); server.close(); });
    return server;
  };
  require('../server-core').listenCloudServer();
} else {
  const test = require('node:test');
  const { createGuardContext } = require('../account-route-guards');
  const { prepareCloudBoot, prepareCloudCatalog, takeCloudBoot, REQUIRED_PRODUCTION_ENTRIES } = require('../cloud-boot');
  const { PORT_METHODS } = require('../identity-authority');
  const { findLocalSecretFiles } = require('./helpers/local-secret-files.cjs');

  const withNodeEnv = (value, fn) => () => {
    const original = process.env.NODE_ENV;
    if (value === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = value;
    try { return fn(); } finally { if (original === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = original; }
  };
  const fullGuards = () => {
    const guards = createGuardContext();
    for (const name of REQUIRED_PRODUCTION_ENTRIES) guards.entries[name] = { installed: true };
    return guards;
  };
  // La autoridad de cuentas compuesta y su composición HTTP.
  function identityDouble({ open = true } = {}) {
    const fns = names => Object.fromEntries(names.map(name => [name, () => {}]));
    const port = { ...fns(PORT_METHODS.sessions), accounts: fns(PORT_METHODS.accounts),
      installations: fns(PORT_METHODS.installations), vaults: fns(PORT_METHODS.vaults) };
    let state = open;
    return { port, isOpen: () => state, close() { state = false; } };
  }
  const accountDouble = () => ({ modules: [], security: {}, sessions: { id: 'sessions' } });

  test('takeCloudBoot entrega el contexto preparado una sola vez, con las sesiones de la composición', withNodeEnv(undefined, () => {
    const guards = createGuardContext();
    const identity = identityDouble();
    const account = accountDouble();
    prepareCloudBoot({ guards, identity, account });
    const first = takeCloudBoot();
    assert.equal(first.guards, guards);
    assert.equal(first.identity, identity);
    assert.equal(first.sessions, account.sessions);
    assert.throws(takeCloudBoot, { message: STOP_NO_BOOT }, 'el traspaso se consume en la primera toma');
  }));

  for (const env of [undefined, 'development', 'production']) {
    test(`NODE_ENV=${env ?? '(sin)'} sin contexto preparado: lanza (no hay contexto vacío ni JSON)`, withNodeEnv(env, () => {
      assert.throws(takeCloudBoot, { message: STOP_NO_BOOT });
    }));
  }

  test('prepareCloudBoot exige autoridad abierta y la composición de cuentas, en cualquier entorno', withNodeEnv(undefined, () => {
    assert.throws(() => prepareCloudBoot({ account: accountDouble() }), /account authority port missing/);
    assert.throws(() => prepareCloudBoot({ identity: identityDouble({ open: false }), account: accountDouble() }),
      /cloud boot without an open account authority/);
    assert.throws(() => prepareCloudBoot({ identity: identityDouble() }), /cloud boot without the account composition/);
    const partial = identityDouble();
    delete partial.port.accounts.deleteAccount;
    assert.throws(() => prepareCloudBoot({ identity: partial, account: accountDouble() }), /accounts\.deleteAccount/);
    const json = identityDouble();
    json.port.json = true;
    assert.throws(() => prepareCloudBoot({ identity: json, account: accountDouble() }), /JSON account authority is retired/);
  }));

  test('una autoridad cerrada entre preparar y tomar: STOP antes de que server-core escuche', withNodeEnv(undefined, () => {
    const identity = identityDouble();
    prepareCloudBoot({ guards: fullGuards(), identity, account: accountDouble() });
    identity.close();
    assert.throws(takeCloudBoot, { message: /cloud boot without an open account authority/ });
  }));

  for (const name of REQUIRED_PRODUCTION_ENTRIES) {
    test(`NODE_ENV=production con contexto completo salvo ${name}: lanza STOP que la nombra`, withNodeEnv('production', () => {
      const guards = fullGuards();
      delete guards.entries[name];
      prepareCloudBoot({ guards, identity: identityDouble(), account: accountDouble() });
      assert.throws(takeCloudBoot, { message: `STOP: cloud boot without required guard entries (${name}); refusing to start (server.js must prepare the boot).` });
    }));
  }

  test('NODE_ENV=production con todas las entradas obligatorias: entrega el contexto', withNodeEnv('production', () => {
    const guards = fullGuards();
    prepareCloudBoot({ guards, identity: identityDouble(), account: accountDouble() });
    assert.equal(takeCloudBoot().guards, guards);
  }));

  test('prepareCloudCatalog: sin arranque preparado lanza; con él, se adjunta al contexto', withNodeEnv(undefined, () => {
    assert.throws(() => prepareCloudCatalog({}), /catalog prepared without a prepared cloud boot/);
    const services = {};
    prepareCloudBoot({ identity: identityDouble(), account: accountDouble() });
    prepareCloudCatalog(services);
    assert.deepEqual(takeCloudBoot().catalog, { services });
  }));

  const loadServerCoreDirectly = (env) => {
    assert.equal(findLocalSecretFiles(path.resolve(__dirname, '../..')).length, 0, 'requires a clean Cloud checkout');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-cloud-boot-'));
    try {
      const preloads = ['catalog-net-guard.cjs', 'no-dotenv.cjs', 'pg-port-guard.cjs'];
      const args = preloads.flatMap(file => ['--require', path.join(__dirname, 'helpers', file)]);
      const child = spawnSync(process.execPath, [...args, __filename, '--child'], {
        cwd: scratch,
        env: {
          SystemRoot: process.env.SystemRoot, TEMP: scratch, TMP: scratch, PORT: '0',
          BEATGALER_STATE_DIR: scratch, DIRECT_DIAGNOSTICS_DIR: scratch, CATALOG_NET_POLICY: 'loopback', AWS_EC2_METADATA_DISABLED: 'true',
          ...env,
        },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.ifError(child.error);
      return child;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  };

  for (const env of [{ NODE_ENV: 'production' }, {}]) {
    test(`server-core cargado sin server.js (${env.NODE_ENV ?? 'sin NODE_ENV'}) no escucha y sale con el error`, () => {
      const child = loadServerCoreDirectly(env);
      const output = `${child.stdout}${child.stderr}`;
      assert.notEqual(child.status, 0, output);
      assert.ok(child.stderr.includes(STOP_NO_BOOT), output);
      assert.ok(!output.includes('CHILD_LISTENING'), output);
    });
  }
}
