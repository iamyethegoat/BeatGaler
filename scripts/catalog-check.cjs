#!/usr/bin/env node
'use strict';
// Pruebas del catálogo PostgreSQL: cada archivo de cloud-server/tests/catalog y catalog-harness, una vez y en su propio proceso.
//
//   node scripts/catalog-check.cjs unit          *.test.cjs, sin base de datos ni red externa
//   node scripts/catalog-check.cjs integration   *.integration.cjs, solo en CI (PostgreSQL desechable del descriptor)
//   --out <dir>   registros y resumen; por defecto tmp/catalog-check/
//   --dir <dir>   otra carpeta de pruebas (la usan las pruebas de este programa)
//
// Sale con 0 si todo pasa · 1 si algo falla, se salta, está vacío o intenta salir a la red · 2 por mal uso · 3 si falta un requisito.
// El hijo NO hereda el entorno: se construye por lista permitida. Nunca se imprimen valores de variables.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const TESTS = path.join(REPO, 'cloud-server', 'tests');
const helper = (name) => path.join(TESTS, 'helpers', name);
// Guarda de red, y dotenv inerte: hay módulos que cargan cloud-server/.env por ruta explícita al importarse.
const PRELOADS = [helper('catalog-net-guard.cjs'), helper('no-dotenv.cjs')];
const { findLocalSecretFiles, REFUSAL_HELP } = require(helper('local-secret-files.cjs'));
const SUITES = { unit: /\.test\.cjs$/, integration: /\.integration\.cjs$/ };
const CASE_TIMEOUT_MS = 900_000;
const EXIT = { PASS: 0, FAIL: 1, USAGE: 2, PREREQ: 3 };

// Variables de sistema que necesita un proceso Node; ninguna es credencial.
const ENV_ALLOW = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'TZ', 'CI', 'GITHUB_ACTIONS'];
const ENV_DB = ['CATALOG_TEST_ADMIN_URL', 'CATALOG_TEST_INSTANCE_ID'];
const SENSITIVE = /DATABASE_URL|^PG|AWS|TELEGRAM|POLAR|SMTP|SES_|SECRET|TOKEN|PASSWORD|PASSWD|_KEY|APIKEY|BEATGALER|MASTER|BOT_|COOKIE|SESSION/i;

const stop = (exit, message) => { throw Object.assign(new Error(message), { exit }); };

function parseArgs(argv) {
  const out = { suite: null, outDir: null, dirs: [path.join(TESTS, 'catalog-harness'), path.join(TESTS, 'catalog')] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out.outDir = argv[++i];
    else if (a === '--dir') out.dirs = [path.resolve(argv[++i] || '')];
    else if (!a.startsWith('-') && !out.suite) out.suite = a;
    else stop(EXIT.USAGE, `argumento no admitido: ${a}`);
  }
  if (!Object.hasOwn(SUITES, out.suite ?? '')) stop(EXIT.USAGE, `suite inexistente: ${out.suite ?? '(ninguna)'}`);
  return out;
}

const pick = (names) => Object.fromEntries(names.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));

function databaseTarget(env) {
  try { return require(helper('catalog-test-db.cjs')).validateAdminTarget({ env }); }
  catch (e) { return stop(EXIT.PREREQ, `falta el PostgreSQL desechable del catálogo o no es el permitido: ${e.code || e.message}`); }
}

function parseTap(text) {
  const n = (k) => { const m = new RegExp(`^# ${k} (\\d+)`, 'm').exec(text); return m ? Number(m[1]) : null; };
  // node --test cuenta un archivo sin test() como una prueba aprobada con el nombre del archivo.
  return { tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), todo: n('todo'), cancelled: n('cancelled'), fileWithoutTests: /^# Subtest: .*\.(c|m)?js$/m.test(text) };
}

function readNet(file) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const sum = (k) => lines.reduce((total, line) => total + line[k], 0);
  return { processes: lines.length, attempts: sum('attempts'), blocked: sum('blocked'), allowed: sum('allowed'), invalidPolicy: lines.some((l) => l.invalid_policy), detail: lines.flatMap((l) => l.detail).slice(0, 20) };
}

function runCase(file, { outDir, runId, env, policy }) {
  return new Promise((resolve) => {
    const id = path.basename(file, '.cjs');
    const netFile = path.join(outDir, `${id}.net.jsonl`);
    const logFile = path.join(outDir, `${id}.log`);
    const started = Date.now();
    const child = spawn(process.execPath, ['--no-warnings', '--test', '--test-reporter=tap', '--test-concurrency=1', file], {
      cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...env, CATALOG_NET_POLICY: policy, CATALOG_NET_REPORT: netFile, CATALOG_CHECK_RUN_ID: runId, NODE_OPTIONS: PRELOADS.map((p) => `--require=${p}`).join(' ') },
    });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d)); child.stderr.on('data', (d) => chunks.push(d));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, CASE_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString('utf8');
      fs.writeFileSync(logFile, out);
      const tap = parseTap(out);
      const net = readNet(netFile);
      const reasons = [
        timedOut && 'TIMEOUT', code !== 0 && `EXIT_${code}`,
        tap.tests === null ? 'TAP_SUMMARY_MISSING' : (tap.tests === 0 || tap.fileWithoutTests) && 'EMPTY',
        tap.fail > 0 && 'TEST_FAIL', (tap.skipped > 0 || tap.todo > 0) && 'SKIPPED', tap.cancelled > 0 && 'CANCELLED',
        net.processes === 0 && 'NET_GUARD_MISSING', net.invalidPolicy && 'NET_POLICY_INVALID',
        net.blocked > 0 && 'NETWORK_BLOCKED',
      ].filter(Boolean);
      const result = { id, result: reasons.length ? 'FAIL' : 'PASS', reasons, tap, net, durationMs: Date.now() - started, log: logFile };
      console.log(`${result.result} ${id} tests=${tap.tests} (${(result.durationMs / 1000).toFixed(1)}s) ${reasons.join(',')}`);
      // Lo que falla se lee aquí mismo, sin descargar nada: desde la primera prueba rota, sin las que pasaron.
      if (reasons.length) {
        const lines = out.split(/\r?\n/);
        const first = Math.max(0, lines.findIndex((l) => /^\s*not ok /.test(l)));
        console.log([...lines.slice(first, first + 60), ...net.detail.map((d) => `red: ${JSON.stringify(d)}`)].map((l) => `    ${l}`).join('\n'));
      }
      resolve(result);
    });
  });
}

async function main(argv) {
  const { suite, outDir: wanted, dirs } = parseArgs(argv);
  // Credenciales o estado locales junto al código (los leen por ruta fija módulos del Cloud): aquí no se ejecuta nada.
  const secrets = findLocalSecretFiles(REPO);
  if (secrets.length) stop(EXIT.PREREQ, `este checkout contiene archivos locales con credenciales o estado real (${secrets.length}; no se leen ni se muestran).\n${REFUSAL_HELP}`);
  const env = pick(suite === 'integration' ? [...ENV_ALLOW, ...ENV_DB] : ENV_ALLOW);
  const target = suite === 'integration' ? databaseTarget(env) : null;
  const files = dirs.flatMap((dir) => fs.readdirSync(dir).filter((name) => SUITES[suite].test(name)).sort().map((name) => path.join(dir, name)));
  if (!files.length) stop(EXIT.FAIL, 'no hay pruebas que ejecutar');
  const runId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const outDir = path.resolve(wanted || path.join(REPO, 'tmp', 'catalog-check', `${suite}-${runId}`));
  fs.mkdirSync(outDir, { recursive: true });
  const dropped = Object.keys(process.env).filter((k) => !(k in env) && SENSITIVE.test(k)).sort();
  if (dropped.length) console.log(`variables sensibles que las pruebas no reciben: ${dropped.join(', ')}`);
  const cases = [];
  for (const file of files) cases.push(await runCase(file, { outDir, runId, env, policy: target ? `descriptor:${target.host}:${target.port}` : 'loopback' }));
  const failed = cases.filter((c) => c.result !== 'PASS');
  fs.writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify({ suite, cases }, null, 2)}\n`);
  console.log(`catalog-check ${suite}: ${cases.length - failed.length}/${cases.length} archivos, ${cases.reduce((n, c) => n + (c.tap.tests || 0), 0)} pruebas${failed.length ? ` · FALLAN: ${failed.map((c) => c.id).join(', ')}` : ''}\nregistros: ${outDir}`);
  return failed.length ? EXIT.FAIL : EXIT.PASS;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(`catalog-check: ${error.message}`); process.exitCode = error.exit || EXIT.FAIL; });
