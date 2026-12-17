'use strict';

// R3 (main 88122fb) en deploy/aws/beatgaler-start.sh: se ejecuta el script real con un `systemctl` doble en PATH. Con el
// Cloud parado sigue hasta la release activa, que aquí no existe; con cualquier otro estado se niega antes, sin tocar nada.
// En Windows solo con el bash de Git: el lanzador de WSL (System32/WindowsApps) nunca se usa.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function findBash() {
  // Ruta absoluta: la prueba de «sin systemctl» lanza bash con un PATH que no lo contiene.
  if (process.platform !== 'win32') {
    const found = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' });
    const bash = String(found.stdout || '').trim();
    return path.isAbsolute(bash) ? bash : null;
  }
  const found = spawnSync('where', ['bash'], { encoding: 'utf8' });
  return String(found.stdout || '').split(/\r?\n/).map(line => line.trim())
    .find(line => line && !/\\(System32|WindowsApps)\\/i.test(line)) || null;
}

test('R3: close-sessions se niega si el Cloud no está parado', t => {
  const bashPath = findBash();
  if (!bashPath) return t.skip('bash (no WSL) no está disponible');
  const script = path.join(__dirname, '..', '..', 'deploy', 'aws', 'beatgaler-start.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-systemctl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const empty = path.join(dir, 'empty');
  fs.mkdirSync(bin); fs.mkdirSync(empty);
  const calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(path.join(bin, 'systemctl'), [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$DOUBLE_CALLS"',
    'printf "%s\\n" "$DOUBLE_STATE"',
    '[ "$DOUBLE_STATE" = active ] && exit 0',
    'exit 3',
    ''].join('\n'), { mode: 0o755 });
  const run =(state, role = 'close-sessions', pathValue = `${bin}${path.delimiter}${process.env.PATH}`) => spawnSync(bashPath,
    [script, role, '--execute'],
    { env: { PATH: pathValue, SystemRoot: process.env.SystemRoot, DOUBLE_STATE: state, DOUBLE_CALLS: calls }, encoding: 'utf8' });
  for (const state of ['active', 'activating', 'reloading', 'deactivating', '']) {
    const out = run(state);
    assert.notEqual(out.status, 0, `con el Cloud en estado «${state}» se niega`);
    assert.match(out.stderr, /STOP: beatgaler-cloud is not stopped/, `con el Cloud en estado «${state}» se niega`);
    assert.doesNotMatch(out.stderr, /no active release/);
  }
  for (const state of ['inactive', 'failed']) {
    const out = run(state);
    assert.doesNotMatch(out.stderr, /beatgaler-cloud is not stopped/, `con el Cloud en estado «${state}» sigue`);
    assert.match(out.stderr, /STOP: no active release/);
  }
  assert.match(fs.readFileSync(calls, 'utf8'), /^is-active beatgaler-cloud$/m);
  // Sin systemctl: PATH con solo un directorio vacío. No vale el directorio de bash: en Linux es /usr/bin, donde vive
  // el systemctl real del sistema. Hasta la negativa el script solo usa órdenes internas de bash.
  const noSystemctl = run('inactive', 'close-sessions', empty);
  assert.equal(noSystemctl.error, undefined, 'bash arranca sin PATH del sistema');
  assert.equal(noSystemctl.status, 2);
  assert.match(noSystemctl.stderr, /STOP: systemctl not found/, 'sin systemctl no puede comprobarlo y se niega');
  fs.writeFileSync(calls, '');
  const cloud = run('active', 'cloud');
  assert.match(cloud.stderr, /STOP: no active release/, 'el arranque normal no consulta systemd');
  for (const role of ['drawers', 'native']) {
    assert.match(run('active', role).stderr, /STOP: no active release/, `${role}: con el Cloud en marcha y sin consultar systemd`);
  }
  assert.equal(fs.readFileSync(calls, 'utf8'), '');
});
