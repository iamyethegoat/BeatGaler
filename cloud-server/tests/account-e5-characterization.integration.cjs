'use strict';

// E5 · P1 con PostgreSQL efímero: H1, H2, H4, H6 y H7 y los cerrojos asesores de §3.2 tal como ocurren HOY, con server.js real
// y barreras (sin esperas fijas). Los cerrojos se observan en pg_locks y pg_stat_activity (solo lectura).
// Cada aserción que P10 debe invertir lleva «P10 INVIERTE (§…)». H8, H9, H10 y H11 quedan declarados en
// account-e5-characterization.test.cjs. Solo con scripts/run-cloud-tests.mjs --integration y su centinela.
//
// El mismo archivo es el proceso del Cloud cuando recibe --e5-worker: añade una barrera a las del arnés
// (helpers/identity-installations.worker.cjs) y después carga ese worker, que arranca server.js.
//   hash:<clave>          después de derivar la clave nueva (cambio de clave y reset)
if (process.argv.includes('--e5-worker')) {
  const http = require('node:http');
  const port = Number(process.argv.find(arg => arg.startsWith('--barrier=')).slice('--barrier='.length));
  const barrier = name => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: `/${encodeURIComponent(name)}`, agent: false }, res => {
      res.resume();
      res.on('end', resolve);
      res.on('error', reject);
    }).on('error', reject);
  });
  const kdf = require('../password-kdf');
  const { hashPassword } = kdf;
  kdf.hashPassword = async (password, salt) => {
    const hash = await hashPassword(password, salt);
    await barrier(`hash:${password}`);
    return hash;
  };
  require('./helpers/identity-installations.worker.cjs');
  return;
}

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { markVerifiedEmail } = require('../email-verification-authority');
const { emailKey } = require('../identity-keys');
const { login, password, seedAccount, settledDeliveries, sha256, signIn, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { json, startOAuth, until } = require('./helpers/identity-clouds.cjs');

// Barreras: sin una pausa que coincida, cada paso continúa al momento.
async function startBarriers() {
  const holds = new Set();
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    const hold = [...holds].find(candidate => name.startsWith(candidate.prefix));
    if (!hold) return res.end('go');
    hold.waiting.push(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    hold(prefix) {
      const hold = { prefix, waiting: [] };
      holds.add(hold);
      return {
        async reach(request) {
          const early = request.then(response => assert.fail(`${prefix}: respondió antes (${response.status} ${response.text})`));
          early.catch(() => {});
          await Promise.race([early, until(() => hold.waiting.length >= 1, `${prefix}: no llegó`)]);
        },
        waiting: () => hold.waiting.length,
        release() {
          holds.delete(hold);
          for (const res of hold.waiting.splice(0)) res.end('go');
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

// `seed` va antes de arrancar el Cloud: server.js carga las cuentas de PostgreSQL al arrancar y no ve las que se crean después.
function withCloud(exercise, { seed = async () => null } = {}) {
  return withAccountsPostgres(async ({ pool, start }) => {
    const seeded = await seed(pool);
    const barriers = await startBarriers();
    try {
      const cloud = await start('e5', { worker: '../account-e5-characterization.integration.cjs',
        args: [`--barrier=${barriers.port}`, '--e5-worker'] });
      cloud.call = (method, path, { token, body, headers, signal } = {}) => cloud.request(path.slice('/auth/'.length), {
        method, body, signal, headers: { ...headers, ...(token && { authorization: 'Bearer ' + token }) },
      });
      await exercise({ pool, barriers, cloud, seeded });
    } finally {
      await barriers.close();
    }
  }); // un solo Cloud: titular real de la época (E5 §1.5), sin la excepción de varios Cloud
}

async function resetToken(cloud, email) {
  await cloud.post('password/reset/request', { email }, undefined, 202);
  // El reset sale por la cola común (auth_delivery_outbox): se espera a que la entrega termine.
  const mail = (await cloud.delivered()).filter(message => message.kind === 'password_reset' && message.to === email);
  assert.ok(mail.length > 0, `sin correo de reset para ${email}`);
  assert.match(mail.at(-1).token, /^[0-9]{3}-[0-9]{3}$/, 'E2: código corto como el del alta');
  return { email, code: mail.at(-1).token };
}

// E2: el código corto va ligado a la cuenta, así que el formulario envía el correo con él.
const completeReset = (cloud, reset, newPassword) => cloud.request('password/reset/complete',
  { body: { email: reset.email, code: reset.code, newPassword } });

// Otra cuenta guarda el estado de cuentas (`mfa/setup` guarda siempre).
const otherSaves = (cloud, token) => cloud.post('mfa/setup', {}, token);

// H1, H2, H6 y H7 eran X130, X131, X135 y X136. El puente de `main` (1b7d1f9) ya los invierte antes de P10.
test('H1: un guardado de otra cuenta mientras el reset espera a PG no devuelve la clave antigua', { timeout: 150_000 }, async () => {
  await withCloud(async ({ barriers, cloud, seeded: { victim, otherToken } }) => {
    const token = await resetToken(cloud, victim.email);
    // P10 INVIERTE (§2.2): el reset ya no lee las sesiones aparte (clave y revocación van en una transacción de P9-B); se
    // detiene tras derivar la clave nueva, antes de su transacción, y la otra cuenta escribe en PostgreSQL entretanto.
    const paused = barriers.hold('hash:e5-h1-reset-password');
    const resetting = completeReset(cloud, token, 'e5-h1-reset-password');
    await paused.reach(resetting);
    await otherSaves(cloud, otherToken);
    paused.release();
    assert.equal((await resetting).status, 200, 'el reset responde 200');
    // X130 (§2.2 reset/complete, §1.2): la clave nueva vale y la antigua no.
    await login(cloud, victim, { secret: password, status: 401 });
    await login(cloud, victim, { secret: 'e5-h1-reset-password', status: 200 });
  }, {
    async seed(pool) {
      const victim = await seedAccount(pool, 'e5-h1', 301);
      const other = await seedAccount(pool, 'e5-h1-other', 302);
      // H1 solo necesita una sesión viva para que la otra cuenta ejecute mfa/setup.
      // Sembrarla evita que la KDF, el vínculo y el COMMIT del primer login formen parte de la preparación HTTP.
      const otherToken = randomBytes(32).toString('base64url');
      await pool.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
        VALUES ($1, $2, now(), now() + interval '1 hour')`, [sha256(otherToken), other.id]);
      return { victim, otherToken };
    },
  });
});

test('corte R1 H4: un token de reset inexistente responde 400 sin llegar a derivar la clave', { timeout: 150_000 }, async () => {
  await withCloud(async ({ barriers, cloud }) => {
    // Si la KDF corriera antes de comprobar el token, la petición quedaría detenida en esta barrera.
    const paused = barriers.hold('hash:e5-r1-dead-token');
    let done = false;
    try {
      const outcome = await Promise.race([
        completeReset(cloud, { email: 'e5-r1-nobody@example.test', code: '000-000' }, 'e5-r1-dead-token').then(response => response.status),
        until(() => done || paused.waiting() >= 1, 'corte R1 H4: sin respuesta ni KDF').then(() => 'kdf'),
      ]);
      assert.equal(outcome, 400, 'el token se comprueba antes de la KDF');
      assert.equal(paused.waiting(), 0);
    } finally {
      done = true;
      paused.release();
    }
  });
});

test('H2: dos resets con un guardado después de cada uno no reviven la clave anterior a ambos', { timeout: 150_000 }, async () => {
  await withCloud(async ({ cloud, seeded: [victim, other] }) => {
    const otherToken = await signIn(cloud, other);
    for (const next of ['e5-h2-reset-one', 'e5-h2-reset-two']) {
      assert.equal((await completeReset(cloud, await resetToken(cloud, victim.email), next)).status, 200);
      await otherSaves(cloud, otherToken);
    }
    // X131 (§1.4 «clave K1→K2→K1», §2.2 reset/complete): solo vale la última clave.
    for (const [secret, status] of [[password, 401], ['e5-h2-reset-one', 401], ['e5-h2-reset-two', 200]]) {
      await login(cloud, victim, { secret, status });
    }
  }, { seed: async pool => [await seedAccount(pool, 'e5-h2', 303), await seedAccount(pool, 'e5-h2-other', 304)] });
});

test('H4/X133: solo el navegador iniciador completa y recoge el OAuth', { timeout: 150_000 }, async () => {
  await withCloud(async ({ cloud }) => {
    const flow = await startOAuth(cloud, 'e5-h4-victim', 'e5-h4-installation');
    assert.equal((await flow.callback({ foreignBrowser: true })).status, 400);
    assert.equal((await flow.callback()).status, 200, 'la petición ajena no consume la vuelta');
    // B: sin la cookie del flujo el poll responde `pending` (no consume ni entrega nada); solo el iniciador lo recoge.
    const foreign = await flow.poll({ foreignBrowser: true });
    assert.deepEqual([foreign.status, JSON.parse(foreign.text), foreign.cookies], [200, { ok: true, pending: true }, []]);
    assert.match(json(await flow.poll()).token, /^[A-Za-z0-9_-]{43}$/);
  });
});

test('H6: un cambio de clave detenido en su KDF no deshace un reset que terminó mientras tanto', { timeout: 150_000 }, async () => {
  await withCloud(async ({ barriers, cloud, seeded: victim }) => {
    const session = await signIn(cloud, victim);
    const token = await resetToken(cloud, victim.email);
    const paused = barriers.hold('hash:e5-h6-change-password');
    const changing = cloud.request('password/change', { body: { currentPassword: password, newPassword: 'e5-h6-change-password' },
      headers: { authorization: `Bearer ${session}` } });
    await paused.reach(changing);
    assert.equal((await completeReset(cloud, token, 'e5-h6-reset-password')).status, 200);
    paused.release();
    assert.equal((await changing).status, 401, 'X135 (§2.2 password/change, §1.2): `S`/`G` cambiaron; rechazo sin escribir');
    // X135 (§1.4): gana el reset; la clave del cambio no vale.
    await login(cloud, victim, { secret: 'e5-h6-change-password', status: 401 });
    await login(cloud, victim, { secret: 'e5-h6-reset-password', status: 200 });
  }, {
    // Con el email verificado, el cambio de clave no pide permiso (protectPasswordChange).
    async seed(pool) {
      const victim = await seedAccount(pool, 'e5-h6', 305);
      await markVerifiedEmail(pool, victim.id, victim.email, { verifiedAt: new Date().toISOString() });
      return victim;
    },
  });
});

test('H7: una cuenta solo de Google fija clave por reset y el login la acepta', { timeout: 150_000 }, async () => {
  await withCloud(async ({ cloud }) => {
    const flow = await startOAuth(cloud, 'e5-h7-google', 'e5-h7-installation');
    assert.equal((await flow.callback()).status, 200);
    const created = json(await flow.poll());
    const account = { id: created.user.id, email: flow.email, installation: 'e5-h7-installation' };
    assert.equal((await completeReset(cloud, await resetToken(cloud, account.email), 'e5-h7-reset-password')).status, 200);
    // X136 (§2.2 reset/complete, §1.2 «clave nueva»): la clave del reset vale para entrar.
    await login(cloud, account, { secret: 'e5-h7-reset-password', status: 200 });
  });
});

// ── §3.2: cerrojos asesores observados en PostgreSQL (solo lectura). Un cerrojo `bigint` de `hashtextextended(clave, 0)` aparece en
// pg_locks con objsubid 1, classid = 32 bits altos y objid = 32 bits bajos.
async function advisory(pool, key) {
  const { rows } = await pool.query(`SELECT l.pid, l.granted, a.application_name, a.wait_event_type
    FROM pg_locks AS l JOIN pg_stat_activity AS a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295) AND l.objid::bigint = (hashtextextended($1, 0) & 4294967295)
    ORDER BY l.granted DESC, l.pid`, [key]);
  return rows;
}

async function register(cloud, name, installationId) {
  const email = `${name}@signup.example.test`;
  const response = await cloud.call('POST', '/auth/register', {
    body: { email, username_base: name.replaceAll('-', '').slice(0, 20), password: `${name}-password`, beatgalerUserId: installationId },
  });
  return { email, response };
}

// Cerrojo de transacción de identity-keys: `pg_advisory_xact_lock(1, hashtext(clave))` (classid 1, objsubid 2).
async function identityKeyLocks(pool, key) {
  return (await pool.query(`SELECT l.pid, l.granted FROM pg_locks AS l WHERE l.locktype = 'advisory' AND l.objsubid = 2
    AND l.classid = 1 AND l.objid::bigint = (hashtext($1)::bigint & 4294967295)
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`, [key])).rows;
}

// P10 INVIERTE (§3.2): ya no hay cerrojo de sesión `pending-signup:<email>`; la KDF corre sin ningún cerrojo de PostgreSQL y
// la clave `email` de identity-keys solo se toma dentro de la transacción corta que escribe el alta.
test('§3.2 (P10): la KDF del registro no retiene cerrojos de PostgreSQL; otro registro del mismo email no espera en PG', { timeout: 150_000 }, async () => {
  await withCloud(async ({ pool, barriers, cloud }) => {
    const name = 'e5-lock-register';
    const email = `${name}@signup.example.test`;
    const paused = barriers.hold(`hash:${name}-password`);
    const first = register(cloud, name, 'e5-lock-install-1').then(({ response }) => response);
    await paused.reach(first);
    const second = register(cloud, name, 'e5-lock-install-2').then(({ response }) => response);
    await until(() => paused.waiting() >= 2, 'el segundo registro también llega a su KDF');
    assert.deepEqual(await advisory(pool, `pending-signup:${email}`), [], 'sin el cerrojo de sesión heredado');
    assert.deepEqual(await identityKeyLocks(pool, emailKey(email)), [], 'la KDF corre sin la clave del email');
    paused.release();
    assert.equal((await first).status, 202);
    assert.equal((await second).status, 202);
    assert.deepEqual(await identityKeyLocks(pool, emailKey(email)), [], 'la clave se suelta con su transacción');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pending_signups WHERE email_normalized = $1', [email])).rows[0].n, 1);
  });
});

// P10 INVIERTE (§3.2, §4): sin cerrojo de alta: la activación se reserva con una concesión con plazo (activation_until).
// Ola 2: crear la bóveda ya no toma la capacidad `(2, 0)` (no hay grupos que contar).
test('§3.2 (P10): la activación se sostiene con su concesión, sin cerrojo de sesión ni de capacidad, mientras crea su bóveda', { timeout: 150_000 }, async () => {
  await withCloud(async ({ pool, barriers, cloud }) => {
    const name = 'e5-lock-activate';
    const { email, response } = await register(cloud, name, 'e5-lock-install-3');
    const registered = json(response, 202);
    await settledDeliveries(pool, registered.signup_id);
    const [message] = (await cloud.delivered()).filter(mail => mail.kind === 'email_verification' && mail.to === email);
    assert.ok(message, 'sin correo del alta');
    const paused = barriers.hold('commit:vault');
    const verifying = cloud.call('POST', '/auth/signup/verify', {
      body: { signup_id: registered.signup_id, continuation_secret: registered.continuation_secret, code: message.token },
    });
    await paused.reach(verifying);
    assert.deepEqual(await advisory(pool, `signup-activation:${registered.signup_id}`), [], 'sin cerrojo de sesión de la activación');
    const [lease] = (await pool.query('SELECT activation_until > clock_timestamp() AS live FROM pending_signups WHERE id = $1',
      [registered.signup_id])).rows;
    assert.equal(lease?.live, true, 'la concesión con plazo sostiene la activación');
    const [capacity] = (await pool.query(`SELECT l.pid, l.granted FROM pg_locks AS l WHERE l.locktype = 'advisory'
      AND l.objsubid = 2 AND l.classid = 2 AND l.objid = 0
      AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rows;
    assert.equal(capacity, undefined, 'crear la bóveda no toma la capacidad');
    paused.release();
    await verifying;
  });
});
