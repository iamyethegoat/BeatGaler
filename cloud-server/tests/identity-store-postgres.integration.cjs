'use strict';

// M7.4-char: comportamiento del almacén de identidad con PostgreSQL y dos procesos Cloud (se ejecuta con el PG efímero).
// P9-B: PostgreSQL decide cuentas y sesiones en ambos procesos y confirma la escritura antes de responder.
const assert = require('node:assert/strict');
const test = require('node:test');
const { login, password, sessionHashes, sha256, signIn, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { seedAccount } = require('./helpers/identity-postgres.cjs');

test('M7.4-char: sesión vencida en PostgreSQL: PostgreSQL decide antes y después de reiniciar', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'm74-expiry', 1);
    const a = await start('a');
    const token = await signIn(a, account);
    await a.post('sessions', {}, token);
    await pool.query("UPDATE auth_sessions SET created_at=now()-interval '2 seconds',expires_at=now()-interval '1 second' WHERE session_key_hash=$1", [sha256(token)]);
    const rejected = await a.post('sessions', {}, token, 401);
    assert.equal(rejected.code, 'SESSION_INVALID');
    await a.stop();
    const restarted = await start('a');
    assert.equal((await restarted.post('sessions', {}, token, 401)).code, 'SESSION_INVALID');
  });
});

test('M7.4-char: la sesión ajena se ve al instante; el usuario creado en PG también entra sin reiniciar', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const known = await seedAccount(pool, 'm74-known', 2);
    const a = await start('a');
    const b = await start('b');
    // Sesión emitida por A y presentada a B: PostgreSQL decide.
    const tokenA = await signIn(a, known);
    assert.deepEqual(await sessionHashes(pool, known), [sha256(tokenA)]);
    assert.ok((await b.post('sessions', {}, tokenA)).sessions.some(session => session.current));
    assert.ok((await a.post('sessions', {}, tokenA)).sessions.some(session => session.current));

    // Los procesos en marcha leen la misma autoridad que un proceso nuevo.
    const late = await seedAccount(pool, 'm74-late', 3);
    await signIn(a, late);
    await signIn(b, late);
    const fresh = await start('c');
    assert.match(await signIn(fresh, late), /^[A-Za-z0-9_-]{43}$/);
    // Un proceso nuevo sí recibe las sesiones vigentes de PostgreSQL.
    assert.ok((await fresh.post('sessions', {}, tokenA)).sessions.some(session => session.current));
  }, { characterizeMultipleClouds: true });
});

test('M7.4-char: la respuesta de password/change sale con la contraseña ya confirmada en PostgreSQL', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'm74-durable', 4);
    const cloud = await start('a');
    // Con el correo verificado, el cambio de contraseña pide una reautenticación reciente.
    await pool.query('INSERT INTO user_email_verifications(user_id,email_hash,verified_at) VALUES($1,$2,now())', [account.id, sha256(account.email)]);
    const token = await signIn(cloud, account);
    const { reauth_token: proof } = await cloud.post('reauth', { password }, token);
    const before = (await pool.query('SELECT password_hash FROM users WHERE id=$1', [account.id])).rows[0].password_hash;
    const newPassword = 'm74-durable-new-password';
    const changed = await cloud.post('password/change', { currentPassword: password, newPassword, reauthToken: proof }, token);
    assert.equal(changed.ok, true);
    // Lectura desde otra conexión inmediatamente después de la respuesta: sin esperas ni reintentos.
    const after = (await pool.query('SELECT password_hash FROM users WHERE id=$1', [account.id])).rows[0].password_hash;
    assert.notEqual(after, before);
    await signIn(cloud, account, { secret: newPassword });
    await login(cloud, account, { status: 401 });
  });
});
