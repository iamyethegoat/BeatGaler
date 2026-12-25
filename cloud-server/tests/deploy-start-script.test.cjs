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

test('native, looks, trash y moderation usan la credencial del catálogo cuando llega (server.sh start) y, sin ella, la URL de Secrets Manager', t => {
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
  for (const role of ['looks', 'native', 'trash', 'moderation']) {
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

test('tienda: el Cloud lee las claves de Stripe de Secrets Manager solo con la tienda encendida, y sin ellas no arranca', t => {
  const bashPath = findBash();
  if (!bashPath) return t.skip('bash (no WSL) no está disponible');
  const script = path.join(__dirname, '..', '..', 'deploy', 'aws', 'beatgaler-start.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-store-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'cloud-server'));
  fs.mkdirSync(path.join(dir, 'creds'));
  fs.writeFileSync(path.join(dir, 'master'), 'fake-master');
  fs.writeFileSync(path.join(dir, 'creds', 'catalog-runtime-db.env'), 'DATABASE_URL=postgresql://catalog-rt.invalid/postgres\n');
  // `node -e` es el Node de verdad (lee los JSON como en producción); el programa final solo dice qué entorno recibió.
  fs.writeFileSync(path.join(dir, 'node'), [
    '#!/bin/bash',
    'if [ "$1" = -e ]; then exec "$REAL_NODE" "$@"; fi',
    'printf "%s\n" "key=${STRIPE_SECRET_KEY-unset}" "hook=${STRIPE_CONNECT_WEBHOOK_SECRET-unset}" "json=${STORE_JSON-unset}" started',
    '[ -z "$PAYPAL" ] || printf "%s\n" "paypal=${PAYPAL_CLIENT_ID-unset}/${PAYPAL_CLIENT_SECRET-unset}"',
    '',
  ].join('\n'), { mode: 0o755 });
  // El doble de aws anota en stderr qué secreto le piden.
  const wrapper = [
    'readlink() { echo "$FIXTURE"; }',
    'cat() { echo fake-sha; }',
    'aws() { echo "asked:$4" >&2; case "$4" in',
    '  beatgaler/prod/stripe) [ "$STRIPE_SECRET" = MISSING ] && { echo "ResourceNotFoundException" >&2; return 254; }; printf %s "$STRIPE_SECRET";;',
    '  beatgaler/prod/paypal) [ "$PAYPAL_SECRET" = MISSING ] && return 254; printf %s "$PAYPAL_SECRET";;',
    '  beatgaler/prod/postgres) echo \'{"username":"u","password":"p","host":"db.invalid","port":5432}\';;',
    '  *) echo fake-secret;; esac; }',
    'source() { case "$1" in */catalog-runtime-db.env) builtin source "$1";; *) BEATGALER_MASTER_SESSION_FILE="$FIXTURE/master"; BEATGALER_MAIL_PROVIDER=ses; BEATGALER_STORE_ENABLED="$STORE"; BEATGALER_STORE_PAYPAL_COUNTRIES="$PAYPAL";; esac; }',
    'builtin source "$@"',
  ].join('\n');
  const run = (role, store, secret = '', { paypal = '', paypalSecret = '' } = {}) => {
    const out = spawnSync(bashPath, ['-c', wrapper, 'test', script, role], { encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot, PATH: dir, FIXTURE: dir, CREDENTIALS_DIRECTORY: path.join(dir, 'creds'), STORE: store, STRIPE_SECRET: secret, PAYPAL: paypal, PAYPAL_SECRET: paypalSecret,
        REAL_NODE: process.execPath.split(path.sep).join('/') } });
    return { ...out, asked: /^asked:beatgaler\/prod\/stripe$/m.test(out.stderr) };
  };
  const good = JSON.stringify({ STRIPE_SECRET_KEY: 'sk_fixture_1', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_fixture_2' });

  // Apagada (o con cualquier valor que no sea «true»): ni se pregunta por el secreto ni cambia el arranque.
  for (const store of ['', 'false', '1']) {
    const off = run('cloud', store, 'MISSING');
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stderr, /^asked:beatgaler\/prod\/postgres$/m);
    assert.deepEqual([off.asked, off.stdout.trim().split(/\r?\n/)], [false, ['key=unset', 'hook=unset', 'json=unset', 'started']]);
  }
  const on = run('cloud', 'true', good);
  assert.equal(on.status, 0, on.stderr);
  assert.deepEqual([on.asked, on.stdout.trim().split(/\r?\n/)], [true, ['key=sk_fixture_1', 'hook=whsec_fixture_2', 'json=unset', 'started']]);
  // El worker y las órdenes de operador no cobran: no la piden aunque la tienda esté encendida.
  for (const role of ['worker', 'looks']) {
    const other = run(role, 'true', 'MISSING');
    assert.equal(other.status, 0, other.stderr);
    assert.deepEqual([other.asked, other.stdout.includes('key=unset')], [false, true]);
  }
  // Encendida y sin las dos claves: el Cloud arranca igual, sin ninguna clave de Stripe (pagos cerrados), y avisa de qué falta sin
  // mostrar ningún valor. Un secreto mal puesto no tumba el resto de la aplicación.
  for (const [secret, message] of [
    ['MISSING', /WARNING: the store is on but the secret beatgaler\/prod\/stripe cannot be read: starting with payments off/],
    ['sk_plain_text_9', /WARNING: the store is on but beatgaler\/prod\/stripe has no STRIPE_SECRET_KEY/],
    [JSON.stringify({ STRIPE_SECRET_KEY: 'sk_fixture_1' }), /WARNING: the store is on but beatgaler\/prod\/stripe has no STRIPE_CONNECT_WEBHOOK_SECRET/],
    [JSON.stringify({ STRIPE_SECRET_KEY: '', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_fixture_2' }), /has no STRIPE_SECRET_KEY/],
    [JSON.stringify({ STRIPE_SECRET_KEY: 'sk_fixture_1', STRIPE_CONNECT_WEBHOOK_SECRET: 7 }), /has no STRIPE_CONNECT_WEBHOOK_SECRET/],
  ]) {
    const bad = run('cloud', 'true', secret);
    assert.equal(bad.status, 0, `${secret}: ${bad.stderr}`);
    assert.match(bad.stderr, message);
    assert.deepEqual(bad.stdout.trim().split(/\r?\n/), ['key=unset', 'hook=unset', 'json=unset', 'started']);
    assert.doesNotMatch(bad.stderr, /sk_|whsec_/);
  }
  // PayPal: su secreto solo se pide con países de PayPal y la tienda encendida; si falta, Stripe sigue igual.
  const id = 'pp_fixture_id'; const pass = 'pp_fixture_pass';
  assert.doesNotMatch(on.stderr, /paypal/i);
  assert.doesNotMatch(run('cloud', 'false', 'MISSING', { paypal: 'AR', paypalSecret: 'MISSING' }).stderr, /asked:beatgaler\/prod\/paypal/);
  for (const [paypalSecret, expected, message] of [
    [JSON.stringify({ PAYPAL_CLIENT_ID: id, PAYPAL_CLIENT_SECRET: pass }), `${id}/${pass}`, /^asked:beatgaler\/prod\/paypal$/m],
    ['MISSING', 'unset/unset', /WARNING: the store is on but the secret beatgaler\/prod\/paypal cannot be read: starting with PayPal off/],
    [JSON.stringify({ PAYPAL_CLIENT_ID: id }), 'unset/unset', /beatgaler\/prod\/paypal has no PAYPAL_CLIENT_SECRET \(expected JSON with PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET\): starting with PayPal off/],
  ]) {
    const out = run('cloud', 'true', good, { paypal: 'AR,CO', paypalSecret });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stderr, message);
    assert.doesNotMatch(out.stderr, /pp_fixture/);
    assert.deepEqual(out.stdout.trim().split(/\r?\n/), ['key=sk_fixture_1', 'hook=whsec_fixture_2', 'json=unset', 'started', `paypal=${expected}`]);
  }
});
