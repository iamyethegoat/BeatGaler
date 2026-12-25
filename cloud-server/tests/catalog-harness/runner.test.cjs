'use strict';
// Pruebas negativas y de contrato de scripts/catalog-check.cjs, con pruebas sintéticas en una carpeta temporal y el programa
// real como proceso aparte.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..', '..');
const RUNNER = path.join(REPO, 'scripts', 'catalog-check.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-runner-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** Ejecuta la suite sobre una carpeta que solo tiene estos archivos. */
function run(suite, files, envExtra = {}) {
  const dir = path.join(tmp, `caso-${++n}`);
  const out = path.join(dir, 'out');
  fs.mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const r = spawnSync(process.execPath, [RUNNER, suite, '--dir', dir, '--out', out], {
    cwd: REPO, encoding: 'utf8', timeout: 120000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ...envExtra },
  });
  const summary = path.join(out, 'summary.json');
  return { status: r.status, text: r.stdout + r.stderr, out, cases: fs.existsSync(summary) ? JSON.parse(fs.readFileSync(summary, 'utf8')).cases : [] };
}
const PASS = "require('node:test')('ok', () => {});\n";

test('suite inexistente o argumento ajeno => 2; carpeta sin pruebas => 1: nunca se finge un verde', () => {
  assert.equal(run('T99', { 'a.test.cjs': PASS }).status, 2);
  assert.equal(run('--manifest', { 'a.test.cjs': PASS }).status, 2);
  assert.equal(run('unit', { 'a.integration.cjs': PASS, 'nota.txt': '' }).status, 1);
});

test('salto, pendiente, vacío, fallo y salida distinta de 0 => 1 con su motivo', () => {
  const cases = {
    SKIPPED: "const t = require('node:test'); t('ok', () => {}); t('later', { skip: true }, () => {});\n",
    EMPTY: '// sin pruebas\n',
    TEST_FAIL: "require('node:test')('boom', () => { throw new Error('motivo-visible'); });\n",
    EXIT_1: "require('node:test')('ok', () => {}); process.on('exit', () => { process.exitCode = 3; });\n",
  };
  for (const [reason, body] of Object.entries(cases)) {
    const r = run('unit', { 'a-pass.test.cjs': PASS, 'b-caso.test.cjs': body });
    assert.equal(r.status, 1, reason);
    assert.deepEqual(r.cases.map((c) => c.result), ['PASS', 'FAIL'], reason);
    assert.ok(r.cases[1].reasons.includes(reason), `${reason}: ${r.cases[1].reasons}`);
    if (reason === 'TEST_FAIL') assert.match(r.text, /motivo-visible/, 'el motivo se lee en el registro, sin descargar nada');
  }
  const todo = run('unit', { 'a.test.cjs': "require('node:test')('x', { todo: true }, () => {});\n" });
  assert.equal(todo.status, 1); assert.ok(todo.cases[0].reasons.includes('SKIPPED'));
});

test('un intento de red externa en unit => 1 aunque la prueba pase', () => {
  const r = run('unit', { 'net.test.cjs': "require('node:test')('red', async () => { await fetch('http://192.0.2.1/').catch(() => {}); });\n" });
  assert.equal(r.status, 1);
  assert.equal(r.cases[0].tap.pass, 1); assert.ok(r.cases[0].reasons.includes('NETWORK_BLOCKED')); assert.equal(r.cases[0].net.allowed, 0);
});

test('un entorno contaminado no llega a las pruebas; solo se dicen los nombres', () => {
  const names = ['DATABASE_URL', 'RESTORE_DATABASE_URL', 'PGPASSWORD', 'PGHOST', 'AWS_SECRET_ACCESS_KEY', 'TELEGRAM_BOT_TOKEN', 'POLAR_ACCESS_TOKEN', 'SMTP_PASSWORD', 'CATALOG_TEST_ADMIN_URL'];
  const r = run('unit', { 'env.test.cjs': `
const assert = require('node:assert/strict');
require('node:test')('entorno limpio', () => {
  for (const k of ${JSON.stringify(names)}) assert.equal(process.env[k], undefined, k);
  assert.match(process.env.NODE_OPTIONS, /catalog-net-guard\\.cjs/);
  assert.equal(process.env.CATALOG_NET_POLICY, 'loopback');
});
` }, Object.fromEntries(names.map((k) => [k, 'SuperSecret123'])));
  assert.equal(r.status, 0, r.text);
  for (const k of names.slice(0, 8)) assert.ok(r.text.includes(k), k);
  assert.ok(!(r.text + fs.readFileSync(path.join(r.out, 'summary.json'), 'utf8')).includes('SuperSecret123'), 'ningún valor se imprime');
});

test('integration sin el PostgreSQL del descriptor => 3 sin ejecutar nada', () => {
  const files = { 'd.integration.cjs': PASS };
  const absent = run('integration', files);
  assert.equal(absent.status, 3); assert.match(absent.text, /CATALOG_TEST_URL_MISSING/);
  const other = run('integration', files, { CATALOG_TEST_ADMIN_URL: 'postgres://catalog_lab_admin:x@localhost:5432/catalog_lab_sentinel', CATALOG_TEST_INSTANCE_ID: `gha-1-1-${'a'.repeat(32)}` });
  assert.equal(other.status, 3); assert.match(other.text, /NOT_ALLOWLISTED/); assert.equal(other.cases.length, 0);
});

test('todo pasa => 0, con el registro de cada archivo y la guarda de red puesta', () => {
  const r = run('unit', { 'a.test.cjs': PASS, 'b.test.cjs': PASS });
  assert.equal(r.status, 0, r.text);
  for (const c of r.cases) { assert.ok(fs.existsSync(c.log)); assert.equal(c.net.attempts, 0); assert.ok(c.net.processes >= 1); }
});
