'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { hashPassword } = require('../password-kdf');
const { login, seedAccount, sessionHashes, sha256, signIn, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');

test('M7.1f: dos procesos y un reinicio: sesiones y clave salen de PostgreSQL; el estado JSON heredado se ignora', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'pg-delta', 1);
    const resetAccount = await seedAccount(pool, 'pg-reset', 2);
    const deletedAccount = await seedAccount(pool, 'pg-tombstone', 3);
    const a = await start('a');
    const b = await start('b');

    const tokenA = await signIn(a, account);
    const tokenB = await signIn(b, account);
    const { sessions } = await b.post('sessions', {}, tokenB);
    assert.equal(sessions.length, 2);
    const sessionA = sessions.find(session => !session.current);
    const sessionB = sessions.find(session => session.current);
    await b.post('sessions/revoke', { session_id: sessionA.id }, tokenB);

    // Ningún snapshot contiene sesiones: un nuevo login en A no revive la que
    // revocó B ni borra la que B emitió.
    const replacement = await signIn(a, account);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(tokenB), sha256(replacement)].sort());
    assert.equal((await a.post('sessions', {}, tokenA, 401)).code, 'SESSION_INVALID');

    const deletedToken = await signIn(a, deletedAccount);
    const resetToken = await signIn(a, resetAccount);
    const newPassword = 'accounts-postgres-fixture-after-reset';
    const resetRequest = await a.post('password/reset/request', { email: resetAccount.email }, undefined, 202);
    assert.equal(resetRequest.delivery_configured, true);
    const delivery = (await a.delivered()).find(message => message.kind === 'password_reset' && message.to === resetAccount.email);
    assert.match(delivery?.token, /^[0-9]{3}-[0-9]{3}$/);
    const reset = await a.post('password/reset/complete', { email: resetAccount.email, code: delivery.token, newPassword });
    assert.deepEqual(reset, { ok: true, sessions_revoked: true });
    assert.deepEqual(await sessionHashes(pool, resetAccount), []);
    const { rows: [resetRow] } = await pool.query('SELECT password_hash, password_salt FROM users WHERE id=$1', [resetAccount.id]);
    assert.equal(resetRow.password_hash, await hashPassword(newPassword, resetRow.password_salt));

    // No hay estado JSON de cuentas: ningún proceso lo escribe y, si una instalación antigua lo dejó (override de
    // clave y lápida recuperable), el arranque con PostgreSQL lo ignora sin tocarlo. La lápida real vive en
    // account_tombstones (account-tombstone-postgres).
    await a.stop();
    assert.deepEqual(fs.readdirSync(a.stateDir).filter(name => /^(account|accounts|cloud)-/.test(name)), []);
    const lifecycleFile = path.join(a.stateDir, 'account-lifecycle-state.json');
    const legacy = JSON.stringify({
      password_overrides: { [resetAccount.id]: { passwordHash: 'f'.repeat(128), previousPasswordHash: resetRow.password_hash } },
      tombstones: { [deletedAccount.id]: { receipt_id: 'delete_fixture' } },
    });
    fs.writeFileSync(lifecycleFile, legacy);

    const restarted = await start('a');
    const recovered = await restarted.post('sessions', {}, tokenB);
    assert.equal(recovered.sessions.find(session => session.current)?.id, sessionB.id);
    assert.ok((await restarted.post('sessions', {}, replacement)).sessions.some(session => session.current));
    await restarted.post('sessions', {}, tokenA, 401);
    await restarted.post('sessions', {}, resetToken, 401);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(tokenB), sha256(replacement)].sort());
    assert.equal((await b.post('sessions', {}, tokenB)).sessions.find(session => session.current)?.id, sessionB.id);

    // La lápida JSON no decide: la cuenta sigue viva con su sesión; la clave vigente es la de PostgreSQL.
    assert.ok((await restarted.post('sessions', {}, deletedToken)).sessions.some(session => session.current));
    await signIn(restarted, deletedAccount);
    assert.equal((await login(restarted, resetAccount, { status: 401 })).error, 'Invalid email or password.');
    await signIn(restarted, resetAccount, { secret: newPassword });
    assert.equal(fs.readFileSync(lifecycleFile, 'utf8'), legacy);
    assert.deepEqual(fs.readdirSync(restarted.stateDir).filter(name => /^(account|accounts|cloud)-/.test(name)),
      ['account-lifecycle-state.json']);
  }, { characterizeMultipleClouds: true });
});
