'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

const launcher = path.resolve(__dirname, '../../scripts/local-cloud-pg.cjs');
const id = 'bgct-0123456789abcdef';
const password = 'lab-password-must-stay-private';
const dotenv = require.resolve('dotenv');
const express = require.resolve('express');

function fixture(t, { denyWrites = false, gated = false } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-local-pg-test-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(tmp, 'checkout');
  const cloud = path.join(root, 'cloud-server');
  const pg = path.join(cloud, 'node_modules', 'pg');
  const state = path.join(tmp, 'scratch');
  fs.mkdirSync(pg, { recursive: true });
  fs.mkdirSync(state);
  const log = path.join(tmp, 'db-writes');
  const startupGate = path.join(tmp, 'start');
  const pepperLog = path.join(tmp, 'signup-pepper');

  fs.writeFileSync(path.join(pg, 'index.js'), `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const write = sql => fs.appendFileSync(${JSON.stringify(log)}, sql + '\\n');
    exports.Client = class {
      constructor(config) {
        this.lab = config;
        if (!${denyWrites}) {
          assert.ok(['127.0.0.1', '::1'].includes(config.host));
          assert.equal(config.port, 55432);
          assert.equal(config.database, 'postgres');
          assert.equal(config.password, ${JSON.stringify(password)});
        }
      }
      async connect() {}
      async end() {}
      async query(sql) {
        if (sql.startsWith('SELECT to_regclass')) return { rows: [{ t: this.lab.user !== 'missing' }] };
        if (sql.startsWith('SELECT instance_id')) {
          const expected = { instance_id: ${JSON.stringify(id)} };
          const wrong = { instance_id: 'bgct-other-0123456789012345' };
          return { rows: this.lab.user === 'wrong' ? [wrong] :
            this.lab.user === 'duplicate' ? [expected, expected] : [expected] };
        }
        write(sql);
        if (${denyWrites}) throw new Error('escritura inesperada');
      }
    };
    exports.Pool = class {
      async query(sql, [snapshot]) {
        assert.match(snapshot, /^[a-f0-9]{64}$/);
        write(sql);
      }
      async end() {}
    };
  `);
  fs.writeFileSync(path.join(cloud, 'postgres-runtime-config.js'), 'exports.createPostgresPool = Pool => new Pool()');
  fs.writeFileSync(path.join(cloud, 'postgres-migrations.js'), `
    const fs = require('node:fs');
    const { setTimeout: delay } = require('node:timers/promises');
    exports.applyMigrations = async () => {
      fs.appendFileSync(${JSON.stringify(log)}, 'migrations\\n');
      while (${gated} && !fs.existsSync(${JSON.stringify(startupGate)})) await delay(10);
    };
  `);
  fs.writeFileSync(path.join(cloud, 'runtime-operability.js'), 'exports.listenWithRuntime = (app, ctx, ...args) => app.listen(...args)');
  fs.writeFileSync(path.join(cloud, 'server.js'), `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const env = process.env;
    const actualRead = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      assert.ok(!path.basename(String(file)).startsWith('.env'), 'dotenv intentó leer un archivo');
      return actualRead(file, ...args);
    };
    assert.deepEqual(require(${JSON.stringify(dotenv)}).config({ path: path.join(process.cwd(), '.env') }), { parsed: {} });
    const db = new URL(env.DATABASE_URL);
    assert.match(db.pathname, /^\\/bgct_[a-f0-9]{24}$/);
    if (db.hostname === '[::1]') assert.equal(db.searchParams.get('host'), '::1');
    assert.equal(env.UNRELATED_PARENT_SETTING, undefined);
    assert.equal(env.BEATGALER_PUBLIC_REGISTRATION, '0');
    assert.equal(env.BEATGALER_PENDING_SIGNUP_ENABLED, '0');
    assert.equal(env.BEATGALER_DIRECT_TRANSPORT, 'false');
    assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true');
    assert.equal(env.BEATGALER_STATE_DIR, process.cwd());
    assert.match(env.BEATGALER_SIGNUP_PEPPER, /^[a-f0-9]{64}$/);
    fs.writeFileSync(${JSON.stringify(pepperLog)}, env.BEATGALER_SIGNUP_PEPPER);
    console.log(env.DATABASE_URL);
    console.error(env.BEATGALER_SECRET_ENVELOPE_KEY_B64);
    (async () => {
      await assert.rejects(fetch('http://192.0.2.1:9'), { code: 'CATALOG_NET_BLOCKED' });
      const app = require(${JSON.stringify(express)})();
      app.get(['/', '/readyz', '/exit'], (req, res) => {
        res.end('local Cloud');
        if (req.url === '/exit') res.once('finish', () => server.close());
      });
      const server = require('./runtime-operability').listenWithRuntime(app, null, env.PORT, '0.0.0.0', error => {
        if (error) setTimeout(() => process.exit(1), 9000); // Simula workers vivos tras el error de bind.
      });
      server.once('listening', () => assert.equal(server.address().address, '127.0.0.1'));
      process.once('SIGTERM', () => {
        fs.appendFileSync(${JSON.stringify(log)}, 'shutdown\\n');
        server.close();
        server.closeAllConnections();
      });
    })().catch(() => { process.exitCode = 1; });
  `);

  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    BEATGALER_CLOUD_TEST_INSTANCE_ID: id,
    BEATGALER_CLOUD_TEST_ADMIN_URL: `postgres://lab:${password}@127.0.0.1:55432/postgres`,
  };
  const args = extra => ['-e', `require(${JSON.stringify(launcher)}).main(process.argv.slice(1), { root: ${JSON.stringify(root)} });`,
    '--', '--state-parent', state, ...extra];
  return { root, state, log, env, args, startupGate, pepperLog };
}

async function refused(t, { url, env, stateParent, message, extra = [] }) {
  const f = fixture(t, { denyWrites: true });
  const args = f.args(extra);
  if (stateParent) args[args.length - 1] = stateParent(f);
  const stateEvents = [];
  const watcher = fs.watch(f.state, (_, name) => stateEvents.push(name));
  t.after(() => watcher.close());
  const run = launch(t, args, { ...f.env, ...(url && { BEATGALER_CLOUD_TEST_ADMIN_URL: url.replace('PASSWORD', password) }), ...env });
  const result = await run.result();
  assert.equal(fs.existsSync(f.log), false, 'no hubo escritura en la base');
  assert.deepEqual(stateEvents, [], 'no se creó ni eliminó estado temporal');
  assert.deepEqual(fs.readdirSync(f.state), [], 'no se creó estado temporal');
  assert.deepEqual(fs.readdirSync(f.root), ['cloud-server'], 'no se escribió en el checkout');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
  assert.ok(!result.stderr.includes(password));
}

test('rechaza URL no loopback', t => refused(t, {
  url: 'postgres://lab:PASSWORD@example.invalid:55432/postgres', message: /loopback/,
}));
test('rechaza puerto 5432 incluso con CI', t => refused(t, {
  url: 'postgres://lab:PASSWORD@127.0.0.1:5432/postgres', env: { CI: 'true' }, message: /5432/,
}));
test('rechaza URL con destino PG sobrescrito', t => refused(t, {
  url: 'postgres://lab:PASSWORD@127.0.0.1:55432/postgres?port=5432', message: /sin parámetros/,
}));
test('rechaza instancia sin centinela', t => refused(t, {
  url: 'postgres://missing:PASSWORD@127.0.0.1:55432/postgres', message: /no tiene el centinela/,
}));
test('rechaza centinela distinto', t => refused(t, {
  url: 'postgres://wrong:PASSWORD@127.0.0.1:55432/postgres', message: /no coincide/,
}));
test('rechaza centinela duplicado', t => refused(t, {
  url: 'postgres://duplicate:PASSWORD@127.0.0.1:55432/postgres', message: /no coincide/,
}));
test('rechaza estado dentro del checkout, también por alias', t => refused(t, {
  stateParent: f => {
    const alias = path.join(f.state, '..', 'alias');
    fs.symlinkSync(f.root, alias, 'junction');
    return alias;
  },
  message: /fuera del checkout/,
}));
test('rechaza variable sensible heredada', t => refused(t, {
  env: { GOOGLE_CLIENT_SECRET: 'inherited-secret' }, message: /variable sensible heredada/,
}));
test('rechaza la clave de administración heredada', t => refused(t, {
  env: { BEATGALER_ADMIN_KEY: 'inherited-admin-key' }, message: /variable sensible heredada/,
}));

function launch(t, args, env, stdin = 'pipe') {
  const child = spawn(process.execPath, args, { env, stdio: [stdin, 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  return {
    child,
    output: () => stdout,
    async result() {
      const [status, signal] = await closed;
      return { status, signal, stdout, stderr };
    },
    ready() {
      const parseUrl = () => /^ready url=(http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(stdout)?.[1];
      const url = parseUrl();
      if (url) return Promise.resolve(url);
      return Promise.race([
        closed.then(() => assert.fail(`no llegó a listen: ${stderr}`)),
        new Promise(resolve => {
          const onData = () => {
            const url = parseUrl();
            if (!url) return;
            child.stdout.off('data', onData);
            resolve(url);
          };
          child.stdout.on('data', onData);
        }),
      ]);
    },
  };
}

function start(t, { keep = false, ipv6 = false, port = 0, gated = false, env: extraEnv = {} } = {}) {
  const f = fixture(t, { gated });
  const env = {
    ...f.env, UNRELATED_PARENT_SETTING: 'discard-me', BEATGALER_PUBLIC_REGISTRATION: '1',
    ...(ipv6 && { BEATGALER_CLOUD_TEST_ADMIN_URL: `postgres://lab:${password}@[::1]:55432/postgres` }),
    ...extraEnv,
  };
  const run = launch(t, f.args(['--port', String(port), ...(keep ? ['--keep'] : [])]), env);
  return { ...f, ...run };
}

async function dbWrites(log) {
  let writes = '';
  for await (const chunk of fs.createReadStream(log, 'utf8')) writes += chunk;
  return writes.trimEnd().split('\n');
}

async function checkCleanup(run, { keep = false, unexpectedExit = false, ready = true, reason = 'eof' } = {}) {
  const { status, signal, stdout, stderr } = await run.result();
  assert.equal(signal, null);
  if (unexpectedExit) {
    assert.ok(status !== 0, 'la salida espontánea del hijo debe fallar');
    assert.match(stderr, /falló la operación local/);
  } else {
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    assert.equal(stdout.trimEnd().split(/\r?\n/).at(-1), `stopped reason=${reason}`, 'la parada debe indicar su motivo');
  }
  assert.ok(!stdout.includes(password) && !stderr.includes(password));
  const lines = stdout.trimEnd().split(/\r?\n/);
  const db = /^pg_database_path=\/(bgct_[a-f0-9]{24})$/.exec(lines[1])?.[1];
  assert.ok(db);
  assert.equal(lines[0], 'pg_port=55432');
  assert.match(lines[2], /^state_dir=/);
  assert.equal(lines.length, 3 + Number(ready) + Number(!unexpectedExit));
  const stateDir = lines[2].slice('state_dir='.length);
  assert.equal(path.dirname(stateDir), run.state);
  assert.equal(fs.existsSync(stateDir), keep, 'el estado temporal debe eliminarse salvo --keep');
  const writes = await dbWrites(run.log);
  assert.equal(writes[0], `CREATE DATABASE "${db}" TEMPLATE template0`);
  assert.equal(writes[1], 'migrations');
  assert.match(writes[2], /^INSERT INTO control_plane_cutovers/);
  const remaining = writes.slice(3);
  if (!unexpectedExit) assert.equal(remaining.shift(), 'shutdown', 'el hijo debe recibir el cierre ordenado');
  assert.deepEqual(remaining, keep ? [] : [`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`],
    'la base debe eliminarse salvo --keep');
  return db;
}

async function listen(t, server, port = 0, host = '127.0.0.1') {
  server.listen({ port, host, ipv6Only: host === '::' });
  t.after(() => server.close());
  await once(server, 'listening');
  return server.address().port;
}

// Escucha comodín (0.0.0.0 / ::) en un proceso aparte sin las precargas del runner: la guarda de red
// de las pruebas solo permite loopback en ESTE proceso, y aquí hace falta un servidor ajeno real.
async function listenWildcard(t, host) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const code = `const s=require('node:net').createServer();s.on('error',e=>{console.log('ERR '+e.code);process.exit(0)});`
    + `s.listen({port:0,host:${JSON.stringify(host)},ipv6Only:${host === '::'}},()=>console.log('PORT '+s.address().port));`
    + `process.stdin.on('end',()=>process.exit(0));process.stdin.resume();`;
  const child = spawn(process.execPath, ['-e', code], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.stdin.end(); child.kill(); });
  const [line] = await once(child.stdout, 'data');
  const [kind, value] = String(line).trim().split(' ');
  if (kind === 'ERR') throw Object.assign(new Error(value), { code: value });
  return Number(value);
}

async function waitForMigrations(run) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && run.child.exitCode === null) {
    if (fs.existsSync(run.log) && (await dbWrites(run.log)).includes('migrations')) return;
    await delay(10);
  }
  assert.fail('el hijo no alcanzó la barrera de migraciones');
}

for (const stop of ['EOF', 'stop']) {
  test(`parada por ${stop}: código 0 y limpieza`, { timeout: 15_000 }, async t => {
    const run = start(t);
    const url = await run.ready();
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    assert.equal(await response.text(), 'local Cloud');
    if (stop === 'EOF') run.child.stdin.end();
    else {
      run.child.stdin.write('st');
      run.child.stdin.write('op\r\n');
    }
    const result = await Promise.race([run.result(), delay(7000, null, { ref: false })]);
    if (!result) {
      // Si falla la parada, provoca la salida del hijo para liberar la prueba.
      const drain = await fetch(`${url}/exit`, { signal: AbortSignal.timeout(1000) });
      await drain.text();
      await run.result();
      assert.fail(`el lanzador debe terminar por ${stop} con stdin ${stop === 'EOF' ? 'cerrado' : 'abierto'}`);
    }
    await checkCleanup(run, { reason: stop.toLowerCase() });
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }), error => error.cause?.code === 'ECONNREFUSED');
  });
}

test('--keep conserva una segunda base aleatoria; acepta PostgreSQL IPv6', { timeout: 15_000 }, async t => {
  const databases = [];
  for (const ipv6 of [true, false]) {
    const run = start(t, { ipv6, keep: true });
    await run.ready();
    run.child.stdin.end();
    databases.push(await checkCleanup(run, { keep: true }));
  }
  assert.notEqual(...databases);
});

test('pepper de alta efímero: 32 bytes, distinto por ejecución y nunca el heredado', { timeout: 15_000 }, async t => {
  const peppers = [];
  for (let i = 0; i < 2; i++) {
    const run = start(t, { env: { BEATGALER_SIGNUP_PEPPER: 'inherited-pepper' } });
    await run.ready();
    run.child.stdin.end();
    const { stdout, stderr } = await run.result();
    await checkCleanup(run);
    const [pepper] = await dbWrites(run.pepperLog);
    assert.match(pepper, /^[a-f0-9]{64}$/);
    assert.ok(!stdout.includes(pepper) && !stderr.includes(pepper), 'el pepper no se imprime');
    peppers.push(pepper);
  }
  assert.notEqual(...peppers);
});

test('puerto HTTP ocupado: rechaza antes de escribir', { timeout: 15_000 }, async t => {
  const port = await listen(t, net.createServer());
  await refused(t, { extra: ['--port', String(port)], message: /puerto HTTP .*ocupado/ });
});

test('puerto HTTP comodín IPv4 ocupado: rechaza antes de escribir', { timeout: 15_000 }, async t => {
  const port = await listenWildcard(t, '0.0.0.0');
  await refused(t, { extra: ['--port', String(port)], message: /puerto HTTP .*ocupado/ });
});

test('puerto HTTP comodín IPv6 ocupado: rechaza antes de escribir', { timeout: 15_000 }, async t => {
  let port;
  try {
    port = await listenWildcard(t, '::');
  } catch (error) {
    if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
    return t.skip('IPv6 no disponible');
  }
  await refused(t, { extra: ['--port', String(port)], message: /puerto HTTP .*ocupado/ });
});

test('stdin cerrado al arrancar: informa la parada sin escribir', { timeout: 15_000 }, async t => {
  const f = fixture(t, { denyWrites: true });
  const run = launch(t, f.args([]), f.env, 'ignore');
  const { status, stdout, stderr } = await run.result();
  assert.equal(stdout, 'stopped reason=stdin-closed\n', 'stdin cerrado debe informar el motivo de parada');
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.equal(fs.existsSync(f.log), false, 'no hubo escritura en la base');
  assert.deepEqual(fs.readdirSync(f.state), [], 'no se creó estado temporal');
});

test('hijo con salida espontánea 0: falla y limpia aun con --keep', { timeout: 15_000 }, async t => {
  const run = start(t, { keep: true });
  const url = await run.ready();
  const response = await fetch(`${url}/exit`, { signal: AbortSignal.timeout(5000) });
  assert.equal(await response.text(), 'local Cloud');
  await checkCleanup(run, { unexpectedExit: true });
});

test('listo solo tras escuchar el hijo, aunque otro servidor responda', { timeout: 15_000 }, async t => {
  const probe = net.createServer();
  const port = await listen(t, probe);
  await new Promise(resolve => probe.close(resolve));
  const run = start(t, { port, gated: true });
  await waitForMigrations(run);

  const other = http.createServer((_req, res) => res.end('otro servidor'));
  await listen(t, other, port);
  const url = `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(5000) });
    assert.equal(await response.text(), 'otro servidor');
    assert.doesNotMatch(run.output(), /^ready url=/m, 'solo el hijo puede anunciar listo');
    await new Promise(resolve => other.close(resolve));
    fs.writeFileSync(run.startupGate, '');
    assert.equal(await run.ready(), url);
    const cloud = await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(5000) });
    assert.equal(await cloud.text(), 'local Cloud');
  } finally {
    if (other.listening) {
      other.closeAllConnections();
      await new Promise(resolve => other.close(resolve));
    }
    run.child.stdin.end();
    await run.result();
  }
  await checkCleanup(run);
});

test('colisión de bind tras comprobar el puerto: falla pronto y limpia', { timeout: 15_000 }, async t => {
  const probe = net.createServer();
  const port = await listen(t, probe);
  await new Promise(resolve => probe.close(resolve));
  const run = start(t, { port, gated: true });
  await waitForMigrations(run);
  await listen(t, net.createServer(), port);
  fs.writeFileSync(run.startupGate, '');

  const result = await Promise.race([run.result(), delay(7000, null, { ref: false })]);
  if (!result) await run.result();
  assert.ok(result, 'el error de bind debe terminar el hijo aunque queden workers activos');
  await checkCleanup(run, { unexpectedExit: true, ready: false });
});
