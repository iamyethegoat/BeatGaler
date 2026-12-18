'use strict';

// X111: la lápida de una cuenta borrada vive en PostgreSQL (account_tombstones). Tras reiniciar, o desde otro
// proceso, la cuenta se comporta como borrada: login, sesión previa, OAuth, alta con el mismo correo y recuperación.
// Un COMMIT fallido de la lápida hace fallar el borrado; una lectura fallida deniega el acceso.

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { deterministicId } = require('../legacy-import-executor');
const { password, seedAccount, sessionHashes, settledDeliveries, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { oauthCookie, webAnswer } = require('./helpers/web-client.cjs');

const worker = 'identity-golden.worker.cjs';
const invalid = { error: 'Invalid email or password.' };
// Contrato E5 §2: un fallo o una duda de PostgreSQL responde 503 SESSION_AUTHORITY_UNAVAILABLE (sustituye al AUTH_SERVICE_UNAVAILABLE heredado).
const unavailable = /^\{"error":"Session validation is temporarily unavailable\.","code":"SESSION_AUTHORITY_UNAVAILABLE"\}$/;
const bearer = token => ({ authorization: 'Bearer ' + token });
const loginBody = account => ({ email: account.email, password, beatgalerUserId: account.installation });

function json(response, status) {
  assert.equal(response.status, status, response.text);
  return JSON.parse(response.text);
}

// Solo la Web abre sesiones (main 97c18dc, X125): el token llega en la cookie de sesión, no en el cuerpo.
const web = (response, status) => webAnswer(response.path, response.cookies, json(response, status));

async function seedWithGoogle(pool, name, number) {
  const account = await seedAccount(pool, name, number);
  // Identidad Google que devuelve el doble del worker (sub golden-google).
  await pool.query(`INSERT INTO provider_identities(id,user_id,provider,provider_subject,profile) VALUES($1,$2,'google','golden-google',$3::jsonb)`,
    [deterministicId('prv', account.id, 'google', 'golden-google'), account.id, JSON.stringify({ id: 'golden-google', email: 'google-golden@example.test', name: 'G' })]);
  return account;
}

async function deleteAccount(cloud, token) {
  const proof = json(await cloud.request('reauth', { headers: bearer(token), body: { password } }), 200).reauth_token;
  return cloud.request('account/delete', { headers: bearer(token), body: { reauthToken: proof } });
}

// Lo que ve hoy una cuenta borrada en el proceso que la borró (antes de reiniciar) y lo que debe ver cualquier otro
// arranque o proceso: ninguna vía devuelve una sesión válida de esa cuenta ni la reconstruye.
// `epochHeld: false` = dos Cloud vivos (doble del guard sin cerrojo, E5 §1.5): OAuth falla cerrado antes de la lápida.
async function assertBehavesDeleted(cloud, { pool, allMail }, account, label, { epochHeld = true } = {}) {
  assert.deepEqual(json(await cloud.request('login', { body: loginBody(account) }), 401), invalid, label + ' login');

  const start = await cloud.request('oauth/start', { body: { provider: 'google', beatgalerUserId: 'install_tomb_g_' + label } });
  if (!epochHeld) {
    assert.equal(start.status, 503, start.text);
    assert.match(start.text, unavailable);
    return assertNoComeback({ pool, allMail }, account, label, cloud);
  }
  const started = json(start, 200);
  // X133: el flujo lo termina y recoge el navegador que lo empezó; sin su cookie lo rechazaría la vinculación, no la lápida.
  const headers = { cookie: oauthCookie(start.cookies) };
  assert.ok(headers.cookie);
  const state = new URL(started.authorization_url).searchParams.get('state');
  const callback = await cloud.request('oauth/google/callback?' + new URLSearchParams({ state, code: 'google' }), { method: 'GET', headers });
  assert.ok([200, 400].includes(callback.status), callback.text);
  const polled = await cloud.request('oauth/poll', { body: { flowId: started.flow_id }, headers });
  const body = webAnswer(polled.path, polled.cookies, JSON.parse(polled.text));
  if (body.token && body.user?.id === account.id) {
    // Hecho previo al reinicio (se conserva): oauth/poll entrega un token sin fila en PG, que no abre sesión.
    assert.equal((await cloud.request('session', { headers: bearer(body.token), body: { beatgalerUserId: 'install_tomb_g_' + label } })).status, 401, label + ' oauth');
  }
  return assertNoComeback({ pool, allMail }, account, label, cloud);
}

async function assertNoComeback({ pool, allMail }, account, label, cloud) {
  assert.deepEqual(await sessionHashes(pool, account), [], label + ' sin sesiones de la cuenta borrada');

  const reset = json(await cloud.request('password/reset/request', { body: { email: account.email } }), 202);
  assert.equal(reset.ok, true);
  const registered = json(await cloud.request('register', {
    body: { email: account.email, username_base: 'again', password, beatgalerUserId: 'install_tomb_again_' + label },
  }), 202);
  assert.equal(registered.status, 'CHECK_EMAIL');
  // Alta y reset salen por la cola común (cualquier proceso): se espera a que termine; la espera fija deja ver además un
  // envío tardío, aunque no demuestra que nunca haya otro.
  await delay(300);
  await settledDeliveries(pool);
  assert.deepEqual(allMail().filter(mail => mail.to === account.email), [], label + ' ni reset ni alta envían correo');
  assert.deepEqual((await pool.query('SELECT id FROM pending_signups WHERE email_normalized=$1', [account.email])).rows, [], label + ' alta');
  assert.deepEqual((await pool.query('SELECT id FROM users WHERE lower(email)=lower($1)', [account.email])).rows, [{ id: account.id }], label + ' sin cuenta nueva');
}

test('X111: tras reiniciar (mismo directorio o host nuevo) la cuenta borrada sigue borrada en todas las entradas', async () => {
  await withAccountsPostgres(async context => {
    const { pool, start } = context;
    const account = await seedWithGoogle(pool, 'tomb-restart', 61);
    const cloud = await start('restart', { worker });
    const { token } = web(await cloud.request('login', { body: loginBody(account) }), 200);
    const deleted = json(await deleteAccount(cloud, token), 200);
    assert.equal(deleted.deleted, true);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM account_tombstones WHERE user_id=$1', [account.id])).rows[0].n, 1);
    await assertBehavesDeleted(cloud, context, account, 'antes');
    await cloud.stop();

    for (const dir of ['restart', 'restart-fresh-host']) {
      const restarted = await start(dir, { worker });
      const old = await restarted.request('session', { headers: bearer(token), body: { beatgalerUserId: account.installation } });
      assert.equal(old.status, 401, old.text);
      // Web (X125): un 401 solo puede BORRAR cookies (valor vacío y Max-Age=0); nunca emitir una sesión.
      assert.deepEqual(old.cookies.filter(cookie => !/^[^=]+=;.*Max-Age=0/.test(cookie)), [], 'el 401 no emite cookies con valor');
      await assertBehavesDeleted(restarted, context, account, dir);
      await restarted.stop();
    }
  });
});

test('X111: dos procesos: A borra y B (que ya conocía la cuenta) la rechaza; lectura de lápida fallida ⇒ denegado', async () => {
  await withAccountsPostgres(async context => {
    const { pool, start } = context;
    // La base es compartida por las pruebas del archivo: la identidad Google ya es de la cuenta de la primera.
    const account = await seedAccount(pool, 'tomb-cross', 62);
    const other = await seedAccount(pool, 'tomb-cross-other', 63);
    const a = await start('a', { worker });
    const b = await start('b', { worker });
    const tokenA = web(await a.request('login', { body: loginBody(account) }), 200).token;
    json(await b.request('login', { body: loginBody(account) }), 200);
    json(await deleteAccount(a, tokenA), 200);

    // B aún no conoce la lápida: si no puede leerla, deniega (503) en lugar de dejar pasar, y sigue vivo.
    await pool.query('ALTER TABLE account_tombstones RENAME TO account_tombstones_unavailable');
    try {
      const denied = await b.request('login', { body: loginBody(account) });
      assert.equal(denied.status, 503);
      assert.match(denied.text, unavailable);
      assert.deepEqual(denied.cookies, []);
    } finally {
      await pool.query('ALTER TABLE account_tombstones_unavailable RENAME TO account_tombstones');
    }
    assert.deepEqual(await sessionHashes(pool, account), []);
    // La lectura fallida es un fallo de PostgreSQL que el puerto avisa (con su sqlState), una vez; nada más.
    assert.deepEqual(b.takeAlerts().map(({ event, sqlState }) => [event, sqlState]), [['IDENTITY_PORT_UNEXPECTED', '42P01']]);
    json(await b.request('login', { body: loginBody(other) }), 200);

    await assertBehavesDeleted(b, context, account, 'b', { epochHeld: false });
  }, { characterizeMultipleClouds: true }); // dos Cloud vivos a la vez: excepción histórica del arnés (M7.4d-d1)
});

test('X111: si el COMMIT de la lápida falla, el borrado responde error y la cuenta sigue viva', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'tomb-commit', 64);
    const cloud = await start('commit', { worker });
    const { token } = web(await cloud.request('login', { body: loginBody(account) }), 200);
    // Falla en el COMMIT (restricción diferida), no en el INSERT.
    await pool.query(`CREATE FUNCTION x111_reject_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'x111 commit failure'; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER x111_reject_tombstone AFTER INSERT ON account_tombstones
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION x111_reject_tombstone()`);
    try {
      const failed = await deleteAccount(cloud, token);
      assert.equal(failed.status, 503, failed.text);
      assert.match(failed.text, unavailable);
      assert.doesNotMatch(failed.text, /"deleted"|"receipt"/);
    } finally {
      await pool.query('DROP TRIGGER x111_reject_tombstone ON account_tombstones');
      await pool.query('DROP FUNCTION x111_reject_tombstone()');
    }
    assert.deepEqual((await pool.query('SELECT user_id FROM account_tombstones WHERE user_id=$1', [account.id])).rows, []);
    // Sin éxito aparente ni medio borrado: la cuenta sigue entrando (las sesiones previas ya se habían revocado).
    const again = json(await cloud.request('login', { body: loginBody(account) }), 200);
    assert.equal(again.user.id, account.id);
    await cloud.stop();
    const restarted = await start('commit', { worker });
    assert.equal(json(await restarted.request('login', { body: loginBody(account) }), 200).user.id, account.id);
  });
});
