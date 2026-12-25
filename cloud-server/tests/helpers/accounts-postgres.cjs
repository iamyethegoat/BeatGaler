'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { applyMigrations } = require('../../postgres-migrations');
const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('../../password-kdf');
const { emailHash } = require('../../email-verification-authority');

const { webHeaders, webAnswer } = require('./web-client.cjs');

const password = 'accounts-postgres-fixture-password';
const sha256 = value => createHash('sha256').update(value).digest('hex');
// U1: OAuth solo acepta el Host exacto de BEATGALER_OAUTH_PUBLIC_BASE (sin él, toda ruta OAuth falla cerrada).
const oauthBase = 'https://beatgaler.test';

function runnerDatabase() {
  // El runner comprueba bg_test_lab.lab_identity antes de crear esta base.
  const { DATABASE_URL: url, BEATGALER_TEST_PG_ALLOW: allow, BEATGALER_ALLOW_DESTRUCTIVE_PG_TEST: optedIn } = process.env;
  assert.ok(url && allow && optedIn === 'true', 'Ejecutar con scripts/run-cloud-tests.mjs --integration y su centinela.');
  const target = new URL(url);
  assert.match(target.protocol, /^postgres(?:ql)?:$/);
  assert.match(target.hostname, /^(?:127\.0\.0\.1|localhost|\[::1\])$/);
  const port = Number(target.port || 5432);
  assert.equal(`${target.hostname}:${port}`, allow, 'La base debe usar el destino verificado por el runner.');
  assert.ok(port !== 5432 || (process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'),
    'El puerto local 5432 está excluido.');
  assert.match(target.pathname, /^\/bgct_\d+_[a-z0-9]+_\d+$/);
  return { url, allow };
}

async function seedAccount(pool, name, number) {
  const account = { id: `usr_${name}`, email: `${name}@example.test`, installation: `install_${name}` };
  const salt = randomBytes(16).toString('hex');
  await pool.query(`INSERT INTO users(id,username,username_source,email,password_hash,password_hash_algorithm,password_salt)
    VALUES($1,$2,'beatgaler',$3,$4,$6,$5)`, [account.id, `${name.replace(/[^a-z0-9._]/g, "")}#0001`, account.email,
    await hashPassword(password, salt), salt, PASSWORD_HASH_ALGORITHM]);
  await pool.query(`INSERT INTO vaults(id,user_id,telegram_chat_id,title) VALUES($1,$2,$3,'Vault de prueba')`,
    [`vault_${name}`, account.id, `-1000000000${number}`]);
  return account;
}

async function markVerifiedEmail(pool, userId, email, verifiedAt = new Date()) {
  await pool.query(`INSERT INTO user_email_verifications(user_id, email_hash, verified_at) VALUES ($1, $2, $3)`,
    [userId, emailHash(email), verifiedAt]);
}

function readMail(stateDir) {
  const file = path.join(stateDir, 'mail.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}

// Espera a que terminen las entregas de la tabla común, o solo las de un alta, y las devuelve. El alta guarda la suya antes
// de responder. Cada envío suma un intento antes de empezar y la entrega termina después, así que ya no queda ninguno.
async function settledDeliveries(pool, signupId = null) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await pool.query(`SELECT state, attempt_count FROM auth_delivery_outbox
      WHERE $1::text IS NULL OR signup_id = $1`, [signupId]);
    if (rows.every(({ state }) => ['SENT', 'FAILED', 'CANCELLED'].includes(state))) return rows;
    assert.ok(Date.now() < deadline, `quedan entregas sin terminar: ${JSON.stringify(rows)}`);
    await delay(25);
  }
}

async function withAccountsPostgres(exercise, { characterizeMultipleClouds = false } = {}) {
  const { url, allow } = runnerDatabase();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-accounts-pg-'));
  const pool = new Pool({ connectionString: url, ssl: false, max: 2, connectionTimeoutMillis: 5000 });
  const workers = [];
  const launched = [];

  function launch(name, { retryMs, catalogWorker = false, worker = 'accounts-postgres.worker.cjs', args = [], poolMax = 4, env: extraEnv = {} } = {}) {
    const stateDir = path.join(root, name);
    fs.mkdirSync(stateDir, { recursive: true });
    const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'TZ']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    Object.assign(env, {
      NODE_ENV: 'development', DATABASE_URL: url, BEATGALER_TEST_PG_ALLOW: allow, CATALOG_NET_POLICY: 'loopback',
      BEATGALER_POSTGRES_ENABLED: 'true', BEATGALER_POSTGRES_SSL_MODE: 'disable', BEATGALER_POSTGRES_POOL_MAX: String(poolMax),
      BEATGALER_SHUTDOWN_GRACE_MS: '1000',
      BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres',
      BEATGALER_SECRET_ENVELOPE_KEY_B64: Buffer.alloc(32, 7).toString('base64'),
      BEATGALER_SIGNUP_PEPPER: 'accounts-postgres-test-pepper-0123456789abcdef',
      BEATGALER_STATE_DIR: stateDir, BEATGALER_DIRECT_TRANSPORT: 'false',
      TRANSPORT_BOTS_FILE: path.join(stateDir, 'no-pool.json'), TRANSPORT_POOL_STATE: path.join(stateDir, 'pool-state.json'),
      MASTERS_FILE: path.join(stateDir, 'no-masters.json'), VAULT_REGISTRY_FILE: path.join(stateDir, 'vaults.json'),
      DIRECT_DIAGNOSTICS_DIR: path.join(stateDir, 'diag'),
      AWS_CONFIG_FILE: path.join(stateDir, 'no-aws-config'), AWS_SHARED_CREDENTIALS_FILE: path.join(stateDir, 'no-aws-credentials'),
      AWS_EC2_METADATA_DISABLED: 'true',
      BEATGALER_OAUTH_PUBLIC_BASE: oauthBase, ...extraEnv,
    });
    const preloads = ['catalog-net-guard.cjs', 'no-dotenv.cjs', 'pg-port-guard.cjs'];
    if (catalogWorker) Object.assign(env, {
      BEATGALER_CATALOG_WORKER_ENABLED: 'true', BEATGALER_CATALOG_NATIVE_ENABLED: 'true',
    });
    const entry = catalogWorker ? '../../catalog-worker.js' : worker;
    // argv[2] es siempre la configuración JSON del arnés; los workers derivados leen sus banderas del resto.
    const child = fork(path.join(__dirname, entry), catalogWorker ? [] : [JSON.stringify({ characterizeMultipleClouds, retryMs }), ...args], {
      execArgv: preloads.flatMap(file => ['--require', path.join(__dirname, file)]),
      env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    let output = '';
    let observation;
    // Avisos del puerto (`[identity] {...}` en stderr, con sqlState): visibles para la prueba y en cero al terminar el caso,
    // salvo los que la prueba recoja con `takeAlerts()` y compruebe.
    const alerts = [];
    const lines = { stdout: '', stderr: '' };
    const scan = (stream, chunk) => {
      const text = lines[stream] + chunk;
      const complete = text.split('\n');
      lines[stream] = complete.pop();
      for (const line of complete) {
        const match = /^\[identity\] (\{.*\})\r?$/.exec(line);
        if (match) alerts.push(JSON.parse(match[1]));
      }
    };
    const capture = chunk => {
      output = (output + chunk).slice(-4000);
      if (catalogWorker && output.includes('[catalog-worker] started owner=')) {
        observation?.({ started: true });
      }
    };
    child.stdout.on('data', chunk => { scan('stdout', chunk); capture(chunk); });
    child.stderr.on('data', chunk => { scan('stderr', chunk); capture(chunk); });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
    workers.push(stop);
    const takeAlerts = () => alerts.splice(0);
    launched.push({ name, takeAlerts });

    const startedOrExited = new Promise(resolve => {
      const timer = setTimeout(() => observation({ timeout: true }), 60_000);
      observation = result => { clearTimeout(timer); resolve(result); };
      child.once('message', observation);
      child.once('error', error => observation({ error }));
      void closed.then(observation);
    });
    return {
      startedOrExited, closed, stateDir, stop,
      output: () => output,
      takeAlerts,
      shutdown: () => child.send('shutdown'),
      send: message => new Promise(resolve => { child.once('message', resolve); child.send(message); }),
    };
  }

  async function start(name, options) {
    const child = launch(name, options);
    const { port } = await child.startedOrExited;
    assert.ok(Number.isInteger(port) && port > 0, `Cloud ${name} no llegó a listen.\n${child.output()}`);
    const { stateDir } = child;

    // fetch no deja fijar Host: las rutas OAuth van por http con el Host público, como detrás de nginx (`Host $host`).
    function oauthRequest(route, { method, body, headers, signal }) {
      const payload = method === 'GET' ? null : JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: `/auth/${route}`, agent: false, signal, headers: {
          ...webHeaders('/auth/' + route, { 'content-type': 'application/json', ...headers }, body),
          // Un worker con otra base pública (identity-installations.worker: https://127.0.0.1) envía su propio Host.
          host: headers?.host ?? new URL(oauthBase).host, ...(payload === null ? {} : { 'content-length': Buffer.byteLength(payload) }),
        } }, res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => (res.statusCode >= 300 && res.statusCode < 400
            ? reject(new Error(`redirección inesperada en /auth/${route}`))
            : resolve({ path: '/auth/' + route, status: res.statusCode, cookies: [].concat(res.headers['set-cookie'] ?? []),
              type: res.headers['content-type'] ?? null, text })));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end(payload ?? undefined);
      });
    }

    async function request(route, { method = 'POST', body = {}, headers = {}, signal = AbortSignal.timeout(15_000) } = {}) {
      if (route.startsWith('oauth/')) return oauthRequest(route, { method, body, headers, signal });
      const res = await fetch(`http://127.0.0.1:${port}/auth/${route}`, {
        method, redirect: 'error', signal,
        headers: webHeaders('/auth/' + route, { 'content-type': 'application/json', ...headers }, body),
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      });
      return { path: '/auth/' + route, status: res.status, cookies: res.headers.getSetCookie(), type: res.headers.get('content-type'), text: await res.text() };
    }

    return {
      ...child,
      port,
      exited: child.closed.then(({ code }) => code),
      request,
      mail: () => readMail(stateDir),
      // El correo sale de la tabla común por el worker de cualquier proceso del caso: esperar a que terminen las entregas.
      delivered: async () => { await settledDeliveries(pool); return allMail(); },
      async post(route, body = {}, token, status = 200) {
        const res = await request(route, { body, headers: token ? { authorization: `Bearer ${token}` } : {} });
        assert.equal(res.status, status, `${name} POST /auth/${route}: ${res.text}`);
        return webAnswer('/auth/' + route, res.cookies, JSON.parse(res.text));
      },
    };
  }

  // Los correos de alta salen de una tabla común: los puede enviar cualquier proceso del caso, también uno ya detenido.
  const allMail = () => fs.readdirSync(root).flatMap(name => readMail(path.join(root, name)));

  try {
    await applyMigrations(pool);
    await exercise({ pool, start, launch, allMail });
    await delay(200); // stderr del último aviso
    for (const { name, takeAlerts } of launched) assert.deepEqual(takeAlerts(), [], `avisos del puerto en ${name}`);
  } finally {
    await Promise.all(workers.map(stop => stop()));
    try { await pool.end(); } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

function login(cloud, account, { email = account.email, secret = password, status = 200 } = {}) {
  return cloud.post('login', { email, password: secret, beatgalerUserId: account.installation }, undefined, status);
}

async function signIn(cloud, account, options) {
  const loginResult = await login(cloud, account, options);
  assert.equal(loginResult.user.id, account.id);
  assert.match(loginResult.token, /^[A-Za-z0-9_-]{43}$/);
  return loginResult.token;
}

async function sessionHashes(pool, account) {
  const { rows } = await pool.query('SELECT session_key_hash FROM auth_sessions WHERE user_id=$1 ORDER BY session_key_hash', [account.id]);
  return rows.map(row => row.session_key_hash);
}

module.exports = { login, markVerifiedEmail, password, runnerDatabase, seedAccount, sessionHashes, settledDeliveries, sha256, signIn, withAccountsPostgres };
