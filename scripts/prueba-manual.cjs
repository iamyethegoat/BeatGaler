#!/usr/bin/env node
'use strict';
// Prueba manual del propietario: una sola orden levanta Web + Cloud + worker del catálogo sobre una base PostgreSQL
// desechable del laboratorio, con proveedores FALSOS (correo, Google, X, Telegram y cobro), y al parar lo borra todo.
//   node scripts/prueba-manual.cjs            arranca (parar: Ctrl+C, escribir `stop` o cerrar la ventana)
//   node scripts/prueba-manual.cjs limpiar    borra lo que dejó una ejecución cortada a la fuerza
//   node scripts/prueba-manual.cjs --telefono además abre una puerta HTTPS en la red local para probar desde un teléfono
// Guía: docs/operations/PRUEBA-MANUAL.md. Nunca lee .env*, nunca sale a Internet (solo habla con 127.0.0.1; con --telefono
// además escucha en la red local) y se niega ante credenciales o URLs reales en el entorno.
const { fork, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { parseArgs } = require('node:util');
const { LabRefusal, adminTarget, verifySentinel, withAdmin } = require('./cloud-test-pg.cjs');
const { openPhoneDoor, TELEGRAM_PREFIX, MAIL_PATH } = require('./prueba-manual/puerta-telefono.cjs');

const ROOT = path.resolve(__dirname, '..');
const HELPERS = path.join(ROOT, 'cloud-server', 'tests', 'helpers');
const { LOCAL_SECRET_FILES } = require(path.join(HELPERS, 'local-secret-files.cjs'));
const PRELOADS = ['catalog-net-guard.cjs', 'no-dotenv.cjs', 'pg-port-guard.cjs'].map(file => path.join(HELPERS, file));
const HOME = path.join(os.tmpdir(), 'beatgaler-prueba-manual');
const REGISTRY = path.join(HOME, 'registro.json');
const LAB_INPUTS = ['BEATGALER_CLOUD_TEST_ADMIN_URL', 'BEATGALER_CLOUD_TEST_INSTANCE_ID'];
// El laboratorio PostgreSQL de WSL (scripts/prueba-manual/pg-lab.sh). Otro solo con las dos variables de LAB_INPUTS.
const LAB_DEFAULT = {
  BEATGALER_CLOUD_TEST_ADMIN_URL: 'postgres://bg_lab_admin@127.0.0.1:54329/postgres',
  BEATGALER_CLOUD_TEST_INSTANCE_ID: 'bgct-m71ef-local-0123456789',
};
const SENSITIVE_PREFIX = /^(?:AWS_|BILLING_|CATALOG_NET_|DATABASE_|DOTENV_|GOOGLE_|MANAGER_BOT_|MASTER_SESSION|NODE_(?!ENV$)|OAUTH_|PG|POLAR_|TELEGRAM_|X_CLIENT_|BEATGALER_|VITE_|STAGE1_)/i;
const SENSITIVE_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?|KEY|SESSION)(?:_|$)/i;
const REAL_VALUE = /beatgaler\.com|amazonaws\.com|rds\.|api\.telegram\.org|polar\.sh|googleapis\.com/i;
const PASS = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'LANG', 'TZ'];
const say = message => console.log(message);

class Refusal extends Error {}

function guardEnvironment(env) {
  for (const [key, value] of Object.entries(env)) {
    if (LAB_INPUTS.includes(key.toUpperCase())) continue;
    if (SENSITIVE_PREFIX.test(key) || SENSITIVE_NAME.test(key)) {
      throw new Refusal(`la variable ${key} parece una credencial o configuración real. Abre una ventana nueva de PowerShell y vuelve a intentarlo.`);
    }
    if (REAL_VALUE.test(String(value))) throw new Refusal(`la variable ${key} apunta a un servicio real. Abre una ventana nueva y vuelve a intentarlo.`);
  }
  // Archivos que el Cloud lee por ruta fija junto al código (no se abren: solo se comprueba que no existan).
  const found = LOCAL_SECRET_FILES.filter(name => fs.existsSync(path.join(ROOT, 'cloud-server', name)));
  if (found.length) throw new Refusal(`este checkout contiene estado real (${found.join(', ')}); usa una copia limpia del repositorio.`);
}

function requirements() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) throw new Refusal(`hace falta Node.js 22 (tienes ${process.versions.node}).`);
  for (const dir of [path.join(ROOT, 'node_modules', 'vite'), path.join(ROOT, 'cloud-server', 'node_modules', 'pg')]) {
    if (!fs.existsSync(dir)) throw new Refusal(`faltan dependencias (${path.relative(ROOT, dir)}). Ejecuta antes: npm install y, en cloud-server, npm install.`);
  }
}

function probe(host, port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(1000, () => { socket.destroy(); resolve('busy'); });
    socket.once('connect', () => { socket.destroy(); resolve('busy'); });
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED' || (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH'].includes(error.code)) ? 'free' : 'busy'));
  });
}

// Un WSL recién encendido tarda unos segundos en dejar ver sus puertos desde Windows.
async function waitListening(host, port, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while ((await probe(host, port)) === 'free') {
    if (Date.now() >= deadline) throw new Refusal(`PostgreSQL de prueba no respondió en el puerto ${port}. Vuelve a intentarlo.`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

async function checkPorts(ports) {
  for (const port of Object.values(ports)) {
    if ((await probe('127.0.0.1', port)) !== 'free' || (await probe('::1', port)) !== 'free') {
      throw new Refusal(`el puerto ${port} está ocupado. Cierra lo que lo use o elige otra base: --puerto <número>.`);
    }
  }
}

function wslLab(action) {
  const script = path.join(__dirname, 'prueba-manual', 'pg-lab.sh').replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`);
  const r = spawnSync('wsl', ['-u', 'postgres', '--', 'bash', script, action], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  const out = `${r.stdout || ''}`.replace(/\u0000/g, '').trim().split('\n').pop();
  if (r.status !== 0) throw new Refusal(`no se pudo ${action === 'start' ? 'arrancar' : 'parar'} PostgreSQL en WSL (${out || r.error?.code || r.status}). ¿Está instalado WSL con PostgreSQL 18?`);
  return out;
}

function labConnection(target) {
  const url = target.url;
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: target.port, user: decodeURIComponent(url.username),
    database: decodeURIComponent(url.pathname.slice(1)), password: decodeURIComponent(url.password) || (() => null),
    ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 30_000 };
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'win32') return true;
  const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  return r.status !== 0 || /node/i.test(r.stdout || '');
}

function killTree(pid) {
  if (!alive(pid)) return;
  if (process.platform !== 'win32') { try { process.kill(pid, 'SIGKILL'); } catch { /* ya terminó */ } return; }
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
}

function readRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')); } catch { return null; }
}
function writeRegistry(state) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(REGISTRY, JSON.stringify(state, null, 2));
}

// Borra exactamente lo que registró una ejecución: procesos, base, directorio y, si los arrancó ella, PostgreSQL.
async function cleanup(state) {
  const problems = [];
  for (const pid of state.children || []) killTree(pid);
  if (state.db) {
    try {
      const target = adminTarget(state.lab, { local: true });
      await withAdmin(ROOT, labConnection(target), async client => {
        await verifySentinel(client, target);
        await client.query(`DROP DATABASE IF EXISTS "${state.db}" WITH (FORCE)`);
      });
    } catch (error) { problems.push(`base ${state.db}: ${error.message}`); }
  }
  if (state.dir) {
    try { fs.rmSync(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { problems.push(`directorio ${state.dir}`); }
  }
  if (state.pg === 'CREATED' || state.pg === 'STARTED') {
    try { wslLab(state.pg === 'CREATED' ? 'purge' : 'stop'); } catch (error) { problems.push(error.message); }
  }
  if (!problems.length) {
    fs.rmSync(REGISTRY, { force: true });
    try { fs.rmdirSync(HOME); } catch { /* conserva otra ejecución o archivos ajenos */ }
  }
  return problems;
}

async function cleanLeftovers({ explicit }) {
  const state = readRegistry();
  if (!state) { if (explicit) say('No hay nada que limpiar.'); return; }
  if (state.pid !== process.pid && alive(state.pid)) {
    throw new Refusal('ya hay una prueba manual en marcha en otra ventana. Párala allí (Ctrl+C o `stop`).');
  }
  say('Limpiando lo que dejó la ejecución anterior...');
  const problems = await cleanup(state);
  if (problems.length) throw new Refusal(`no se pudo limpiar todo: ${problems.join('; ')}`);
  say('Limpio.');
}

function spawnChild(file, { env, log, execArgv = [] }) {
  const out = fs.openSync(log, 'a');
  return fork(file, [], { cwd: path.dirname(log), env, execArgv, stdio: ['ignore', out, out, 'ipc'], windowsHide: true });
}

function waitMessage(child, type, ms, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} no respondió a tiempo`)), ms);
    const onMessage = message => {
      if (message?.type === 'failed') { cleanupWait(); reject(new Error(`${what} falló (${message.reason})`)); }
      if (message?.type === type) { cleanupWait(); resolve(message); }
    };
    const onExit = () => { cleanupWait(); reject(new Error(`${what} terminó antes de tiempo`)); };
    function cleanupWait() { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); }
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}

function stopChild(child, ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => { killTree(child.pid); resolve(); }, ms);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.send('shutdown'); } catch { killTree(child.pid); }
  });
}

async function start(values) {
  // Orden: primero las negativas que no dependen de lo instalado (entorno, argumentos, puertos, URL del laboratorio) y
  // después las dependencias; así cada negativa es la misma en cualquier máquina. Nada se crea antes de writeRegistry.
  guardEnvironment(process.env);
  const base = Number(values.puerto);
  if (!Number.isInteger(base) || base < 1024 || base > 65000) throw new Refusal('--puerto debe estar entre 1024 y 65000.');
  const beats = Number(values.beats);
  if (!Number.isInteger(beats) || beats < 0 || beats > 200) throw new Refusal('--beats debe estar entre 0 y 200.');
  // El identificador de cliente de Google es público (viaja en la página); con él, «Connect YouTube» habla con el Google real.
  const googleClient = values['cliente-google'];
  if (googleClient && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(googleClient)) throw new Refusal('--cliente-google debe ser un identificador de cliente de Google (termina en .apps.googleusercontent.com).');
  // Limpiar restos de una ejecución cortada necesita pg (borra su base) y libera sus puertos antes de comprobarlos.
  if (readRegistry()) requirements();
  await cleanLeftovers({ explicit: false });
  const ports = { web: base, cloud: base + 1, aux: base + 2, telegram: base + 3, ...(values.telefono ? { phone: base + 4 } : {}) };
  await checkPorts(ports);

  const lab = Object.fromEntries(LAB_INPUTS.map(key => [key, process.env[key] || '']));
  const custom = Boolean(lab.BEATGALER_CLOUD_TEST_ADMIN_URL);
  Object.assign(lab, custom ? {} : LAB_DEFAULT);
  const target = adminTarget(lab, { local: true });
  if (REAL_VALUE.test(target.url.href)) throw new Refusal('la URL de PostgreSQL no es local.');
  requirements();
  const state = { pid: process.pid, lab, startedAt: new Date().toISOString(), children: [] };
  const labHost = target.url.hostname.replace(/^\[|\]$/g, '');
  if ((await probe(labHost, target.port)) === 'free') {
    if (custom) throw new Refusal(`no hay PostgreSQL en el puerto ${target.port}.`);
    say('Arrancando PostgreSQL de prueba en WSL...');
    state.pg = wslLab('start');
  }
  writeRegistry(state);
  if (state.pg) await waitListening(labHost, target.port);
  await withAdmin(ROOT, labConnection(target), client => verifySentinel(client, target));

  state.db = `bgpm_${randomBytes(12).toString('hex')}`;
  writeRegistry(state);
  await withAdmin(ROOT, labConnection(target), client => client.query(`CREATE DATABASE "${state.db}" TEMPLATE template0`));
  state.dir = fs.mkdtempSync(path.join(HOME, 'run-'));
  writeRegistry(state);
  for (const sub of ['tmp', 'cloud-state', 'env-vacio', 'diag', 'uploads']) fs.mkdirSync(path.join(state.dir, sub));

  const demo = { userId: 'usr_demo_prueba', email: 'demo@prueba.local', password: `Demo-${randomBytes(6).toString('base64url')}` };
  const config = { ports, dir: state.dir, envDir: path.join(state.dir, 'env-vacio'), beats, demo };
  const databaseUrl = new URL(target.url.href);
  databaseUrl.pathname = `/${state.db}`;
  const tmp = path.join(state.dir, 'tmp');
  const passEnv = Object.fromEntries(PASS.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const common = { ...passEnv, TEMP: tmp, TMP: tmp, TMPDIR: tmp, PRUEBA_MANUAL: JSON.stringify(config) };
  const s = sub => path.join(state.dir, sub);
  const cloudEnv = {
    ...common, NODE_ENV: 'development', BEATGALER_DEPLOYMENT_ENV: 'test', PORT: String(ports.cloud),
    CATALOG_NET_POLICY: 'loopback', BEATGALER_TEST_PG_ALLOW: `${target.url.hostname}:${target.port}`,
    DATABASE_URL: databaseUrl.href, PGPASSFILE: s('no-pgpass'), BEATGALER_POSTGRES_ENABLED: 'true', BEATGALER_POSTGRES_SSL_MODE: 'disable',
    BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256: randomBytes(32).toString('hex'),
    BEATGALER_SECRET_ENVELOPE_PROVIDER: 'development', BEATGALER_SECRET_ENVELOPE_KEY_B64: randomBytes(32).toString('base64'),
    BEATGALER_SIGNUP_PEPPER: randomBytes(32).toString('hex'), BEATGALER_STATE_DIR: s('cloud-state'), BEATGALER_SHUTDOWN_GRACE_MS: '2000',
    BEATGALER_PUBLIC_REGISTRATION: '1', BEATGALER_OAUTH_PUBLIC_BASE: `https://127.0.0.1:${ports.cloud}`,
    BEATGALER_DIRECT_TRANSPORT: 'false', BEATGALER_DIRECT_REQUIRED: 'false', BILLING_PROVIDER_ENVIRONMENT: 'sandbox',
    BEATGALER_CATALOG_NATIVE_ENABLED: 'true', BEATGALER_CATALOG_DIRECT_ENABLED: 'true', BEATGALER_CATALOG_PREFIX_PACKS_ENABLED: 'true',
    // Perfil, amigos, Inbox e historial, como en producción; la tienda no, que pide las claves de los cobros.
    BEATGALER_DOORS_ENABLED: 'true', BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_HISTORY_ENABLED: 'true', BEATGALER_COWORK_ENABLED: 'true', BEATGALER_LOOKS_ENABLED: 'true',
    BEATGALER_CATALOG_DIRECT_PREWARM_BOTS: '0', DIRECT_DIAGNOSTICS_DIR: s('diag'), BEATGALER_PROJECT_UPLOAD_TEMP_DIR: `${s('uploads')}${path.sep}`,
    TRANSPORT_BOTS_FILE: s('no-pool.json'), TRANSPORT_POOL_STATE: s('pool-state.json'), MASTERS_FILE: s('no-masters.json'),
    VAULT_REGISTRY_FILE: s('vaults.json'), AWS_CONFIG_FILE: s('no-aws-config'), AWS_SHARED_CREDENTIALS_FILE: s('no-aws-credentials'),
    AWS_EC2_METADATA_DISABLED: 'true',
  };
  const webEnv = {
    ...common, STAGE1_CLOUD_URL: `http://127.0.0.1:${ports.cloud}`,
    // Con la puerta del teléfono la Web se abre siempre por ella, y el Telegram falso cuelga de su misma dirección.
    VITE_CATALOG_LAB_DIRECT: ports.phone ? TELEGRAM_PREFIX : `http://127.0.0.1:${ports.telegram}`, CATALOG_NET_POLICY: 'loopback',
    // El Publisher se enciende al nombrar un cliente de Google; con --publisher a secas vale uno inventado (la conexión real fallará).
    ...(values.publisher || googleClient ? { VITE_YOUTUBE_OAUTH_CLIENT_ID: googleClient || 'prueba.apps.googleusercontent.com' } : {}),
  };

  say('Arrancando Cloud (con su worker del catálogo) y Web. La primera vez puede tardar un par de minutos...');
  const cloud = spawnChild(path.join(__dirname, 'prueba-manual', 'cloud.cjs'), { env: cloudEnv, log: s('cloud.log'), execArgv: PRELOADS.flatMap(file => ['--require', file]) });
  state.children.push(cloud.pid);
  writeRegistry(state);
  const cloudReady = waitMessage(cloud, 'listening', 120_000, 'El Cloud');
  const seeded = beats ? waitMessage(cloud, 'seeded', 120_000 + beats * 5000, 'La siembra de beats') : Promise.resolve();
  const web = spawnChild(path.join(__dirname, 'prueba-manual', 'web.mjs'), { env: webEnv, log: s('web.log'), execArgv: ['--require', PRELOADS[0]] });
  state.children.push(web.pid);
  writeRegistry(state);
  const webReady = waitMessage(web, 'listening', 240_000, 'La Web');
  return { state, cloud, web, ready: Promise.all([cloudReady, seeded, webReady]), ports, demo };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      puerto: { type: 'string', default: '5170' }, beats: { type: 'string', default: '12' },
      publisher: { type: 'boolean', default: false }, 'cliente-google': { type: 'string' }, telefono: { type: 'boolean', default: false } } });
  } catch { throw new Refusal('uso: node scripts/prueba-manual.cjs [limpiar] [--puerto 5170] [--beats 12] [--publisher] [--cliente-google <id>] [--telefono]'); }
  const command = parsed.positionals[0] || 'iniciar';
  if (command === 'limpiar') return cleanLeftovers({ explicit: true });
  if (command !== 'iniciar') throw new Refusal('órdenes válidas: iniciar (por defecto) y limpiar.');

  const stop = new AbortController();
  const onSignal = () => stop.abort('señal');
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'];
  for (const signal of signals) process.on(signal, onSignal);
  const input = createInterface({ input: process.stdin, terminal: false });
  input.on('line', line => { if (line.trim().toLowerCase() === 'stop') stop.abort('stop'); });
  input.once('close', () => { if (!process.stdin.isTTY) stop.abort('fin de la entrada'); });

  let run;
  let door = null;
  let failure = null;
  try {
    run = await start(parsed.values);
    const stopped = new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
    const died = new Promise(resolve => {
      run.cloud.once('exit', () => resolve('el Cloud se detuvo'));
      run.web.once('exit', () => resolve('la Web se detuvo'));
    });
    const outcome = await Promise.race([run.ready.then(() => 'ready'), stopped.then(() => 'stopped'), died]);
    if (outcome === 'ready') {
      const { ports, demo, state } = run;
      if (ports.phone) door = await openPhoneDoor({ dir: state.dir, port: ports.phone, web: ports.web, telegram: ports.telegram, mail: ports.aux });
      say([
        '',
        '================ BeatGaler · PRUEBA MANUAL (todo es falso y local) ================',
        ...(door ? [
          `  En el TELÉFONO (misma wifi): ${door.urls.join('   o   ')}`,
          `  En este PC:             https://127.0.0.1:${ports.phone}`,
          `  Códigos de correo en el teléfono: ${door.urls[0]}${MAIL_PATH}   (el correo es FALSO: no llega a tu buzón real)`,
          '  El navegador avisará de que no conoce el certificado: «Avanzado» → «Continuar». Es el de esta prueba.',
          '  Si Windows pregunta por el cortafuegos, permite el acceso en redes privadas.',
        ] : [`  Abre la app:            http://127.0.0.1:${ports.web}`]),
        `  Bandeja de correo:      http://127.0.0.1:${ports.aux}/correo   (también ${path.join(state.dir, 'correo.txt')})`,
        `  Acciones de cuenta:     http://127.0.0.1:${ports.aux}/cuenta   (recuperación, sesiones, exportar y borrar)`,
        `  Cuenta con beats:       ${demo.email}  /  ${demo.password}`,
        '  El correo es FALSO: los códigos de registro aparecen en la bandeja de arriba, no en tu buzón real.',
        '  Google y X son falsos: te piden un correo o un usuario inventado.',
        '  Para PARAR y borrarlo todo: Ctrl+C, escribe stop y pulsa Intro, o cierra esta ventana.',
        '====================================================================================',
        '',
      ].join('\n'));
      const after = await Promise.race([stopped.then(() => null), died]);
      if (after) failure = new Error(`${after}; ver ${path.join(run.state.dir, '*.log')}`);
    } else if (outcome !== 'stopped') {
      failure = new Error(outcome);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (failure && run?.state?.dir) {
      for (const log of ['cloud.log', 'web.log']) {
        try { console.error(`--- últimas líneas de ${log} ---\n${fs.readFileSync(path.join(run.state.dir, log), 'utf8').split('\n').slice(-15).join('\n')}`); } catch { /* sin registro */ }
      }
    }
    say('Parando y borrando todo lo creado...');
    await Promise.all([stopChild(run?.cloud, 20_000), stopChild(run?.web, 10_000), door?.close()]);
    const state = readRegistry();
    const problems = state && state.pid === process.pid ? await cleanup(state) : [];
    input.close();
    for (const signal of signals) process.off(signal, onSignal);
    if (problems.length) {
      console.error(`No se pudo limpiar todo: ${problems.join('; ')}\nEjecuta: node scripts/prueba-manual.cjs limpiar`);
      process.exitCode = 1;
    } else {
      say('Parado. Base, directorio y procesos de la prueba borrados.');
    }
  }
  if (failure) throw failure;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`prueba-manual: ${error instanceof Refusal || error instanceof LabRefusal ? 'NEGADO: ' : 'ERROR: '}${error.message}`);
    process.exitCode = error instanceof Refusal || error instanceof LabRefusal ? 2 : 1;
  });
}

module.exports = { guardEnvironment, Refusal, waitListening };
