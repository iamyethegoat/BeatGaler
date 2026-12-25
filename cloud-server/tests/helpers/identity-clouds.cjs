'use strict';

// Varios server.js reales sobre el mismo PostgreSQL efímero, con barreras que fijan el orden entre procesos
// (identity-installations.worker.cjs). Cada caso crea sus propias cuentas e instalaciones: la base es la misma para todo
// el archivo.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { once } = require('node:events');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { stableUserId } = require('../../signup-activation-coordinator');
const { password, runnerDatabase, settledDeliveries, withAccountsPostgres } = require('./accounts-postgres.cjs');

const { seedAccount } = require('./identity-postgres.cjs');
const { webHeaders, webAnswer, oauthCookie } = require('./web-client.cjs');

const reservations = async pool => (await pool.query('SELECT installation_id FROM account_installations WHERE user_id IS NULL'))
  .rows.map(entry => entry.installation_id);

async function until(check, message, tries = 1000) {
  for (let i = 0; i < tries; i++) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  return assert.fail(message);
}

// Responde a las barreras de los procesos. Sin una pausa que coincida, continúan al momento.
async function startBarriers() {
  const holds = new Set();
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    const hold = [...holds].find(candidate => candidate.matches(name));
    if (!hold) return res.end('go');
    hold.waiting.push(res);
    hold.arrive(name);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    // Detiene los pasos cuyo nombre empieza por `prefix`.
    hold(prefix) {
      const arrival = Promise.withResolvers();
      const hold = { matches: name => name.startsWith(prefix), waiting: [], arrive: arrival.resolve };
      holds.add(hold);
      return {
        // El nombre del primer paso que llega.
        arrived: arrival.promise,
        // Responde solo al primero y mantiene detenidos los demás.
        answerFirst: answer => hold.waiting.shift().end(answer),
        // Espera a que lleguen `count`. Si alguna de las peticiones termina antes, la prueba falla.
        async reach(requests, count = 1) {
          const early = Promise.race([requests].flat().map(request => request
            .then(response => assert.fail(`${prefix}: respondió antes (${response.status} ${response.text})`))));
          early.catch(() => {});
          await Promise.race([early, until(() => hold.waiting.length >= count, `${prefix}: llegaron ${hold.waiting.length} de ${count}`)]);
        },
        release(answer = 'go') {
          holds.delete(hold);
          for (const res of hold.waiting.splice(0)) res.end(answer);
        },
      };
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

// Cada caso recibe `cloud(nombre, opciones)`, que arranca un server.js con esas barreras.
function withClouds(exercise) {
  return withAccountsPostgres(async ({ pool, start, allMail }) => {
    const barriers = await startBarriers();
    // Los Clouds HTTP comparten un único titular real de la época del caso, incluso al reiniciar uno.
    const epoch = randomBytes(16).toString('hex');
    const guard = new Client({ connectionString: runnerDatabase().url, ssl: false,
      application_name: `beatgaler-single-cloud-guard:${epoch}` });
    try {
      await guard.connect();
      await guard.query("SELECT pg_advisory_lock(x'424753434c4f5544'::bigint)");
      await exercise({
        pool, barriers,
        async cloud(name, { poolMax, env } = {}) {
          const worker = 'identity-installations.worker.cjs';
          const child = await start(name, { worker, poolMax, env, args: [`--barrier=${barriers.port}`, `--guard-epoch=${epoch}`] });
          return Object.assign(child, {
            allMail,
            settledDeliveries: signupId => settledDeliveries(pool, signupId),
            stats: () => child.send({ stats: true }),
            // http.request y no fetch: fetch descarta la cabecera Host, y la Web llega con el host de su origen
            // (BEATGALER_OAUTH_PUBLIC_BASE del worker), que OAuth exige.
            async call(method, path, { token, body, headers, signal = AbortSignal.timeout(30_000) } = {}) {
              const content = method === 'GET' ? '' : JSON.stringify(body ?? {});
              const sent = webHeaders(path, { 'content-type': 'application/json', host: '127.0.0.1',
                ...(token && { authorization: `Bearer ${token}` }), ...headers }, body);
              return new Promise((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port: child.port, method, path, signal, agent: false,
                  headers: { ...sent, ...(content && { 'content-length': Buffer.byteLength(content) }) } }, res => {
                  let text = '';
                  res.setEncoding('utf8');
                  res.on('data', chunk => { text += chunk; });
                  res.on('error', reject);
                  res.on('end', () => resolve({ path, status: res.statusCode, cookies: res.headers['set-cookie'] ?? [], text }));
                });
                req.on('error', reject);
                req.end(content);
              });
            },
          });
        },
      });
    } finally {
      try { await guard.end(); } finally { await barriers.close(); }
    }
  });
}

function json(response, status = 200) {
  assert.equal(response.status, status, response.text);
  return webAnswer(response.path || "", response.cookies, JSON.parse(response.text));
}

const login = (cloud, account, installationId) => cloud.call('POST', '/auth/login', {
  body: { email: account.email, password, beatgalerUserId: installationId },
});
const signIn = async (cloud, account, installationId) => json(await login(cloud, account, installationId)).token;
const row = async (pool, installationId) => (await pool.query(`SELECT user_id, reserved_by, reserved_until > clock_timestamp() AS live
  FROM account_installations WHERE installation_id = $1`, [installationId])).rows[0] ?? null;
const owner = async (pool, installationId) => (await row(pool, installationId))?.user_id ?? null;
const usersWithEmail = async (pool, email) => (await pool.query('SELECT id FROM users WHERE lower(email)=lower($1)', [email])).rows;
// Todo lo que un flujo podría haber creado para esa identidad.
const traces = async (pool, subject) => (await pool.query(`SELECT
  (SELECT count(*)::int FROM provider_identities WHERE provider_subject = $1) AS providers,
  (SELECT count(*)::int FROM users WHERE lower(email) = lower($1) || '@oauth.example.test') AS emails,
  (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM vaults) AS vaults`, [subject])).rows[0];
const expireReservation = (pool, installationId) => pool.query(`UPDATE account_installations
  SET reserved_until = now() - interval '1 second' WHERE installation_id = $1 AND user_id IS NULL`, [installationId]);
const vaults = async (pool, userId) => (await pool.query('SELECT 1 FROM vaults WHERE user_id = $1', [userId])).rowCount;

function seedWithoutVault(pool, name, number) {
  return seedAccount(pool, name, number, { vault: false });
}

// `subject` identifica al usuario de Google. Su correo es `<subject>@oauth.example.test`.
async function startOAuth(cloud, subject, installationId, { provider = 'google', token, reauthToken } = {}) {
  const host = '127.0.0.1';
  const startResponse = await cloud.call('POST', '/auth/oauth/start',
    { token, headers: { host }, body: { provider, beatgalerUserId: installationId, reauthToken } });
  const started = json(startResponse);
  const cookie = oauthCookie(startResponse.cookies);
  assert.ok(cookie);
  const query = new URLSearchParams({ state: new URL(started.authorization_url).searchParams.get('state'), code: subject });
  return {
    token: `oauth:${started.flow_id}`,
    email: `${subject}@oauth.example.test`,
    callback: options => cloud.call('GET', `/auth/oauth/${provider}/callback?${query}`, { ...options, headers: { host, ...options?.headers, cookie: options?.foreignBrowser ? '' : cookie } }),
    poll: ({ foreignBrowser } = {}) => cloud.call('POST', '/auth/oauth/poll', { token, headers: { host, cookie: foreignBrowser ? '' : cookie }, body: { flowId: started.flow_id, beatgalerUserId: installationId } }),
  };
}

async function startSignup(cloud, name, installationId) {
  const email = `${name}@signup.example.test`;
  const registered = json(await cloud.call('POST', '/auth/register', {
    body: { email, username_base: name.replaceAll('-', '').slice(0, 20), password, beatgalerUserId: installationId },
  }), 202);
  // Se cuentan al terminar las entregas, para que un segundo envío no pueda llegar después.
  assert.deepEqual(await cloud.settledDeliveries(registered.signup_id), [{ state: 'SENT', attempt_count: 1 }], `entregas de ${email}`);
  const messages = cloud.allMail().filter(mail => mail.kind === 'email_verification' && mail.to === email);
  assert.equal(messages.length, 1, `correos de ${email}`);
  const [message] = messages;
  const signup = { signup_id: registered.signup_id, continuation_secret: registered.continuation_secret };
  return {
    email, credentials: signup, userId: stableUserId(registered.signup_id),
    async reservationToken(pool) {
      const { rows: [row] } = await pool.query('SELECT activation_id FROM pending_signups WHERE id=$1', [registered.signup_id]);
      assert.ok(row.activation_id);
      return `signup:${registered.signup_id}:${row.activation_id}`;
    },
    // La concesión y la reserva de su instalación nacen con el mismo plazo (identity-signups.js, claimSignup): vencen juntas.
    async expireLease(pool) {
      const { rows: [{ signup, reservation }] } = await pool.query(`WITH s AS (
          UPDATE pending_signups SET activation_until=clock_timestamp()-interval '1 second' WHERE id=$1
          RETURNING installation_id, 'signup:' || id || ':' || activation_id AS token),
        i AS (UPDATE account_installations a SET reserved_until=clock_timestamp()-interval '1 second' FROM s
          WHERE a.installation_id=s.installation_id AND a.user_id IS NULL AND a.reserved_by=s.token RETURNING 1)
        SELECT (SELECT count(*)::int FROM s) AS signup, (SELECT count(*)::int FROM i) AS reservation`, [registered.signup_id]);
      assert.deepEqual({ signup, reservation }, { signup: 1, reservation: 1 });
    },
    verify: () => cloud.call('POST', '/auth/signup/verify', { body: { ...signup, code: message.token } }),
    status: () => cloud.call('POST', '/auth/signup/status', { body: signup }),
    state: async pool => (await pool.query('SELECT status FROM pending_signups WHERE id = $1', [registered.signup_id])).rows[0].status,
  };
}

// Abandona una petición detenida en `hold` y espera a que el servidor vea el cierre.
async function abandon(cloud, hold, request) {
  const { abandoned } = await cloud.stats();
  const controller = new AbortController();
  const pending = request({ signal: controller.signal });
  await hold.reach(pending);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await until(async () => (await cloud.stats()).abandoned > abandoned, 'el servidor no vio cerrarse la conexión');
}

// Un cliente retenido no vuelve nunca durante la pausa. Uno de un trabajo periódico, sí.
const noneBorrowed = cloud => until(async () => (await cloud.stats()).borrowed === 0, 'quedan clientes retenidos durante la pausa');

module.exports = {
  abandon, expireReservation, json, login, noneBorrowed, owner, reservations, row, seedWithoutVault, signIn, startOAuth,
  startSignup, traces, until, usersWithEmail, vaults, withClouds,
};
