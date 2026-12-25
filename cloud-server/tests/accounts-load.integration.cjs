'use strict';

// «Agotamiento del pool», con el server.js REAL contra PostgreSQL efímero (solo
// `node scripts/run-cloud-tests.mjs --integration` y su centinela). Pool de producción: BEATGALER_POSTGRES_POOL_MAX por
// defecto (10) y espera externa (3). El Cloud llega a PostgreSQL por un proxy TCP de esta prueba, que normalmente solo
// reenvía y puede retener las conexiones que llevan los datos de una cuenta (PG lento o colgado para esa cuenta).
//   1) 40 clientes (4× el pool), cada uno con su IP (X-Forwarded-For tras un salto, como nginx): login correcto e
//      incorrecto, alta, inicio de OAuth con el Host de la Web y reset; a la vez se mide /healthz, /readyz y
//      POST /auth/account de otra cuenta.
//   2) a: una sesión SQL retiene la fila de la cuenta V (FOR UPDATE); b: el proxy retiene 6 s las conexiones con los datos
//      de W; c: las retiene sin fin. 30 peticiones de la cuenta afectada a la vez: el resto sigue respondiendo y, al final,
//      ningún cliente del pool queda prestado ni en espera, ni sesión de PG abierta en transacción.
//   3) un usuario normal con 3 pestañas durante 10 minutos simulados (ventanas de los límites ×0,1) más un OAuth de 60 s
//      reales, con los límites por defecto: ningún 429.
// Imprime la tabla (también en <tmp>/accounts-load.txt) y falla si se incumple un umbral.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');
const { password, runnerDatabase, seedAccount, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { webAnswer, webHeaders } = require('./helpers/web-client.cjs');

const POOL_MAX = 10; // postgres-runtime-config.js: valor por defecto de producción
const OAUTH_HOST = 'beatgaler.test'; // accounts-postgres.cjs: BEATGALER_OAUTH_PUBLIC_BASE
// Umbrales (justificación en el informe): lo público no toca PostgreSQL; una lectura de cuenta comparte el pool.
const LIMITS = {
  healthP99: 200, readyP99: 1500, accountP95: 1000, accountP99: 2000,
  // Una petición afectada termina en su plazo: espera de admisión por cuenta (withTargetConcurrency: 2 s) + plazo de su
  // comando o lectura (identity-transaction: 5 s) + 1 s de margen.
  affectedMax: 8000,
};
const rows = [];
const failures = [];
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });

function check(ok, message) { if (!ok) failures.push(message); }

function call(port, route, { method = 'POST', body = {}, token, ip, host, headers = {}, timeoutMs = 20_000 } = {}) {
  const payload = method === 'GET' ? '' : JSON.stringify(body);
  const sent = webHeaders(route, { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }),
    ...(ip && { 'x-forwarded-for': ip }), ...(host && { host }), ...headers }, body);
  const started = performance.now();
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, agent, timeout: timeoutMs,
      headers: { ...sent, ...(payload && { 'content-length': Buffer.byteLength(payload) }) } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - started, text, retryAfter: res.headers['retry-after'],
        cookies: [].concat(res.headers['set-cookie'] ?? []) }));
      res.on('error', error => resolve({ status: `ERR ${error.code} a media respuesta`, ms: performance.now() - started, text: '' }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', error => resolve({ status: error.message === 'timeout' ? 'TIMEOUT' : `ERR ${error.code}${req.reusedSocket ? ' en conexión reutilizada' : ''}`,
      ms: performance.now() - started, text: '' }));
    req.end(payload || undefined);
  });
}

function recorder() {
  const series = new Map();
  return {
    add(label, response) {
      if (!series.has(label)) series.set(label, { ms: [], codes: {} });
      const entry = series.get(label);
      entry.ms.push(response.ms);
      entry.codes[response.status] = (entry.codes[response.status] ?? 0) + 1;
      if (response.status !== 200 && !entry.sample) entry.sample = `${response.status} retry-after=${response.retryAfter} ${String(response.text).slice(0, 160)}`;
    },
    sample: label => series.get(label)?.sample ?? '',
    get: label => series.get(label) ?? { ms: [], codes: {} },
    labels: () => [...series.keys()],
  };
}

function pct(values, p) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function report(scenario, concurrency, rec, poolEnd) {
  for (const label of rec.labels()) {
    const { ms, codes } = rec.get(label);
    rows.push({ scenario, concurrency, label, n: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99),
      max: Math.max(...ms), codes: Object.entries(codes).map(([code, n]) => `${code}×${n}`).join(' '), pool: poolEnd });
  }
}

function table() {
  const f = value => (Number.isFinite(value) ? value.toFixed(0) : '-');
  const lines = ['escenario | conc | serie | n | p50 | p95 | p99 | max (ms) | códigos | pool al final'];
  for (const r of rows) {
    lines.push([r.scenario, r.concurrency, r.label, r.n, f(r.p50), f(r.p95), f(r.p99), f(r.max), r.codes, r.pool].join(' | '));
  }
  lines.push(failures.length ? `UMBRALES INCUMPLIDOS (${failures.length}):\n- ${failures.join('\n- ')}` : 'UMBRALES: todos cumplidos');
  return lines.join('\n');
}

// Proxy TCP hacia el PostgreSQL efímero. `hold(marker, ms)`: cada conexión del pool principal (`beatgaler-cloud`) cuyo
// tráfico del cliente contenga `marker` queda retenida en ambos sentidos `ms` (Infinity = sin fin) desde ese momento.
async function startProxy(url) {
  const target = new URL(url);
  const upstream = { host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port || 5432) };
  const links = new Set();
  let rule = null;
  const server = net.createServer(front => {
    const back = net.connect(upstream);
    const link = { front, back, app: null, held: null };
    links.add(link);
    const flush = () => {
      const held = link.held;
      if (!held) return;
      link.held = null;
      clearTimeout(held.timer);
      for (const [to, chunk] of held.queue) if (!to.destroyed) to.write(chunk);
    };
    const pass = (to, chunk) => (link.held ? link.held.queue.push([to, chunk]) : to.write(chunk));
    front.on('data', chunk => {
      if (link.app === null) link.app = chunk.includes(Buffer.from('application_name\0beatgaler-cloud\0')) ? 'cloud' : 'other';
      if (!link.held && rule && link.app === 'cloud' && chunk.includes(rule.marker)) {
        link.held = { queue: [], timer: Number.isFinite(rule.ms) ? setTimeout(flush, rule.ms) : null, since: performance.now() };
        rule.hits += 1;
      }
      pass(back, chunk);
    });
    back.on('data', chunk => pass(front, chunk));
    for (const [a, b] of [[front, back], [back, front]]) {
      a.on('error', () => {});
      a.on('close', () => { b.destroy(); links.delete(link); clearTimeout(link.held?.timer); });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const local = new URL(url);
  local.hostname = '127.0.0.1';
  local.port = String(server.address().port);
  return {
    url: local.href,
    hold(marker, ms) { rule = { marker: Buffer.from(marker), ms, hits: 0 }; return rule; },
    stopHolding() { rule = null; },
    held: () => [...links].filter(link => link.held).length,
    // Lo que acabaría haciendo la red con una conexión colgada: se corta.
    cutHeld() { for (const link of links) if (link.held) { link.front.destroy(); link.back.destroy(); } },
    close() { for (const link of links) { link.front.destroy(); link.back.destroy(); } return new Promise(r => server.close(r)); },
  };
}

async function poolState(cloud, pool) {
  const stats = await cloud.send({ stats: true });
  const main = stats.pools.find(entry => entry.name === 'beatgaler-cloud');
  const { rows: [pg] } = await pool.query(`SELECT count(*) FILTER (WHERE state = 'active')::int AS active,
      count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS in_tx, count(*)::int AS total
    FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE 'beatgaler-cloud%'
      AND application_name NOT LIKE 'beatgaler-cloud-save%'`);
  return { main, all: stats.pools, pg };
}

// Al final: ningún cliente prestado ni en espera en ningún pool del Cloud y ninguna sesión de PG activa o en transacción.
async function settledPool(cloud, pool, label) {
  let state;
  for (let i = 0; i < 100; i++) {
    state = await poolState(cloud, pool);
    const busy = state.all.some(entry => entry.total - entry.idle > 0 || entry.waiting > 0) || state.pg.active + state.pg.in_tx > 0;
    if (!busy) break;
    await delay(100);
  }
  const text = state.all.map(entry => `${entry.name.replace('beatgaler-cloud', 'main')}:${entry.total - entry.idle}/${entry.idle}/${entry.waiting}`)
    .join(' ') + ` pg:act=${state.pg.active},tx=${state.pg.in_tx}`;
  check(!state.all.some(entry => entry.total - entry.idle > 0 || entry.waiting > 0), `${label}: clientes prestados o en espera al final (${text})`);
  check(state.pg.active + state.pg.in_tx === 0, `${label}: sesiones de PG activas o en transacción al final (${text})`);
  check(state.main.max === POOL_MAX, `${label}: el pool principal no tiene el tamaño de producción (${state.main.max})`);
  return text;
}

// Sondas de fondo hasta `until`: /healthz, /readyz y la lectura autenticada de otra cuenta.
async function probes(port, rec, reader, until) {
  const loop = async (label, every, run) => {
    while (performance.now() < until) {
      rec.add(label, await run());
      await delay(every);
    }
  };
  await Promise.all([
    loop('/healthz', 20, () => call(port, '/healthz', { method: 'GET' })),
    loop('/readyz', 100, () => call(port, '/readyz', { method: 'GET' })),
    loop('/auth/account (otra cuenta)', 50, () => call(port, '/auth/account', { token: reader.token, ip: '10.9.9.9' })),
  ]);
}

function checkProbes(scenario, rec) {
  const health = rec.get('/healthz');
  const ready = rec.get('/readyz');
  const account = rec.get('/auth/account (otra cuenta)');
  check(health.ms.length > 50 && Object.keys(health.codes).join() === '200', `${scenario} /healthz: ${JSON.stringify(health.codes)}`);
  check(pct(health.ms, 99) < LIMITS.healthP99, `${scenario} /healthz p99 ${pct(health.ms, 99).toFixed(0)} ms ≥ ${LIMITS.healthP99}`);
  check(Object.keys(ready.codes).join() === '200', `${scenario} /readyz: ${JSON.stringify(ready.codes)}`);
  check(pct(ready.ms, 99) < LIMITS.readyP99, `${scenario} /readyz p99 ${pct(ready.ms, 99).toFixed(0)} ms ≥ ${LIMITS.readyP99}`);
  check(account.ms.length > 10 && Object.keys(account.codes).join() === '200', `${scenario} /auth/account: ${JSON.stringify(account.codes)}`);
  check(pct(account.ms, 95) < LIMITS.accountP95, `${scenario} /auth/account p95 ${pct(account.ms, 95).toFixed(0)} ms ≥ ${LIMITS.accountP95}`);
  check(pct(account.ms, 99) < LIMITS.accountP99, `${scenario} /auth/account p99 ${pct(account.ms, 99).toFixed(0)} ms ≥ ${LIMITS.accountP99}`);
}

async function seed(pool, names, first) {
  const accounts = [];
  for (let i = 0; i < names.length; i += 8) {
    accounts.push(...await Promise.all(names.slice(i, i + 8).map((name, j) => seedAccount(pool, name, first + i + j))));
  }
  return accounts;
}

// Avisos del puerto (`[identity] {...}`) durante un fallo inyectado: se cuentan por código en la tabla.
function alertSummary(alerts) {
  const codes = {};
  for (const alert of alerts) { const code = alert.code ?? alert.sqlState ?? alert.event ?? '?'; codes[code] = (codes[code] ?? 0) + 1; }
  return `avisos=${JSON.stringify(codes)}`;
}

const loginBody = (account, secret = password) => ({ email: account.email, password: secret, beatgalerUserId: account.installation });

async function signIn(port, account, ip) {
  const response = await call(port, '/auth/login', { body: loginBody(account), ip });
  assert.equal(response.status, 200, response.text);
  return { ...account, token: webAnswer('/auth/login', response.cookies, JSON.parse(response.text)).token };
}

// Sin límites efectivos para 1 y 2 (miden el pool, no las cuotas): las cuotas duraderas siguen consultando PostgreSQL.
const UNLIMITED = Object.fromEntries(['RATE_IP', 'RATE_ACCOUNT', 'RATE_TENANT', 'DURABLE_IP', 'DURABLE_TARGET', 'LOGIN_IP',
  'LOGIN_TARGET', 'SEND_IP', 'SEND_TARGET', 'OAUTH_IP', 'OAUTH_ACCOUNT', 'GLOBAL_SEND'].map(name => [`BEATGALER_AUTH_${name}_MAX`, '100000']));
const CLOUD_ENV = { BEATGALER_PUBLIC_REGISTRATION: '1', BEATGALER_PENDING_SIGNUP_ENABLED: '1', BEATGALER_TRUST_PROXY_HOPS: '1',
  GOOGLE_CLIENT_ID: 'fixture-google-client', GOOGLE_CLIENT_SECRET: 'fixture-google-secret' };

test('R1 · carga de cuentas con el pool de producción: lo público y otras cuentas siguen respondiendo', { timeout: 540_000 }, async () => {
  const proxy = await startProxy(runnerDatabase().url);
  try {
    await withAccountsPostgres(async ({ pool, start }) => {
      const load = await seed(pool, Array.from({ length: 40 }, (_, i) => `load${i}`), 10);
      const [reader, victim, frozen, hung] = await seed(pool, ['reader', 'victim', 'frozen', 'hung'], 60);
      const cloud = await start('load', { worker: 'accounts-load.worker.cjs', poolMax: POOL_MAX,
        env: { ...CLOUD_ENV, ...UNLIMITED, DATABASE_URL: proxy.url } });
      const { port } = cloud;
      const readerSession = await signIn(port, reader, '10.9.9.9');
      for (const account of load) await signIn(port, account, '10.8.0.1');

      // 1) mezcla concurrente de cuentas
      {
        const rec = recorder();
        const until = performance.now() + 20_000;
        const ops = ['login-ok', 'login-ok', 'login-ok', 'login-ok', 'login-bad', 'login-bad', 'signup', 'signup', 'oauth-start', 'reset'];
        const expected = { 'login-ok': 200, 'login-bad': 401, signup: 202, 'oauth-start': 200, reset: 202 };
        const worker = async i => {
          const account = load[i];
          const ip = `10.1.${Math.floor(i / 200)}.${(i % 200) + 1}`;
          for (let n = 0; performance.now() < until; n++) {
            const op = ops[(i + n) % ops.length];
            let response;
            if (op === 'login-ok') response = await call(port, '/auth/login', { body: loginBody(account), ip });
            else if (op === 'login-bad') response = await call(port, '/auth/login', { body: loginBody(account, 'wrong-password-123'), ip });
            else if (op === 'signup') {
              response = await call(port, '/auth/register', { ip, body: { email: `s${i}n${n}@signup.example.test`,
                username_base: `ld${i}x${n}`, password: 'load-signup-password', beatgalerUserId: `inst-reg-${i}-${n}` } });
            } else if (op === 'oauth-start') {
              response = await call(port, '/auth/oauth/start', { host: OAUTH_HOST, ip,
                body: { provider: 'google', beatgalerUserId: `inst-oa-${i}-${n}` } });
            } else response = await call(port, '/auth/password/reset/request', { ip, body: { email: account.email } });
            rec.add(op, response);
            if (response.status !== expected[op]) failures.push(`1 ${op}: ${response.status} ${response.text.slice(0, 160)}`);
          }
        };
        await Promise.all([probes(port, rec, readerSession, until), ...load.map((_, i) => worker(i))]);
        checkProbes('1', rec);
        const alerts = cloud.takeAlerts();
        check(alerts.length === 0, `1: avisos del puerto ${JSON.stringify(alerts).slice(0, 300)}`);
        report('1 mezcla', 40, rec, await settledPool(cloud, pool, '1'));
      }

      // 2a) una sesión SQL retiene la fila de V; 30 logins de V a la vez
      const affected = async (label, account, rec, offset) => {
        const responses = await Promise.all(Array.from({ length: 30 }, (_, i) => call(port, '/auth/login',
          { body: loginBody(account), ip: `10.2.${offset}.${i + 1}` })));
        for (const response of responses) rec.add(label, response);
        return responses;
      };
      {
        const rec = recorder();
        const holder = new Client({ connectionString: runnerDatabase().url, ssl: false, application_name: 'corte-load-holder' });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [victim.id]);
          const until = performance.now() + 9_000;
          const [, responses] = await Promise.all([probes(port, rec, readerSession, until), affected('login V (fila retenida)', victim, rec, 1)]);
          check(responses.every(r => r.ms < LIMITS.affectedMax), `2a: una petición afectada tardó ${Math.max(...responses.map(r => r.ms)).toFixed(0)} ms`);
          check(responses.every(r => [200, 503].includes(r.status)), `2a: códigos ${JSON.stringify(rec.get('login V (fila retenida)').codes)}`);
          check(responses.some(r => r.status === 503), '2a: la fila retenida no afectó a ninguna petición (escenario sin efecto)');
        } finally {
          await holder.query('ROLLBACK').catch(() => {});
          await holder.end();
        }
        const after = await call(port, '/auth/login', { body: loginBody(victim), ip: '10.2.1.250' });
        rec.add('login V (después)', after);
        check(after.status === 200, `2a: V no vuelve a entrar al liberar la fila (${after.status})`);
        checkProbes('2a', rec);
        report('2a fila retenida', 30, rec, `${await settledPool(cloud, pool, '2a')} ${alertSummary(cloud.takeAlerts())}`);
      }

      // 2b/2c) el proxy retiene 6 s (lenta) o sin fin (colgada) cada conexión que lleve el email de la cuenta afectada
      for (const [scenario, account, ms] of [['2b PG lenta 6 s', frozen, 6000], ['2c PG colgada', hung, Infinity]]) {
        const rec = recorder();
        const rule = proxy.hold(account.email, ms);
        const until = performance.now() + 9_000;
        const label = `login ${account.email.split('@')[0]}`;
        const [, responses] = await Promise.all([probes(port, rec, readerSession, until), affected(label, account, rec, scenario.startsWith('2b') ? 2 : 3)]);
        proxy.stopHolding();
        const stillHeld = proxy.held();
        if (!Number.isFinite(ms)) proxy.cutHeld();
        check(rule.hits > 0, `${scenario}: el proxy no retuvo ninguna conexión (escenario sin efecto)`);
        check(responses.every(r => r.ms < LIMITS.affectedMax), `${scenario}: una petición afectada tardó ${Math.max(...responses.map(r => r.ms)).toFixed(0)} ms`);
        check(responses.every(r => [200, 503].includes(r.status)), `${scenario}: códigos ${JSON.stringify(rec.get(label).codes)}`);
        const after = await call(port, '/auth/login', { body: loginBody(account), ip: '10.2.9.250' });
        rec.add(`${label} (después)`, after);
        check(after.status === 200, `${scenario}: la cuenta no vuelve a entrar (${after.status})`);
        checkProbes(scenario, rec);
        report(scenario, 30, rec, `${await settledPool(cloud, pool, scenario)} retenidas=${rule.hits} vivas=${stillHeld} ${alertSummary(cloud.takeAlerts())}`);
      }
      await cloud.stop();
    });

    // 3) uso normal de la Web con los límites por defecto, a velocidad ×10 (ventanas de 6 s y 60 s)
    await withAccountsPostgres(async ({ pool, start }) => {
      const [user] = await seed(pool, ['normal'], 70);
      const cloud = await start('normal', { worker: 'accounts-load.worker.cjs', poolMax: POOL_MAX, env: { ...CLOUD_ENV,
        BEATGALER_AUTH_DURABLE_WINDOW_MS: '6000', BEATGALER_AUTH_SEND_WINDOW_MS: '60000', BEATGALER_AUTH_RATE_WINDOW_MS: '6000' } });
      const { port } = cloud;
      const rec = recorder();
      const ip = '10.3.0.1';
      const minute = 6000; // un minuto simulado
      const t0 = performance.now();
      const at = async ms => { const wait = t0 + ms - performance.now(); if (wait > 0) await delay(wait); };
      const user1 = await signIn(port, user, ip);
      rec.add('/auth/login', { status: 200, ms: 0 });
      const session = () => call(port, '/auth/session', { token: user1.token, ip, body: { beatgalerUserId: user.installation } });
      const account = () => call(port, '/auth/account', { token: user1.token, ip });
      // Por pestaña (webSession.ts, AuthExperienceGate.tsx, webTransportController.ts, SettingsPanel.tsx): al abrir,
      // /auth/session de la restauración y otra al reservar el transporte; Settings: /auth/account al abrir y tras cada
      // acción; una reconexión del transporte cada 2 min (pesimista) y una recarga de las 3 pestañas a la vez en el min 5.
      const tab = async k => {
        const s = label => async () => rec.add(label, await session());
        const a = label => async () => rec.add(label, await account());
        const plan = [[0, s('/auth/session')], [0, s('/auth/session')], [k * 1000, a('/auth/account')]];
        for (let m = 2; m < 10; m += 2) plan.push([m * minute + k * 300, s('/auth/session')]);
        plan.push([5 * minute, s('/auth/session')], [5 * minute, s('/auth/session')]);
        if (k === 0) for (let j = 0; j < 5; j++) plan.push([3 * minute + j * 1000, a('/auth/account')]); // «Refresh status» ×5
        plan.sort((x, y) => x[0] - y[0]);
        await Promise.all(plan.map(async ([when, run]) => { await at(when); await run(); }));
      };
      // OAuth en tiempo real: el usuario tarda 60 s en el proveedor; la Web sondea cada 0,9 s (AuthExperienceGate.tsx).
      const oauth = async () => {
        const started = await call(port, '/auth/oauth/start', { host: OAUTH_HOST, ip, body: { provider: 'google', beatgalerUserId: 'inst-oauth-normal' } });
        rec.add('/auth/oauth/start', started);
        const flowId = JSON.parse(started.text).flow_id;
        const cookie = started.cookies.map(line => line.split(';', 1)[0]).join('; ');
        const end = performance.now() + 60_000;
        while (performance.now() < end) {
          await delay(900);
          rec.add('/auth/oauth/poll', await call(port, '/auth/oauth/poll', { host: OAUTH_HOST, ip, headers: { cookie },
            body: { flowId, beatgalerUserId: 'inst-oauth-normal' } }));
        }
      };
      await Promise.all([tab(0), tab(1), tab(2), oauth()]);
      for (const label of rec.labels()) {
        const codes = rec.get(label).codes;
        check(!codes[429], `3 ${label}: 429 en uso normal ${JSON.stringify(codes)} ${rec.sample(label)}`);
        check(Object.keys(codes).every(code => code === '200'), `3 ${label}: ${JSON.stringify(codes)}`);
      }
      check(cloud.takeAlerts().length === 0, '3: avisos del puerto');
      report('3 uso normal 10 min (×10) + OAuth 60 s', '3 pestañas', rec, await settledPool(cloud, pool, '3'));
      await cloud.stop();
    });
  } finally {
    await proxy.close();
    agent.destroy();
    const text = table();
    console.log(text);
    try { fs.writeFileSync(path.join(os.tmpdir(), 'accounts-load.txt'), `${text}\n`); } catch {}
  }
  assert.deepEqual(failures, [], table());
});
