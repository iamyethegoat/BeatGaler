'use strict';

// E3b con PostgreSQL efímero y procesos reales de server.js (helpers/identity-clouds.cjs).
const assert = require('node:assert/strict');
const test = require('node:test');
const { password, sessionHashes, sha256, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { seedAccount } = require('./helpers/u4b-postgres.cjs');
const clouds = require('./helpers/identity-clouds.cjs');

const {
  abandon, expireReservation, json, login, noneBorrowed, owner, reservations, row, seedWithoutVault, signIn, startOAuth,
  startSignup, traces, until, usersWithEmail, vaults,
} = clouds;

const otherAccount = 'This installation belongs to another BeatGaler account.';
const busy = 'This installation is already being claimed by another authenticated flow. Try again.';
const unavailable = 'SESSION_AUTHORITY_UNAVAILABLE';
// El workflow D6 ejecuta varios archivos sobre la misma base: solo cuenta lo que crea este.
let earlierReservations;
const withClouds = exercise => clouds.withClouds(async context => {
  earlierReservations ??= new Set(await reservations(context.pool));
  await exercise(context);
});

test('defecto 1: quien leyó «sin dueño» y perdió la carrera no sobrescribe; recibe 403 sin sesión', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const first = await seedAccount(pool, 'race-first', 201);
    const second = await seedAccount(pool, 'race-second', 202);
    const a = await cloud('race-a');
    const b = await cloud('race-b');
    const paused = barriers.hold(`kdf:${first.id}`);
    const loser = login(a, first, 'race-installation');
    await paused.reach(loser);
    await noneBorrowed(a);
    const winner = await signIn(b, second, 'race-installation');
    paused.release();
    assert.equal(json(await loser, 403).error, otherAccount);
    assert.deepEqual(await sessionHashes(pool, first), []);
    assert.deepEqual(await sessionHashes(pool, second), [sha256(winner)]);
    assert.equal(await owner(pool, 'race-installation'), second.id);
    assert.equal(json(await login(a, first, 'race-installation'), 403).error, otherAccount);
    json(await a.call('POST', '/events/ticket', { token: winner }));
  });
});

test('dos logins a la vez: el mismo usuario entra dos veces; dos usuarios se serializan en el COMMIT', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const same = await seedAccount(pool, 'commit-same', 203);
    const rival = await seedAccount(pool, 'commit-rival', 204);
    const a = await cloud('commit-a');
    const b = await cloud('commit-b');
    for (const [second, installationId, status] of [[same, 'commit-same', 200], [rival, 'commit-rival', 403]]) {
      const paused = barriers.hold('commit:issue');
      const holding = login(a, same, installationId);
      await paused.reach(holding);
      const waiting = login(b, second, installationId);
      // El segundo espera el bloqueo del primero: el de su usuario o el de la instalación.
      await until(async () => (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND application_name = 'beatgaler-cloud' AND wait_event_type = 'Lock'`)).rowCount === 1, 'el segundo login no esperó');
      paused.release();
      json(await holding);
      const result = json(await waiting, status);
      if (status === 403) assert.equal(result.error, otherAccount);
      assert.equal(await owner(pool, installationId), same.id);
    }
    assert.equal((await sessionHashes(pool, same)).length, 3);
    assert.deepEqual(await sessionHashes(pool, rival), []);
  });
});

test('logout y un login simultáneo del mismo usuario: la sesión nueva conserva su vínculo; repetir el logout no lo quita', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'logout-race', 205);
    const next = await seedAccount(pool, 'logout-next', 206);
    const a = await cloud('logout-a');
    const b = await cloud('logout-b');
    const old = await signIn(a, account, 'logout-installation');
    const paused = barriers.hold('commit:logout');
    const logout = a.call('POST', '/auth/logout', { token: old, body: { beatgalerUserId: 'logout-installation' } });
    await paused.reach(logout);
    assert.equal(await owner(pool, 'logout-installation'), account.id, 'nada cambia antes del COMMIT');
    const entering = login(b, account, 'logout-installation');
    await until(async () => (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
      AND application_name = 'beatgaler-cloud' AND wait_event_type = 'Lock'`)).rowCount === 1, 'el login no esperó');
    paused.release();
    json(await logout);
    const { token } = json(await entering);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(token)]);
    assert.equal(await owner(pool, 'logout-installation'), account.id);
    assert.equal((await a.call('POST', '/auth/logout', { token: old, body: { beatgalerUserId: 'logout-installation' } })).status, 401);
    assert.equal(await owner(pool, 'logout-installation'), account.id);
    json(await a.call('POST', '/events/ticket', { token }));

    // Con el acuse perdido y el COMMIT aplicado, el testigo confirma el logout. Sin aplicar, la sesión y el vínculo siguen.
    let lost = barriers.hold('commit:logout');
    let leaving = a.call('POST', '/auth/logout', { token, body: { beatgalerUserId: 'logout-installation' } });
    await lost.reach(leaving);
    lost.release('lost-unapplied');
    const failed = await leaving;
    assert.equal(json(failed, 503).code, unavailable);
    assert.deepEqual(failed.cookies, []);
    assert.equal(await owner(pool, 'logout-installation'), account.id);
    json(await b.call('POST', '/events/ticket', { token }));
    lost = barriers.hold('commit:logout');
    leaving = a.call('POST', '/auth/logout', { token, body: { beatgalerUserId: 'logout-installation' } });
    await lost.reach(leaving);
    lost.release('lost-applied');
    json(await leaving);
    assert.deepEqual(await sessionHashes(pool, account), []);
    assert.equal(await owner(pool, 'logout-installation'), null);
    await signIn(b, next, 'logout-installation');
    assert.equal(await owner(pool, 'logout-installation'), next.id);
  });
});

test('login con el acuse del COMMIT perdido: aplicado entra; sin aplicar, 503 sin token, sesión ni vínculo', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'lost-ack', 207);
    const a = await cloud('lost-ack');
    for (const answer of ['lost-unapplied', 'lost-applied']) {
      const installationId = `lost-ack-${answer}`;
      const paused = barriers.hold('commit:issue');
      const request = login(a, account, installationId);
      await paused.reach(request);
      paused.release(answer);
      const response = await request;
      if (answer === 'lost-applied') {
        const { token } = json(response);
        assert.deepEqual(await sessionHashes(pool, account), [sha256(token)]);
        assert.equal(await owner(pool, installationId), account.id);
        json(await a.call('POST', '/events/ticket', { token }));
      } else {
        assert.equal(json(response, 503).code, unavailable);
        assert.doesNotMatch(response.text, /"token"/);
        assert.deepEqual(response.cookies, []);
        assert.deepEqual(await sessionHashes(pool, account), []);
        assert.equal(await row(pool, installationId), null);
      }
    }
    await noneBorrowed(a);
  });
});

test('defecto 2: tras disconnect y el vínculo de B, un poll pendiente de A no le quita la instalación', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const b = await seedAccount(pool, 'poll-b', 208);
    const one = await cloud('poll-one');
    const two = await cloud('poll-two');
    const setup = await startOAuth(one, 'poll-user', 'poll-installation');
    assert.equal((await setup.callback()).status, 200);
    const { token: active, user } = json(await setup.poll());
    const pending = await startOAuth(one, 'poll-user', 'poll-second');
    assert.equal((await pending.callback()).status, 200);
    assert.equal(await owner(pool, 'poll-second'), user.id);

    // El cambio de dueño ocurre después del callback y antes de que se entregue su sesión.
    json(await one.call('POST', '/auth/session', { token: active, body: { beatgalerUserId: 'poll-second' } }));
    json(await one.call('POST', '/telegram/disconnect', { token: active, body: { beatgalerUserId: 'poll-second' } }));
    assert.equal(await row(pool, 'poll-second'), null);
    const linked = await signIn(two, b, 'poll-second');
    const refused = await pending.poll();
    assert.equal(json(refused, 400).error, 'OAuth sign-in request expired. Start again.');
    assert.doesNotMatch(refused.text, /"token"/);
    assert.equal(await owner(pool, 'poll-second'), b.id);
    json(await one.call('POST', '/events/ticket', { token: linked }));
    // La sesión que desconectó conserva su instalación, pero ya no está autorizada en ella.
    assert.equal(json(await one.call('POST', '/events/ticket', { token: active }), 403).error,
      'This installation is not authorized for the signed-in account.');
    assert.equal(json(await one.call('POST', '/telegram/disconnect', { token: active, body: { beatgalerUserId: 'poll-second' } }), 403).error,
      'This installation is not authorized for the signed-in account.');
    assert.equal(await owner(pool, 'poll-second'), b.id);
  });
});

test('OAuth nuevo reserva entre procesos: ni un login ni otro OAuth ni un alta crean nada con la misma instalación', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'reserve-login', 209);
    const a = await cloud('reserve-a');
    const b = await cloud('reserve-b');
    const winner = await startOAuth(a, 'reserve-winner', 'reserve-installation');
    const rival = await startOAuth(b, 'reserve-rival', 'reserve-installation');
    const signup = await startSignup(b, 'reserve-signup', 'reserve-installation');
    const paused = barriers.hold('vault:');
    const callback = winner.callback();
    await paused.reach(callback);
    await noneBorrowed(a);
    assert.deepEqual(await row(pool, 'reserve-installation'), { user_id: null, reserved_by: winner.token, live: true });

    assert.equal(json(await login(b, account, 'reserve-installation'), 403).error, busy);
    assert.deepEqual(await sessionHashes(pool, account), []);
    assert.equal((await rival.callback()).status, 400);
    assert.equal(json(await rival.poll(), 400).error, 'OAuth sign-in request expired. Start again.');
    assert.equal(json(await signup.verify(), 409).code, 'INSTALLATION_CLAIM_BUSY');
    // H9 (main 88122fb): la reserva se rechaza antes de reclamar el alta, que sigue en VERIFIED y se puede reintentar.
    assert.equal(await signup.state(pool), 'VERIFIED');
    for (const email of [rival.email, signup.email]) assert.deepEqual(await usersWithEmail(pool, email), []);
    assert.equal((await row(pool, 'reserve-installation')).reserved_by, winner.token, 'nadie libera la reserva ajena');

    paused.release();
    assert.equal((await callback).status, 200);
    const delivered = json(await winner.poll());
    assert.equal(await owner(pool, 'reserve-installation'), delivered.user.id);
    assert.equal(json(await login(b, account, 'reserve-installation'), 403).error, otherAccount);
    // El alta puede reintentar. Ahora hay otro dueño: termina sin crear la cuenta.
    assert.equal(json(await signup.status(), 409).code, 'INSTALLATION_CONFLICT');
    assert.equal(await signup.state(pool), 'VERIFIED');
    assert.deepEqual(await usersWithEmail(pool, signup.email), []);
  });
});

test('un alta detenida tras crear su bóveda conserva su reserva frente a OAuth y login de otro proceso; al terminar es la dueña', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'activation-login', 210);
    const a = await cloud('activation-a');
    const b = await cloud('activation-b');
    const signup = await startSignup(a, 'activation-signup', 'activation-installation');
    const oauth = await startOAuth(b, 'activation-oauth', 'activation-installation');
    const paused = barriers.hold(`vault:${signup.userId}`);
    const verifying = signup.verify();
    await paused.reach(verifying);
    assert.deepEqual(await row(pool, 'activation-installation'), { user_id: null, reserved_by: await signup.reservationToken(pool), live: true });
    assert.equal((await oauth.callback()).status, 400);
    assert.deepEqual(await usersWithEmail(pool, oauth.email), []);
    assert.equal(json(await login(b, account, 'activation-installation'), 403).error, busy);
    paused.release();
    const activated = json(await verifying);
    assert.equal(activated.status, 'ACTIVE');
    assert.deepEqual(await row(pool, 'activation-installation'), { user_id: signup.userId, reserved_by: null, live: null });
    assert.deepEqual(await sessionHashes(pool, { id: signup.userId }), [sha256(activated.token)]);
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('defecto 3: cerrar HTTP tras crear la bóveda no libera la reserva ni permite vincular sin ella', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'closed-login', 211);
    const a = await cloud('closed-a');
    const b = await cloud('closed-b');

    // Con la reserva vigente, el flujo termina y el poll entrega su resultado.
    const kept = await startOAuth(a, 'closed-kept', 'closed-kept');
    let paused = barriers.hold('vault:');
    await abandon(a, paused, kept.callback);
    await noneBorrowed(a);
    assert.deepEqual(await row(pool, 'closed-kept'), { user_id: null, reserved_by: kept.token, live: true });
    assert.equal(json(await login(b, account, 'closed-kept'), 403).error, busy);
    paused.release();
    const delivered = await until(async () => {
      const response = json(await kept.poll());
      return response.pending ? null : response;
    }, 'el flujo no terminó');
    assert.equal(await owner(pool, 'closed-kept'), delivered.user.id);

    // El flujo se detiene más que el plazo y otra cuenta ocupa la instalación: falla y nunca la sobrescribe.
    const late = await startOAuth(a, 'closed-late', 'closed-late');
    paused = barriers.hold('vault:');
    await abandon(a, paused, late.callback);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'closed-late'");
    const winner = await signIn(b, account, 'closed-late');
    paused.release();
    const refused = await until(async () => {
      const response = await late.poll();
      return response.status === 200 ? null : response;
    }, 'el flujo no terminó');
    assert.equal(json(refused, 400).error, 'OAuth sign-in request expired. Start again.');
    assert.equal(await owner(pool, 'closed-late'), account.id);
    assert.deepEqual(await usersWithEmail(pool, late.email), [], 'la provisional no se vuelve usable');
    json(await b.call('POST', '/events/ticket', { token: winner }));

    // Incluso sin rival, una reserva vencida ya no autoriza el vínculo (§1.5).
    const expired = await startOAuth(a, 'closed-expired', 'closed-expired');
    paused = barriers.hold('vault:');
    const callback = expired.callback();
    await paused.reach(callback);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'closed-expired'");
    paused.release();
    assert.equal((await callback).status, 400);
    assert.equal(await owner(pool, 'closed-expired'), null);
    assert.deepEqual(await usersWithEmail(pool, expired.email), []);

    // Un login abandonado no vincula ni crea una sesión.
    const before = await sessionHashes(pool, account);
    paused = barriers.hold(`kdf:${account.id}`);
    await abandon(b, paused, ({ signal }) => b.call('POST', '/auth/login', {
      signal, body: { email: account.email, password, beatgalerUserId: 'closed-login' },
    }));
    paused.release();
    // Otro login posterior de la misma cuenta, completo, da tiempo a que el abandonado termine antes de comprobarlo.
    const token = await signIn(b, account, 'closed-control');
    assert.deepEqual(await sessionHashes(pool, account), [...before, sha256(token)].sort());
    assert.equal(await row(pool, 'closed-login'), null);
  });
});

test('si la reserva vence durante el proveedor, OAuth no crea ni cambia cuenta, proveedor o bóveda', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const rival = await seedAccount(pool, 'renewal-login', 212);
    const linking = await seedAccount(pool, 'renewal-linking', 214);
    await pool.query('INSERT INTO user_email_verifications(user_id,email_hash,verified_at) VALUES($1,$2,now())', [linking.id, sha256(linking.email)]);
    const a = await cloud('renewal-a');
    const b = await cloud('renewal-b');
    const vault = barriers.hold('vault:');
    // Cada espera del proveedor, para una cuenta nueva y para una existente. `prepareX` confirma en cuanto llega el perfil.
    for (const [provider, step] of [['google', 'provider'], ['x', 'provider'], ['x', 'x-profile']]) {
      for (const existing of [false, true]) {
        const id = `renewal-${provider}-${step}-${existing ? 'link' : 'new'}`;
        let options = { provider };
        if (existing) {
          const token = await signIn(a, linking, id);
          const { reauth_token: reauthToken } = json(await a.call('POST', '/auth/reauth', { token, body: { password } }));
          json(await a.call('POST', '/telegram/disconnect', { token, body: { beatgalerUserId: id } }));
          options = { provider, token, reauthToken };
        }
        const flow = await startOAuth(a, id, id, options);
        const before = await traces(pool, id);
        const paused = barriers.hold(`${step}:${id}`);
        const callback = flow.callback();
        await paused.reach(callback);
        assert.equal(await row(pool, id), null, 'sin reserva durante el intercambio de perfil');
        const token = await signIn(b, rival, id);
        paused.release();
        const outcome = await Promise.race([callback.then(({ status }) => status), vault.arrived]);
        assert.equal(outcome, 400, `${id}: sin reserva no se crea la bóveda`);
        assert.deepEqual(await traces(pool, id), before, `${id}: no crea ni cambia nada`);
        assert.equal(await owner(pool, id), rival.id);
        json(await b.call('POST', '/events/ticket', { token }));
        if (!existing) assert.equal(json(await flow.poll(), 400).error, 'OAuth sign-in request expired. Start again.');
      }
    }
    const { rows: [{ username }] } = await pool.query('SELECT username FROM users WHERE id = $1', [linking.id]);
    assert.equal(username, 'renewallinking#0001', 'la cuenta existente no cambió');
    vault.release();
  });
});

test('si la reserva se pierde tras preparar X, el núcleo no guarda nada ni crea la bóveda', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const rival = await seedAccount(pool, 'prepared-login', 216);
    const a = await cloud('prepared-a');
    const b = await cloud('prepared-b');
    const flow = await startOAuth(a, 'prepared-user', 'prepared-installation', { provider: 'x' });
    const paused = barriers.hold('x-prepared:prepared-user');
    const callback = flow.callback();
    await paused.reach(callback);
    // `prepareX` ya confirmó la identidad (E5). Lo siguiente que confirmaría un proveedor es el núcleo.
    const prepared = await traces(pool, 'prepared-user');
    const saving = barriers.hold('commit:provider');
    const vault = barriers.hold('vault:');
    await expireReservation(pool, 'prepared-installation');
    await signIn(b, rival, 'prepared-installation');
    paused.release();
    const outcome = await Promise.race([callback.then(({ status }) => status), saving.arrived, vault.arrived]);
    assert.equal(outcome, 400, 'el núcleo siguió sin su reserva');
    assert.deepEqual(await traces(pool, 'prepared-user'), prepared);
    assert.equal(await owner(pool, 'prepared-installation'), rival.id);
    saving.release();
    vault.release();
    assert.equal(json(await flow.poll(), 400).error, 'OAuth sign-in request expired. Start again.');
  });
});

test('si la reserva se pierde mientras se guarda la cuenta, OAuth no crea la bóveda', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const rival = await seedAccount(pool, 'saving-login', 215);
    const a = await cloud('saving-a');
    const b = await cloud('saving-b');
    const flow = await startOAuth(a, 'saving-user', 'saving-installation');
    const saving = barriers.hold('google-prepared:saving-user');
    const vault = barriers.hold('vault:');
    const callback = flow.callback();
    await saving.reach(callback);
    await expireReservation(pool, 'saving-installation');
    await signIn(b, rival, 'saving-installation');
    saving.release();
    // Si creara la bóveda, quedaría detenido allí: la carrera termina con el nombre de ese paso.
    const outcome = await Promise.race([callback.then(({ status }) => status), vault.arrived]);
    assert.equal(outcome, 400, 'creó la bóveda sin su reserva');
    vault.release();
    assert.equal(json(await flow.poll(), 400).error, 'OAuth sign-in request expired. Start again.');
    assert.deepEqual(await usersWithEmail(pool, flow.email), [], 'la cuenta no se vuelve usable');
    const provisional = `oauth:google:${sha256('saving-user')}`;
    const { rows: [created] } = await pool.query('SELECT id FROM users WHERE provisional_id=$1', [provisional]);
    assert.ok(created);
    assert.equal(await vaults(pool, created.id), 0);
    assert.equal(await owner(pool, 'saving-installation'), rival.id);
  });
});

test('una concesión viva conserva la instalación y la creación de su bóveda frente a un segundo Cloud', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const [a, b] = [await cloud('lease-a'), await cloud('lease-b')];
    const installation = 'wait-installation';
    const signup = await startSignup(a, 'wait-signup', installation);
    const paused = barriers.hold(`create:${signup.userId}`);
    const first = signup.verify();
    await paused.reach(first);
    const token = await signup.reservationToken(pool);
    const snapshot = async () => ({
      signup: await signup.state(pool),
      installation: await row(pool, installation),
      vaults: await vaults(pool, signup.userId),
    });
    const before = await snapshot();
    assert.equal(before.signup, 'PROVISIONING');
    assert.deepEqual(before.installation, { user_id: null, reserved_by: token, live: true });
    assert.equal(before.vaults, 0);
    assert.equal(json(await b.call('POST', '/auth/signup/status', { body: signup.credentials })).status, 'PROVISIONING');
    assert.deepEqual(await snapshot(), before);
    await noneBorrowed(a);
    await noneBorrowed(b);
    paused.release();
    assert.equal(json(await first).status, 'ACTIVE');
    assert.equal(await owner(pool, installation), signup.userId);
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('una concesión vencida no puede crear ni liberar la reserva de la activación siguiente', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const [a, b] = [await cloud('stale-a'), await cloud('stale-b')];
    const installation = 'lock-installation';
    const signup = await startSignup(a, 'lock-signup', installation);
    const create = barriers.hold(`create:${signup.userId}`);
    const expired = signup.verify();
    await create.reach(expired);
    const old = await signup.reservationToken(pool);
    await signup.expireLease(pool);
    const next = b.call('POST', '/auth/signup/status', { body: signup.credentials });
    await create.reach(next, 2);
    const current = await signup.reservationToken(pool);
    assert.notEqual(current, old);
    create.answerFirst('go');
    assert.equal(json(await expired, 202).status, 'PROVISIONING');
    assert.deepEqual(await row(pool, installation), { user_id: null, reserved_by: current, live: true });
    assert.equal(await signup.state(pool), 'PROVISIONING');
    assert.equal(await vaults(pool, signup.userId), 0);
    create.release();
    assert.equal(json(await next).status, 'ACTIVE');
    assert.equal(await owner(pool, installation), signup.userId);
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('si PG falla al reservar, el flujo termina con 400 en el poll; al recuperarse, uno nuevo funciona', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const a = await cloud('recover');
    const failed = await startOAuth(a, 'recover-user', 'recover-installation');
    await pool.query('ALTER TABLE account_installations RENAME TO account_installations_unavailable');
    try {
      assert.equal((await failed.callback()).status, 503);
    } finally {
      await pool.query('ALTER TABLE account_installations_unavailable RENAME TO account_installations');
    }
    assert.equal((await failed.callback()).status, 400);
    const ended = await failed.poll();
    assert.equal(json(ended, 400).error, 'OAuth sign-in request expired. Start again.');
    assert.deepEqual(ended.cookies, []);
    assert.deepEqual(await usersWithEmail(pool, failed.email), []);
    const next = await startOAuth(a, 'recover-user', 'recover-installation');
    assert.equal((await next.callback()).status, 200);
    assert.equal(await owner(pool, 'recover-installation'), json(await next.poll()).user.id);
  });
});

test('SSE: tras disconnect y el vínculo de otra cuenta, ni el ticket ni el stream de la sesión anterior siguen valiendo', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const account = await seedAccount(pool, 'sse-account', 218);
    const next = await seedAccount(pool, 'sse-next', 219);
    const a = await cloud('sse');
    const token = await signIn(a, account, 'sse-installation');
    const ticket = async () => json(await a.call('POST', '/events/ticket', { token })).ticket;
    const open = value => fetch(`http://127.0.0.1:${a.port}/events?${new URLSearchParams({
      ticket: value, beatgalerUserId: 'sse-installation',
    })}`, { signal: AbortSignal.timeout(10_000) });
    const pending = await ticket();
    // fetch termina cuando llegan las cabeceras, así que el stream ya está abierto.
    const stream = await open(await ticket());
    assert.equal(stream.status, 200);
    json(await a.call('POST', '/telegram/disconnect', { token, body: { beatgalerUserId: 'sse-installation' } }));
    const received = await stream.text().catch(error => assert.fail(`el stream siguió abierto tras el disconnect: ${error.message}`));
    assert.match(received, /event: ready/);
    await signIn(a, next, 'sse-installation');
    const refused = await open(pending);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'This installation is not authorized for the signed-in account.' });
    assert.deepEqual(await sessionHashes(pool, account), [sha256(token)], 'la sesión sigue viva');
  });
});

test('tras una caída con la bóveda creada, OAuth espera al vencimiento y la misma alta reanuda con su reserva y su bóveda', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'crash-login', 213);
    const a = await cloud('crash-a');
    const signup = await startSignup(a, 'crash-signup', 'crash-signup');
    const oauth = await startOAuth(a, 'crash-oauth', 'crash-oauth');
    const paused = barriers.hold('vault:');
    // La conexión se corta al matar el proceso.
    const pending = [signup.verify(), oauth.callback()].map(request => request.then(response => ({ response }), error => ({ error })));
    await until(async () => (await row(pool, 'crash-signup'))?.live && (await row(pool, 'crash-oauth'))?.live, 'faltan las reservas');
    assert.deepEqual(await usersWithEmail(pool, signup.email), [], 'la provisional aún no es una cuenta usable');
    await paused.reach([], 2);
    await a.stop();
    for (const { error } of await Promise.all(pending)) assert.ok(error, 'ninguna petición respondió');
    paused.release();

    const b = await cloud('crash-b');
    assert.equal(json(await login(b, account, 'crash-oauth'), 403).error, busy);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'crash-oauth'");
    await signIn(b, account, 'crash-oauth');

    // La reserva del alta sigue vigente y no impide reanudar la misma alta.
    assert.deepEqual(await row(pool, 'crash-signup'), { user_id: null, reserved_by: await signup.reservationToken(pool), live: true });
    assert.equal(json(await login(b, account, 'crash-signup'), 403).error, busy);
    assert.equal(await vaults(pool, signup.userId), 1, 'la bóveda quedó confirmada antes de la caída');
    await signup.expireLease(pool);
    // La misma alta reanuda y adopta esa bóveda: ni otra ni un chat.
    assert.equal(json(await b.call('POST', '/auth/signup/status', { body: signup.credentials })).status, 'ACTIVE');
    assert.equal(await owner(pool, 'crash-signup'), signup.userId);
    assert.deepEqual((await pool.query('SELECT telegram_chat_id FROM vaults WHERE user_id = $1', [signup.userId])).rows,
      [{ telegram_chat_id: null }]);
  });
});

test('pool real con max=10: 10 y 12 esperas no retienen clientes y otra sesión lee, entra y sale', { timeout: 300_000 }, async t => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const bystander = await seedAccount(pool, 'pool-bystander', 220);
    const groups = {};
    for (const [offset, count] of [[0, 10], [20, 12]]) {
      groups[count] = { kdf: [], vault: [] };
      for (let i = 0; i < count; i++) {
        groups[count].kdf.push(await seedAccount(pool, `pool-kdf-${count}-${i}`, 300 + offset + i));
        groups[count].vault.push(await seedWithoutVault(pool, `pool-vault-${count}-${i}`, 400 + offset + i));
      }
    }
    const signups = 3;
    const a = await cloud('pool', { poolMax: 10 });
    assert.equal((await a.stats()).max, 10);

    async function whilePaused(prefix, count, requests) {
      const paused = barriers.hold(prefix);
      const pending = requests();
      assert.equal(pending.length, count);
      await paused.reach(pending, count);
      await noneBorrowed(a);
      assert.equal((await a.stats()).waiting, 0);
      const token = await signIn(a, bystander, 'pool-bystander');
      json(await a.call('POST', '/auth/sessions', { token }));
      json(await a.call('POST', '/events/ticket', { token }));
      json(await a.call('POST', '/auth/logout', { token }));
      await noneBorrowed(a);
      paused.release();
      const responses = await Promise.all(pending);
      for (const response of responses) assert.equal(response.status, 200, response.text);
    }

    for (const count of [10, 12]) {
      const { kdf, vault } = groups[count];
      await whilePaused('kdf:usr_pool-kdf-', count, () => kdf.map(account => login(a, account, account.installation)));
      await whilePaused('vault:usr_pool-vault-', count, () => vault.map(account => login(a, account, account.installation)));
      const flows = [];
      for (let i = 0; i < count; i++) flows.push(await startOAuth(a, `pool-oauth-${count}-${i}`, `pool-oauth-${count}-${i}`));
      await whilePaused('provider:pool-oauth-', count, () => flows.map(flow => flow.callback()));
      // X, en las dos esperas que rodean a su preparación. La transacción de esa preparación no espera nada externo.
      for (const step of ['x-profile', 'x-prepared']) {
        const xFlows = [];
        for (let i = 0; i < count; i++) {
          const id = `pool-${step}-${count}-${i}`;
          xFlows.push(await startOAuth(a, id, id, { provider: 'x' }));
        }
        await whilePaused(`${step}:pool-${step}-`, count, () => xFlows.map(flow => flow.callback()));
        const linked = await pool.query('SELECT 1 FROM account_installations WHERE installation_id LIKE $1 AND user_id IS NOT NULL',
          [`pool-${step}-${count}-%`]);
        assert.equal(linked.rowCount, count);
      }
      const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM account_installations WHERE installation_id LIKE $1 AND user_id IS NOT NULL",
        [`pool-oauth-${count}-%`]);
      assert.equal(n, count);
    }

    // Las activaciones conservan el cliente de su cerrojo hasta E5. Solo se mide: esto no es un PASS de R1.
    const activations = [];
    for (let i = 0; i < signups; i++) activations.push(await startSignup(a, `pool-signup-${i}`, `pool-signup-${i}`));
    const paused = barriers.hold('vault:');
    const verifying = activations.map(signup => signup.verify());
    await paused.reach(verifying, signups);
    const { borrowed } = await a.stats();
    t.diagnostic(`activaciones detenidas tras crear la bóveda: ${signups}; clientes retenidos: ${borrowed} (límite hasta E5, sin PASS)`);
    paused.release();
    for (const response of await Promise.all(verifying)) assert.equal(json(response).status, 'ACTIVE');
  });
});

test('corte R1 H3: tras PROVIDER_REGISTRATION_CONFLICT la reserva del flujo se libera y el login con clave entra al momento', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const account = await seedAccount(pool, 'r1-conflict-owner', 231);
    const flow = await startOAuth(await cloud('r1-conflict'), 'r1-conflict', 'r1-conflict-installation');
    // Google trae el mismo correo que la cuenta de clave: no hay vinculación automática, el alta del proveedor choca.
    await pool.query('UPDATE users SET email = $1 WHERE id = $2', [flow.email, account.id]);
    const a = await cloud('r1-conflict-login');
    const failed = await flow.callback();
    assert.equal(failed.status, 400, failed.text);
    assert.equal(await row(pool, 'r1-conflict-installation'), null, 'la reserva oauth:<flujo> no sobrevive al fallo');
    const signedIn = json(await login(a, { ...account, email: flow.email }, 'r1-conflict-installation'));
    assert.match(signedIn.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await owner(pool, 'r1-conflict-installation'), account.id);
  });
});

test('en los casos anteriores nadie escribió el estado heredado ni quedó ninguna reserva', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    assert.deepEqual((await pool.query('SELECT state_key FROM runtime_compat_state')).rows, []);
    // Una reserva vencida ya está libre (contrato E5 §4.5 fila 1, §1.5: su vencimiento es la liberación); OAuth deja la
    // de «closed-expired» vencida a propósito. Ninguna puede seguir viva.
    const { rows: live } = await pool.query(`SELECT installation_id FROM account_installations
      WHERE user_id IS NULL AND reserved_until > clock_timestamp()`);
    assert.deepEqual(live.map(entry => entry.installation_id).filter(id => !earlierReservations?.has(id)), []);
  });
});
