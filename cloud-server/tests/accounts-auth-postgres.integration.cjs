'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { login, password, seedAccount, sessionHashes, sha256, signIn, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');

test('M7.1e: login, sesión y lifecycle con revocación PostgreSQL desde otro proceso', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'pg-sessions', 1);
    const a = await start('a');
    const b = await start('b');
    const tokenA = await signIn(a, account);
    const tokenB = await signIn(b, account);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(tokenA), sha256(tokenB)].sort());

    const resumed = await a.post('session', { beatgalerUserId: account.installation }, tokenA);
    assert.equal(resumed.user.id, account.id);
    const lifecycle = await a.post('lifecycle/status', {}, tokenA);
    assert.equal(lifecycle.ok, true);
    assert.equal(lifecycle.email_verified, false);

    const listA = await a.post('sessions', {}, tokenA);
    assert.equal(listA.ok, true);
    assert.equal(listA.sessions.length, 2);
    const currentA = listA.sessions.filter(session => session.current);
    assert.equal(currentA.length, 1);
    const [sessionA] = currentA;
    const listB = await b.post('sessions', {}, tokenB);
    assert.deepEqual(new Set(listB.sessions.map(session => session.id)), new Set(listA.sessions.map(session => session.id)));
    assert.equal(listB.sessions.find(session => session.id === sessionA.id)?.current, false);

    const revoked = await b.post('sessions/revoke', { session_id: sessionA.id }, tokenB);
    assert.deepEqual(revoked, { ok: true, revoked_session_id: sessionA.id, current_revoked: false });
    assert.equal((await a.post('sessions', {}, tokenA, 401)).code, 'SESSION_INVALID');
    assert.deepEqual(await sessionHashes(pool, account), [sha256(tokenB)]);

    const anotherTokenB = await signIn(b, account);
    const all = await b.post('sessions/revoke-all', {}, tokenB);
    assert.deepEqual(all, { ok: true, revoked_count: 2, current_revoked: true });
    for (const token of [tokenB, anotherTokenB]) {
      assert.equal((await b.post('sessions', {}, token, 401)).code, 'SESSION_INVALID');
    }
    assert.deepEqual(await sessionHashes(pool, account), []);
  }, { characterizeMultipleClouds: true });
});

test('M7.1e: cambio escalonado de email con reenvío, rotación del código y revocación', async () => {
  // La base es por archivo. Este caso vuelve a usar el marcador de cutover del anterior.
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'pg-email', 2);
    const cloud = await start('email');
    assert.deepEqual(fs.readdirSync(cloud.stateDir).filter(name => /^(accounts-data|cloud-data)/.test(name)), [],
      'El arranque de D8 bajo autoridad PostgreSQL no debe dejar archivos JSON del plano de control.');
    const token = await signIn(cloud, account);
    const email = 'pg-email-updated@example.test';
    const { reauth_token: proof } = await cloud.post('reauth', { password }, token);
    assert.match(proof, /^reauth_/);

    const pending = await cloud.post('email/change/start', { email, reauthToken: proof }, token, 202);
    assert.equal(pending.pending, true);
    assert.match(pending.request_id, /^emc_/);
    const [first] = await cloud.delivered();
    assert.equal(first.kind, 'email_change_confirmation');
    assert.equal(first.to, email);
    assert.match(first.token, /^[0-9]{3}-[0-9]{3}$/);
    assert.equal((await pool.query('SELECT email FROM users WHERE id=$1', [account.id])).rows[0].email, account.email);

    assert.equal((await cloud.post('email/change/resend', {}, token, 429)).code, 'EMAIL_CHANGE_RESEND_COOLDOWN');
    assert.equal((await cloud.delivered()).length, 1);
    // Envejecer exclusivamente la entrega de la fixture evita dormir durante el cooldown.
    await pool.query("UPDATE auth_email_changes SET last_delivery_at=now()-interval '5 minutes' WHERE user_id=$1", [account.id]);
    const resent = await cloud.post('email/change/resend', {}, token, 202);
    assert.equal(resent.pending, true);
    assert.notEqual(resent.request_id, pending.request_id);
    const [, second] = await cloud.delivered();
    assert.equal(second.kind, 'email_change_confirmation');
    assert.equal(second.to, email);
    assert.match(second.token, /^[0-9]{3}-[0-9]{3}$/);
    assert.notEqual(second.token, first.token);
    const invalid = await cloud.post('email/change/confirm', { token: first.token }, token, 400);
    assert.equal(invalid.code, 'EMAIL_CHANGE_INVALID');

    const confirmed = await cloud.post('email/change/confirm', { token: second.token }, token);
    // Contrato E5: el aviso al email antiguo queda en el outbox, así que la respuesta dice `false` y el correo sale después.
    assert.deepEqual(confirmed, { ok: true, email, sessions_revoked: true, old_email_notified: false });
    assert.deepEqual((await cloud.delivered()).filter(message => message.kind === 'email_changed_notice')
      .map(({ idempotency_key: key, ...rest }) => (assert.ok(key, 'mail carries its outbox id'), rest)),
      [{ kind: 'email_changed_notice', to: account.email }]);
    assert.deepEqual(await sessionHashes(pool, account), []);
    await cloud.post('sessions', {}, token, 401);
    await login(cloud, account, { status: 401 });
    const newSession = await signIn(cloud, account, { email });
    const status = await cloud.post('lifecycle/status', {}, newSession);
    assert.equal(status.email_verified, true);
    // U3a abierto: el estado trae la fecha de la verificación vigente (la del cambio confirmado).
    assert.ok(Date.parse(status.email_verified_at) > Date.now() - 120_000, status.email_verified_at);
    assert.equal((await cloud.post('account', {}, newSession)).user.email_verified_at, status.email_verified_at);
  });
});

test('E2b: dos Cloud ven al instante emisión, logout y revoke-all; reinicio, lápida y ticket SSE dependen de PostgreSQL', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'pg-e2b', 3);
    const deleted = await seedAccount(pool, 'pg-e2b-deleted', 4);
    // Registra cada sentencia que escribe auth_sessions durante todo el caso.
    await pool.query(`CREATE TABLE e2b_session_writes (op text, sql text);
      CREATE FUNCTION e2b_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO e2b_session_writes VALUES (TG_OP, current_query()); RETURN NULL; END $$;
      CREATE TRIGGER e2b_audit AFTER INSERT OR UPDATE OR DELETE ON auth_sessions FOR EACH STATEMENT EXECUTE FUNCTION e2b_audit()`);
    const a = await start('a');
    const b = await start('b');
    const current = async (cloud, token) => (await cloud.post('sessions', {}, token)).sessions.filter(session => session.current).length;
    const rejected = async (cloud, token) => assert.equal((await cloud.post('sessions', {}, token, 401)).code, 'SESSION_INVALID');
    const events = (cloud, token, ticket) => fetch(`http://127.0.0.1:${cloud.port}/events${ticket ? `?${new URLSearchParams({ ticket, beatgalerUserId: account.installation })}` : '/ticket'}`, {
      method: ticket ? 'GET' : 'POST', signal: AbortSignal.timeout(15_000),
      ...(!ticket && {
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ beatgalerUserId: account.installation }),
      }),
    });

    // Emisión y logout: B no conocía la sesión, pero se aplican en su siguiente petición.
    const first = await signIn(a, account);
    assert.equal(await current(b, first), 1);
    await b.post('logout', {}, first);
    await rejected(a, first);
    // Una escritura heredada de A no la revive.
    const second = await signIn(a, account);
    await a.post('mfa/setup', {}, second);
    await rejected(a, first);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(second)]);

    // Ticket emitido por A y sesión revocada en B: el canje en A falla, el stream abierto en B se cierra y el ticket no se reutiliza.
    const ticketResponse = await events(a, second);
    assert.equal(ticketResponse.status, 200);
    const { ticket } = await ticketResponse.json();
    // La instalación se vinculó en A. E3: B emite su propio ticket sin volver a vincularla.
    const streamTicket = (await (await events(b, second)).json()).ticket;
    await b.post('session', { beatgalerUserId: account.installation }, second);
    const stream = await events(b, null, streamTicket);
    assert.equal(stream.status, 200);
    const third = await signIn(b, account);
    await b.post('sessions/revoke-all', {}, third);
    assert.match(await stream.text(), /event: ready/, 'el stream termina al revocar en su proceso');
    const redeemed = await events(a, null, ticket);
    assert.equal(redeemed.status, 401);
    assert.equal((await redeemed.json()).code, 'SESSION_INVALID');
    assert.equal((await events(a, null, ticket)).status, 401);
    for (const token of [second, third]) for (const cloud of [a, b]) await rejected(cloud, token);

    // Reinicio: siguen vigentes solo las sesiones de PG.
    const kept = await signIn(b, account);
    await a.stop();
    const restarted = await start('a');
    assert.equal(await current(restarted, kept), 1);
    for (const token of [first, second, third]) await rejected(restarted, token);

    // Cuenta borrada en B: A rechaza su sesión y nadie puede volver a entrar.
    const doomed = await signIn(restarted, deleted);
    const { reauth_token: proof } = await b.post('reauth', { password }, doomed);
    assert.equal((await b.post('account/delete', { reauthToken: proof }, doomed)).deleted, true);
    await rejected(restarted, doomed);
    for (const cloud of [restarted, b]) await login(cloud, deleted, { status: 401 });
    // Una fila con lápida no autoriza.
    await pool.query("INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at) VALUES($1,$2,now(),now()+interval '1 hour')", [sha256('e2b-forged'), deleted.id]);
    await rejected(b, 'e2b-forged');
    await pool.query('DELETE FROM auth_sessions WHERE session_key_hash=$1', [sha256('e2b-forged')]);

    const { rows } = await pool.query('SELECT DISTINCT op, sql FROM e2b_session_writes');
    const allowed = [
      // Puerto P8-A: vincular la instalación también marca last_seen_at (y /auth/session anota el nombre del navegador y renueva la
      // caducidad, como mucho hasta un año desde la entrada); la emisión guarda client_kind y last_seen_at.
      /^UPDATE auth_sessions SET installation_id = \$3, last_seen_at = statement_timestamp\(\)\s+WHERE user_id = \$1 AND session_key_hash = \$2 AND expires_at > statement_timestamp\(\)$/,
      /^UPDATE auth_sessions SET installation_id = \$3, client_name = COALESCE\(\$4, client_name\),\s+last_seen_at = statement_timestamp\(\),\s+expires_at = GREATEST\(expires_at, LEAST\(statement_timestamp\(\) \+ interval '1 millisecond' \* \$5,\s+created_at \+ interval '1 millisecond' \* \$6\)\)\s+WHERE user_id = \$1 AND session_key_hash = \$2 AND expires_at > statement_timestamp\(\)$/,
      /^INSERT INTO auth_sessions \(session_key_hash, user_id, created_at, expires_at,\s+installation_id, client_kind, last_seen_at\)\s+VALUES \(\$1, \$2, statement_timestamp\(\)/,
      /^DELETE FROM auth_sessions WHERE user_id = \$1 AND session_key_hash = \$2\s+RETURNING installation_id$/,
      // S1 (main 7acbd44): al emitir, las caducadas y las que pasan de 500 de esa cuenta se cierran con sus capacidades.
      /^WITH old AS \(\s+SELECT session_key_hash FROM auth_sessions WHERE user_id=\$1 AND expires_at <= statement_timestamp\(\)\s+UNION ALL\s+\(SELECT session_key_hash FROM auth_sessions WHERE user_id=\$1 AND expires_at > statement_timestamp\(\)\s+ORDER BY created_at DESC, session_key_hash DESC OFFSET \$2\)\s+\), closed AS \(\s+DELETE FROM auth_sessions s USING old WHERE s\.session_key_hash=old\.session_key_hash\s+RETURNING s\.session_key_hash\s+\)\s+UPDATE direct_capabilities c SET status='REVOKED', revoked_at=now\(\), revoke_reason='session_limit'\s+FROM closed WHERE c\.auth_session_hash=closed\.session_key_hash AND c\.user_id=\$1 AND c\.status IN \('ACTIVE', 'AUTHORIZED'\)$/,
      // Borrado de cuenta, reset y correo: flujo heredado hasta E5.
      /^DELETE FROM auth_sessions WHERE user_id = \$1$/,
      // Escrituras de esta prueba.
      /^INSERT INTO auth_sessions\(session_key_hash,user_id,created_at,expires_at\) VALUES\(\$1,\$2,now\(\),now\(\)/,
      /^DELETE FROM auth_sessions WHERE session_key_hash=\$1$/,
    ];
    for (const { sql } of rows) assert.ok(allowed.some(pattern => pattern.test(sql.trim())), `escritor inesperado de auth_sessions: ${sql}`);
    assert.deepEqual([...new Set(rows.map(row => row.op))].sort(), ['DELETE', 'INSERT', 'UPDATE']);
  }, { characterizeMultipleClouds: true });
});
