'use strict';

// scripts/prueba-manual.cjs (entorno de prueba manual del propietario): se niega ANTES de crear nada si el entorno trae
// credenciales o servicios reales, si un puerto está ocupado o si los argumentos no son válidos. Sin PostgreSQL ni red.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const script = path.resolve(__dirname, '../../scripts/prueba-manual.cjs');

function run(t, extraEnv, args = []) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-prueba-manual-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...extraEnv };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, output, created: fs.existsSync(path.join(tmp, 'beatgaler-prueba-manual')) });
    });
  });
}

test('se niega ante una credencial heredada sin crear nada ni mostrar su valor', async t => {
  const r = await run(t, { TELEGRAM_BOT_TOKEN: 'valor-que-no-debe-salir' });
  assert.equal(r.code, 2, r.output);
  assert.match(r.output, /NEGADO: la variable TELEGRAM_BOT_TOKEN/);
  assert.ok(!r.output.includes('valor-que-no-debe-salir'));
  assert.equal(r.created, false);
});

test('se niega ante una URL de servicio real en cualquier variable', async t => {
  for (const value of ['https://api.beatgaler.com', 'postgres://u@db.abc.us-east-2.rds.amazonaws.com:5432/x']) {
    const r = await run(t, { SOME_SETTING: value });
    assert.equal(r.code, 2, r.output);
    assert.match(r.output, /NEGADO: la variable SOME_SETTING apunta a un servicio real/);
    assert.equal(r.created, false);
  }
});

test('se niega ante una URL de administración de PostgreSQL que no es loopback', async t => {
  const r = await run(t, { BEATGALER_CLOUD_TEST_ADMIN_URL: 'postgres://admin@10.0.0.5:54329/postgres',
    BEATGALER_CLOUD_TEST_INSTANCE_ID: 'bgct-0123456789abcdef' }, ['--puerto', '47170']);
  assert.equal(r.code, 2, r.output);
  assert.match(r.output, /NEGADO: solo se admite un PostgreSQL efímero en loopback/);
  assert.equal(r.created, false);
});

// El script solo admite --puerto entre 1024 y 65000; un puerto efímero del sistema puede pasar de 65000.
async function listenInRange(server) {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 40_000);
    const ok = await new Promise(resolve => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) return port;
  }
}

test('comprueba los puertos antes de crear nada', async t => {
  const busy = net.createServer();
  const base = (await listenInRange(busy)) - 1;
  t.after(() => busy.close());
  const r = await run(t, {}, ['--puerto', String(base)]);
  assert.equal(r.code, 2, r.output);
  assert.match(r.output, new RegExp(`NEGADO: el puerto ${base + 1} está ocupado`));
  assert.equal(r.created, false);
});

test('espera a que el PostgreSQL recién arrancado escuche y se niega si no llega a hacerlo', async t => {
  const { Refusal, waitListening } = require(script);
  const reserve = net.createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));

  await assert.rejects(waitListening('127.0.0.1', port, { timeoutMs: 300, intervalMs: 50 }), error => error instanceof Refusal && /no respondió/.test(error.message));

  const late = net.createServer();
  t.after(() => late.close());
  const opened = new Promise(resolve => setTimeout(() => late.listen(port, '127.0.0.1', resolve), 250));
  await waitListening('127.0.0.1', port, { timeoutMs: 10_000, intervalMs: 50 });
  await opened;
  assert.equal(late.listening, true);
});

test('rechaza argumentos no válidos', async t => {
  for (const args of [['--beats', '-1'], ['--puerto', '80'], ['--cliente-google', 'no-es-un-cliente'], ['otra-orden']]) {
    const r = await run(t, {}, args);
    assert.equal(r.code, 2, r.output);
    assert.match(r.output, /NEGADO:/);
    assert.equal(r.created, false);
  }
});

test('limpiar sin ejecución previa no crea nada', async t => {
  const r = await run(t, {}, ['limpiar']);
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /No hay nada que limpiar/);
  assert.equal(r.created, false);
});
