'use strict';

// deploy/aws/rollback-release.sh contra PostgreSQL efímero: una base con todas las migraciones de hoy y una release anterior que no
// conoce las de rollback-safe.txt. Se ejecuta el script real; solo son dobles systemd, curl y el cambio de dueño de los archivos.
// La release anterior es este mismo código sin esos .sql, así que arranca de verdad o se niega de verdad. Los enlaces piden Linux.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Pool } = require('pg');
const { bootCloud } = require('./helpers/boot-gates.cjs');
const { applyMigrations, listMigrations } = require('../postgres-migrations');

const { DATABASE_URL = '', BEATGALER_TEST_PG_ALLOW: pgAllow = '' } = process.env;
assert.ok(DATABASE_URL && pgAllow, 'Requiere la base efímera del runner (DATABASE_URL y BEATGALER_TEST_PG_ALLOW).');
const REPO = path.resolve(__dirname, '..', '..');
const SAFE = fs.readFileSync(path.join(REPO, 'cloud-server/migrations/rollback-safe.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
const OLD = 'a'.repeat(40); const NEW = 'b'.repeat(40);
const PG_ENV = { DATABASE_URL, BEATGALER_POSTGRES_SSL_MODE: 'disable', BEATGALER_SIGNUP_PEPPER: 'test-only-signup-pepper-0123456789abcdef',
  BEATGALER_SECRET_ENVELOPE_KEY_B64: Buffer.alloc(32, 7).toString('base64') };
const DOUBLES = {
  systemctl: 'echo "systemctl $*" >> "$CALLS"',
  // El arranque instalado con «native migrations»: la CLI de la release activa contra la base de la prueba.
  'systemd-run': 'while [ "$1" != native ]; do shift; done; shift\nexec node "$BEATGALER_CLOUD_RELEASES/current/cloud-server/operator/catalog-cli.js" --database-url-env DATABASE_URL "$@"',
  install: 'exec /usr/bin/install -m "$2" "${@:7}"',
  curl: `case "$*" in *readyz*) echo '{"status":"ready","sourceSha":"'"$(cat "$BEATGALER_CLOUD_RELEASES/current/RELEASE_SHA")"'"}';; *) cat "$BEATGALER_WEB_ROOT/current/.well-known/source-sha.txt";; esac`,
};

function host(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...p) => path.join(dir, ...p);
  for (const sha of [OLD, NEW]) {
    const id = sha.slice(0, 12); const release = at('cloud', id);
    // Lo que empaqueta scripts/aws/deploy.sh, con node_modules enlazado.
    for (const p of ['cloud-server', 'deploy/aws', 'package.json', 'src/features/library/catalog/catalogFileCipher.ts']) {
      fs.cpSync(path.join(REPO, p), path.join(release, p), { recursive: true, filter: (f) => !/[\\/](node_modules|tests)$/.test(f) });
    }
    fs.symlinkSync(fs.realpathSync(path.join(REPO, 'cloud-server/node_modules')), path.join(release, 'cloud-server/node_modules'), 'junction');
    fs.writeFileSync(path.join(release, 'RELEASE_SHA'), `${sha}\n`);
    fs.appendFileSync(path.join(release, 'deploy/aws/beatgaler-start.sh'), `# ${id}\n`);
    fs.mkdirSync(at('web/releases', id, '.well-known'), { recursive: true });
    fs.writeFileSync(at('web/releases', id, '.well-known/source-sha.txt'), `${sha}\n`);
  }
  const oldCloud = at('cloud', OLD.slice(0, 12), 'cloud-server'); const newCloud = at('cloud', NEW.slice(0, 12), 'cloud-server');
  for (const name of SAFE) fs.rmSync(path.join(oldCloud, 'migrations', name));
  fs.symlinkSync(at('cloud', NEW.slice(0, 12)), at('cloud/current')); fs.symlinkSync(at('web/releases', NEW.slice(0, 12)), at('web/current'));
  fs.mkdirSync(at('bin'));
  for (const [name, body] of Object.entries(DOUBLES)) fs.writeFileSync(at('bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  fs.writeFileSync(at('start'), 'previo'); fs.writeFileSync(at('calls'), '');
  const rollback = (id = OLD.slice(0, 12)) => spawnSync('bash', [path.join(REPO, 'deploy/aws/rollback-release.sh'), id], { encoding: 'utf8', env: {
    PATH: `${at('bin')}${path.delimiter}${process.env.PATH}`, CALLS: at('calls'), DATABASE_URL, BEATGALER_POSTGRES_SSL_MODE: 'disable',
    BEATGALER_CLOUD_RELEASES: at('cloud'), BEATGALER_WEB_ROOT: at('web'), BEATGALER_START_BIN: at('start'), BEATGALER_WORKER_WAIT_S: '0' } });
  const calls = () => fs.readFileSync(at('calls'), 'utf8').split('\n').filter((l) => l && !l.includes(' show '));
  const active = () => [at('cloud/current'), at('web/current')].map((l) => path.basename(fs.realpathSync(l)));
  const untouched = (out, why) => {
    assert.equal(out.status, 3, out.stdout + out.stderr); assert.match(out.stderr, why); assert.match(out.stderr, /No se ha cambiado nada/);
    assert.deepEqual(active(), [NEW.slice(0, 12), NEW.slice(0, 12)]);
    assert.deepEqual(calls(), []); assert.equal(fs.readFileSync(at('start'), 'utf8'), 'previo');
    for (const name of SAFE) assert.ok(!fs.existsSync(path.join(oldCloud, 'migrations', name)), name);
  };
  return { at, oldCloud, newCloud, rollback, calls, active, untouched, bootOld: () => bootCloud(PG_ENV, { pgAllow, timeoutMs: 90_000, cloudDir: oldCloud }) };
}

test.before(async () => {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1, ssl: false });
  try { await applyMigrations(pool); } finally { await pool.end(); }
});

test('rollback-safe.txt solo nombra migraciones que existen', () => {
  const names = new Set(listMigrations().map((m) => m.name));
  assert.ok(SAFE.length); assert.deepEqual(SAFE.filter((n) => !names.has(n)), []);
});

test('la release anterior no arranca con la base de hoy; tras la vuelta atrás, sí, y la base no cambia', { skip: process.platform === 'win32' }, async (t) => {
  const h = host(t);
  const before = await h.bootOld();
  assert.equal(before.listening, false); assert.match(String(before.failureMessage), /CATALOG_SCHEMA_AHEAD/);
  // Una migración del despliegue que falló y no llegó a la base: no se copia, aunque nadie la haya declarado.
  fs.writeFileSync(path.join(h.newCloud, 'migrations/9999_failed.sql'), 'BEGIN;\nSELECT 1/0;\nCOMMIT;\n');
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1, ssl: false });
  t.after(() => pool.end());
  const ledger = async () => (await pool.query('SELECT * FROM schema_migrations ORDER BY version')).rows;
  const rows = await ledger();

  const out = h.rollback();
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.deepEqual(h.active(), [OLD.slice(0, 12), OLD.slice(0, 12)]);
  assert.match(fs.readFileSync(h.at('start'), 'utf8'), new RegExp(`# ${OLD.slice(0, 12)}\n$`), 'queda el arranque de la release a la que se vuelve');
  assert.deepEqual(h.calls(), ['systemctl stop beatgaler-catalog-worker beatgaler-cloud',
    'systemctl reset-failed beatgaler-cloud beatgaler-catalog-worker', 'systemctl start beatgaler-cloud',
    'systemctl start beatgaler-catalog-worker', 'systemctl is-active --quiet beatgaler-catalog-worker']);
  assert.ok(!fs.existsSync(path.join(h.oldCloud, 'migrations/9999_failed.sql')));

  const after = await h.bootOld();
  assert.equal(after.listening, true, after.output.slice(-1500));
  assert.deepEqual(await ledger(), rows);

  // La misma orden regresa a la nueva, aunque la activa sea una que no traía este script.
  fs.rmSync(h.at('cloud', OLD.slice(0, 12), 'deploy/aws/rollback-release.sh'));
  const forward = h.rollback(NEW.slice(0, 12));
  assert.equal(forward.status, 0, forward.stdout + forward.stderr);
  assert.deepEqual(h.active(), [NEW.slice(0, 12), NEW.slice(0, 12)]);
});

test('se niega sin cambiar nada: migración sin declarar, .sql distinto, release que no está o ya activa', { skip: process.platform === 'win32' }, (t) => {
  const h = host(t);
  const safe = path.join(h.newCloud, 'migrations/rollback-safe.txt'); const listed = fs.readFileSync(safe, 'utf8');
  fs.writeFileSync(safe, listed.replace(SAFE.at(-1), `# ${SAFE.at(-1)}`));
  h.untouched(h.rollback(), new RegExp(`${SAFE.at(-1)} no está declarada`));
  fs.writeFileSync(safe, listed);
  const first = path.join(h.oldCloud, 'migrations', listMigrations()[0].name); const sql = fs.readFileSync(first, 'utf8');
  fs.writeFileSync(first, `${sql}-- otra\n`);
  h.untouched(h.rollback(), /no es igual en las dos releases/);
  fs.writeFileSync(first, sql);
  h.untouched(h.rollback('c'.repeat(12)), /no está la release Cloud/);
  h.untouched(h.rollback(NEW.slice(0, 12)), /ya es la release activa/);
  const web = h.at('web/releases', OLD.slice(0, 12), '.well-known/source-sha.txt');
  fs.writeFileSync(web, `${NEW}\n`);
  h.untouched(h.rollback(), /no está la release Web/);
});
