import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Raíz sintética: el runner real + sus precargas, con archivos de prueba propios (uno que falla a propósito con salida larga).
function makeRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'run-cloud-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  cpSync(path.join(repoRoot, 'scripts', 'run-cloud-tests.mjs'), path.join(root, 'scripts', 'run-cloud-tests.mjs'));
  const tests = path.join(root, 'cloud-server', 'tests');
  cpSync(path.join(repoRoot, 'cloud-server', 'tests', 'helpers'), path.join(tests, 'helpers'), { recursive: true });
  writeFileSync(path.join(tests, 'aa-pass.test.cjs'), 'console.log("PASS-MARK");\n');
  const lines = Array.from({ length: 80 }, (_, i) => `console.log("LINEA-${i}");`).join('\n');
  writeFileSync(path.join(tests, 'bb-fail.test.cjs'), `${lines}\nconsole.error("ERR-FINAL");\nprocess.exit(3);\n`);
  return root;
}

function run(root, extraArgs, tmp) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'run-cloud-tests.mjs'), ...extraArgs], {
    cwd: root, encoding: 'utf8', env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp },
  });
}

test('un archivo que falla deja su salida COMPLETA en --out e imprime la ruta; el código de salida sigue siendo 1', (t) => {
  const root = makeRoot(t);
  const out = path.join(root, 'logs-out');
  const r = run(root, ['--out', out], root);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAIL bb-fail\.test\.cjs/);
  const log = path.join(out, 'bb-fail.test.cjs.log');
  assert.ok(r.stdout.includes(log), `la ruta del log debe imprimirse: ${r.stdout}`);
  assert.ok(existsSync(log), 'el log debe existir');
  const text = readFileSync(log, 'utf8');
  assert.match(text, /LINEA-0\b/, 'debe conservar el inicio (la consola solo muestra la cola)');
  assert.match(text, /LINEA-79\b/);
  assert.match(text, /ERR-FINAL/, 'incluye stderr');
  assert.deepEqual(readdirSync(out), ['bb-fail.test.cjs.log'], 'los archivos que pasan no generan log');
  assert.doesNotMatch(r.stdout, /LINEA-0\b/, 'la consola conserva solo la cola');
});

test('sin --out el log va bajo TEMP/beatgaler-cloud-tests/logs', (t) => {
  const root = makeRoot(t);
  const tmp = path.join(root, 'tmpdir');
  mkdirSync(tmp);
  const r = run(root, [], tmp);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(existsSync(path.join(tmp, 'beatgaler-cloud-tests', 'logs', 'bb-fail.test.cjs.log')), r.stdout);
});
