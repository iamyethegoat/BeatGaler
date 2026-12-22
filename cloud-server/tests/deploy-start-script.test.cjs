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

test('move exige los dos servicios parados y comparte el entorno de drawers', t => {
  const bashPath = findBash();
  if (!bashPath) return t.skip('bash (no WSL) no está disponible');
  const script = path.join(__dirname, '..', '..', 'deploy', 'aws', 'beatgaler-start.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-move-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'cloud-server'));
  fs.writeFileSync(path.join(dir, 'master'), 'fake-master');
  fs.writeFileSync(path.join(dir, 'node'), [
    '#!/bin/bash',
    'if [ "$1" = -e ]; then printf %s "postgresql://fixture.invalid/db"; exit 0; fi',
    'printf "%s\n" "$DATABASE_URL" "$BEATGALER_MASTER_SESSION" "$BEATGALER_SOURCE_SHA" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const wrapper = [
    'systemctl() { case "$2" in beatgaler-cloud) echo "$CLOUD_STATE";; beatgaler-catalog-worker) echo "$WORKER_STATE";; esac; }',
    'readlink() { echo "$FIXTURE"; }',
    'cat() { echo fake-sha; }',
    'aws() { echo fake-secret; }',
    'source() { BEATGALER_MASTER_SESSION_FILE="$FIXTURE/master"; BEATGALER_MAIL_PROVIDER=ses; }',
    'builtin source "$@"',
  ].join('\n');
  const run = (role, cloud = 'inactive', worker = 'failed') => spawnSync(bashPath,
    ['-c', wrapper, 'test', script, role, '--apply', '--confirm', 'all'], {
      encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot, PATH: dir, FIXTURE: dir, CLOUD_STATE: cloud, WORKER_STATE: worker },
    });
  for (const [cloud, worker, unit] of [['active', 'inactive', 'beatgaler-cloud'], ['inactive', 'activating', 'beatgaler-catalog-worker']]) {
    const out = run('move', cloud, worker);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, new RegExp(`STOP: ${unit} is not stopped`));
    assert.equal(out.stdout, '');
  }
  const move = run('move');
  const drawers = run('drawers', 'active', 'active');
  assert.equal(move.status, 0, move.stderr);
  assert.equal(drawers.status, 0, drawers.stderr);
  const lines = move.stdout.trim().split(/\r?\n/);
  const drawersLines = drawers.stdout.trim().split(/\r?\n/);
  assert.match(lines.splice(3, 1)[0], /^cloud-server\/operator\/move-to-drawers\.js$/);
  assert.match(drawersLines.splice(3, 1)[0], /^cloud-server\/operator\/drawers-cli\.js$/);
  assert.deepEqual(lines, [
    'postgresql://fixture.invalid/db', 'fake-master', 'fake-sha',
    '--database-url-env', 'DATABASE_URL', '--apply', '--confirm', 'all',
  ]);
  assert.deepEqual(drawersLines, lines);
});

test('native, looks y trash usan la credencial del catálogo cuando llega (server.sh start) y, sin ella, la URL de Secrets Manager', t => {
  const bashPath = findBash();
  if (!bashPath) return t.skip('bash (no WSL) no está disponible');
  const script = path.join(__dirname, '..', '..', 'deploy', 'aws', 'beatgaler-start.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-looks-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'cloud-server'));
  fs.mkdirSync(path.join(dir, 'creds'));
  fs.writeFileSync(path.join(dir, 'master'), 'fake-master');
  fs.writeFileSync(path.join(dir, 'creds', 'catalog-runtime-db.env'), 'DATABASE_URL=postgresql://catalog-rt.invalid/postgres\n');
  fs.writeFileSync(path.join(dir, 'node'), [
    '#!/bin/bash',
    'if [ "$1" = -e ]; then printf %s "postgresql://admin.invalid/postgres"; exit 0; fi',
    'printf "%s\n" "$DATABASE_URL" "$BEATGALER_POSTGRES_SSL_MODE" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const wrapper = [
    'readlink() { echo "$FIXTURE"; }',
    'cat() { echo fake-sha; }',
    'aws() { echo fake-secret; }',
    'source() { case "$1" in */catalog-runtime-db.env) builtin source "$1";; *) BEATGALER_MASTER_SESSION_FILE="$FIXTURE/master"; BEATGALER_MAIL_PROVIDER=ses;; esac; }',
    'builtin source "$@"',
  ].join('\n');
  const run = (role, creds) => spawnSync(bashPath, ['-c', wrapper, 'test', script, role, 'sync'], {
    encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, PATH: dir, FIXTURE: dir, ...(creds ? { CREDENTIALS_DIRECTORY: path.join(dir, 'creds') } : {}) },
  });
  for (const role of ['looks', 'native', 'trash']) {
    const plain = run(role, false);
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stderr, /credential absent/);
    assert.deepEqual(plain.stdout.trim().split(/\r?\n/).filter((l) => !l.startsWith('cloud-server/')),
      ['postgresql://admin.invalid/postgres', 'require', '--database-url-env', 'DATABASE_URL', 'sync']);
    const withCred = run(role, true);
    assert.equal(withCred.status, 0, withCred.stderr);
    assert.equal(withCred.stdout.trim().split(/\r?\n/)[0], 'postgresql://catalog-rt.invalid/postgres', `${role}: el rol del Cloud`);
  }
  const cloud = run('cloud', false);
  assert.match(cloud.stderr, /STOP: catalog runtime credential absent/, 'el Cloud sigue exigiéndola');
});
