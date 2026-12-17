'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { sha256String } = require('../auth-helpers');
const {
  bindInstallation, createIdentityInstallations, unbindInstallation,
} = require('../identity-installations');
const { createIdentityTransactions, userWitness } = require('../identity-transaction');
const { applyMigrations, listMigrations } = require('../postgres-migrations');

const CONFLICT = { code: 'INSTALLATION_CONFLICT', message: 'INSTALLATION_CONFLICT' };
const BUSY = { code: 'INSTALLATION_CLAIM_BUSY', message: 'INSTALLATION_CLAIM_BUSY' };
const LOST = { code: 'INSTALLATION_RESERVATION_LOST' };
const INVALID_ID = { code: 'INSTALLATION_ID_INVALID', message: 'INSTALLATION_ID_INVALID' };
const INDETERMINATE = { code: 'IDENTITY_COMMIT_INDETERMINATE' };

const installation = () => `install_${randomUUID()}`;
const signup = () => `signup:${randomUUID()}`;
const oauth = () => `oauth:${randomUUID()}`;
const linkedTo = userId => ({ user_id: userId, reserved_by: null, live: null });
const reservedBy = (token, live = true) => ({ user_id: null, reserved_by: token, live });
const settlement = promise => promise.then(value => ({ value }), error => ({ error }));

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { open, wait };
}

// Real executor. `pause` runs after the work, with its locks held and before COMMIT.
function transactions(pool, pause = async () => {}) {
  const executor = createIdentityTransactions({ pool });
  return {
    run: work => executor.run(async tx => {
      const result = await work(tx);
      await pause();
      return result;
    }, { lockTimeoutMs: 4000, timeoutMs: 7500 }),
  };
}

const installations = (pool, pause) => createIdentityInstallations({ pool, transactions: transactions(pool, pause) });

const createUser = (db, id) => db.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);

const tombstone = (pool, id) => pool.query(`INSERT INTO account_tombstones (user_id, source, deleted_at)
  VALUES ($1, 'ACCOUNT_DELETE', now())`, [id]);

// The session goes first, so a refused link has something to undo.
function login(pool, userId, installationId, { token, pause, before } = {}) {
  return transactions(pool, pause).run(async tx => {
    if (before) await before(tx);
    assert.equal(await userWitness(userId).lock(tx), true);
    await tx.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at, installation_id)
      VALUES ($1, $2, now(), now() + interval '1 hour', $3)`, [sha256String(randomUUID()), userId, installationId]);
    await bindInstallation(tx.query, { installationId, userId, token });
  });
}

function unlink(pool, userId, installationId) {
  return transactions(pool).run(async tx => {
    assert.equal(await userWitness(userId).lock(tx), true);
    return unbindInstallation(tx.query, { installationId, userId });
  });
}

async function waitForLock(observer, pool) {
  for (let i = 0; i < 200; i++) {
    const { rows } = await observer.query(`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'
    ) AS blocked`, [pool.options.application_name]);
    if (rows[0].blocked) return;
    await sleep(10);
  }
  assert.fail('El segundo proceso no llegó a esperar el bloqueo.');
}

// A COMMIT whose acknowledgement never reaches the executor: PostgreSQL applies it, or never receives it.
function loseCommitAck(pool, applied) {
  const harness = { connections: 0, async connect() {
    harness.connections++;
    const client = await pool.connect();
    return {
      on: client.on.bind(client),
      removeListener: client.removeListener.bind(client),
      release: client.release.bind(client),
      async query(sql) {
        if (sql !== 'COMMIT') return client.query(sql);
        if (applied) assert.equal((await client.query(sql)).command, 'COMMIT');
        throw Object.assign(new Error('acuse perdido en el límite del cliente'), { code: 'ECONNRESET' });
      },
    };
  } };
  return harness;
}

test('autoridad de instalaciones entre dos pools de PostgreSQL efímero', { timeout: 90_000 }, async t => {
  const { url } = runnerDatabase();
  const pools = ['a', 'b'].map(side => new Pool({ connectionString: url, ssl: false, max: 3,
    application_name: `identity_installations_${side}_${randomUUID()}`, connectionTimeoutMillis: 3000 }));
  const [a, b] = pools;
  for (const pool of pools) pool.on('error', () => {});
  t.after(() => Promise.all(pools.map(pool => pool.end())));
  const A = installations(a);
  const B = installations(b);

  // No operation may keep a client when it finishes.
  const step = (name, exercise) => t.test(name, async () => {
    await exercise();
    for (const pool of pools) {
      assert.deepEqual({ held: pool.totalCount - pool.idleCount, waiting: pool.waitingCount }, { held: 0, waiting: 0 });
    }
  });

  async function seedUser() {
    const id = `installations_${randomUUID()}`;
    await createUser(a, id);
    return id;
  }
  const row = async id => (await a.query(`SELECT user_id, reserved_by, reserved_until > clock_timestamp() AS live
    FROM account_installations WHERE installation_id = $1`, [id])).rows[0];
  const sessions = async userId => (await a.query('SELECT 1 FROM auth_sessions WHERE user_id = $1', [userId])).rowCount;
  async function expire(id) {
    const { rowCount } = await a.query(`UPDATE account_installations
      SET reserved_until = clock_timestamp() - interval '1 second' WHERE installation_id = $1`, [id]);
    assert.equal(rowCount, 1);
  }

  // `first` (pool A) stops before COMMIT until PostgreSQL reports that `second` (pool B) is waiting for a lock.
  async function race(first, second, during = async () => {}) {
    const ready = gate();
    const release = gate();
    const firstDone = settlement(first(async () => { ready.open(); await release.wait; }));
    let secondDone;
    try {
      await Promise.race([ready.wait, firstDone.then(({ error }) => {
        assert.fail(`La primera operación terminó antes de ceder el bloqueo: ${error?.code}`);
      })]);
      secondDone = settlement(second());
      await waitForLock(a, b);
      await during();
    } finally {
      release.open();
      await Promise.all([firstDone, secondDone]);
    }
    return Promise.all([firstDone, secondDone]);
  }

  await step('upgrade 0045 sin copiar datos; una instalación tiene dueño existente o reserva, nunca ambos', async () => {
    await applyMigrations(a, listMigrations().filter(migration => migration.version < '0045'));
    const userId = await seedUser();
    await a.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
      VALUES ($1, $2, now(), now() + interval '1 hour')`, [sha256String(userId), userId]);
    assert.deepEqual((await applyMigrations(a)).applied, ['0045', '0046', '0047', '0048', '0049', '0050', '0051', '0052', '0053', '0054', '0055', '0080', '0081', '0082', '0083']);
    assert.deepEqual((await a.query('SELECT user_id, installation_id FROM auth_sessions')).rows,
      [{ user_id: userId, installation_id: null }]);
    assert.equal((await a.query('SELECT 1 FROM account_installations')).rowCount, 0);

    const insert = values => a.query(`INSERT INTO account_installations
      (installation_id, user_id, linked_at, reserved_by, reserved_until) VALUES ($1, $2, $3, $4, $5)`, values);
    const now = new Date();
    const id = installation();
    for (const invalid of [
      ['', userId, now, null, null], [id, null, null, null, null], [id, userId, null, null, null],
      [id, null, now, null, null], [id, null, null, signup(), null], [id, null, null, null, now],
      [id, userId, now, signup(), now],
    ]) await assert.rejects(insert(invalid), { code: '23514' });
    await assert.rejects(insert([id, 'missing_user', now, null, null]), { code: '23503' });
    assert.equal(await row(id), undefined);
  });

  await step('login A/B por la misma instalación: gana el primero y el segundo, tras esperar, no deja nada', async () => {
    for (const reversed of [false, true]) {
      const id = installation();
      const users = [await seedUser(), await seedUser()].sort();
      const [winner, loser] = reversed ? users.reverse() : users;
      const [first, second] = await race(pause => login(a, winner, id, { pause }), () => login(b, loser, id));
      assert.ifError(first.error);
      assert.equal(second.error?.code, CONFLICT.code);
      assert.deepEqual(await row(id), linkedTo(winner));
      assert.deepEqual([await sessions(winner), await sessions(loser)], [1, 0]);
      assert.equal(await B.owner(id), winner);
      await assert.rejects(login(b, loser, id), { code: CONFLICT.code });
      assert.equal(await sessions(loser), 0);
    }
  });

  await step('el rechazo conserva el código sin detalles y mantiene la fila bloqueada mientras clasifica', async () => {
    const id = installation();
    const [winner, loser] = [await seedUser(), await seedUser()];
    const token = signup();
    assert.equal(await A.reserve({ installationId: id, token }), 'reserved');
    const [refused, released] = await race(pause => transactions(a, pause).run(async tx => {
      assert.equal(await userWitness(loser).lock(tx), true);
      await assert.rejects(bindInstallation(tx.query, { installationId: id, userId: loser }), BUSY);
    }), () => B.release({ installationId: id, token }));
    assert.ifError(refused.error);
    assert.equal(released.value, true);
    await login(a, winner, id);
    await transactions(a).run(tx => assert.rejects(
      bindInstallation(tx.query, { installationId: id, userId: loser }), CONFLICT));
    assert.deepEqual(await row(id), linkedTo(winner));
  });

  await step('el mismo usuario dos veces a la vez entra las dos y renueva linked_at', async () => {
    const id = installation();
    const userId = await seedUser();
    for (const entry of await race(pause => login(a, userId, id, { pause }), () => login(b, userId, id))) {
      assert.ifError(entry.error);
    }
    assert.deepEqual(await row(id), linkedTo(userId));
    assert.equal(await sessions(userId), 2);
    await a.query("UPDATE account_installations SET linked_at = '2000-01-01' WHERE installation_id = $1", [id]);
    await login(b, userId, id);
    assert.equal((await a.query(`SELECT 1 FROM account_installations
      WHERE installation_id = $1 AND linked_at > '2001-01-01'`, [id])).rowCount, 1);
  });

  await step('B espera el INSERT de usuario y vínculo de A y no puede quitarle la instalación', async () => {
    for (const reserving of [false, true]) {
      const id = installation();
      const created = `installations_${randomUUID()}`;
      const other = await seedUser();
      const [first, second] = await race(
        pause => login(a, created, id, { pause, before: tx => createUser(tx, created) }),
        () => (reserving ? B.reserve({ installationId: id, token: signup(), userId: other }) : login(b, other, id)));
      assert.ifError(first.error);
      if (reserving) assert.deepEqual(second, { value: 'conflict' });
      else assert.equal(second.error?.code, CONFLICT.code);
      assert.deepEqual(await row(id), linkedTo(created));
      assert.equal(await sessions(other), 0);
    }
  });

  await step('un vínculo revertido no deja nada: ni vínculo ni sesión, y conserva la reserva anterior', async () => {
    const fail = async () => { throw new Error('fallo antes de COMMIT'); };
    const userId = await seedUser();
    const id = installation();
    const token = signup();
    await assert.rejects(login(a, userId, id, { pause: fail }), { code: 'IDENTITY_TX_ABORTED' });
    assert.equal(await row(id), undefined);
    assert.equal(await A.reserve({ installationId: id, token }), 'reserved');
    await assert.rejects(login(a, userId, id, { token, pause: fail }), { code: 'IDENTITY_TX_ABORTED' });
    assert.deepEqual(await row(id), reservedBy(token));
    assert.equal(await sessions(userId), 0);

    const other = await seedUser();
    const contested = installation();
    const [first, second] = await race(
      pause => login(a, userId, contested, { pause: async () => { await pause(); await fail(); } }),
      () => login(b, other, contested));
    assert.equal(first.error?.code, 'IDENTITY_TX_ABORTED');
    assert.ifError(second.error);
    assert.deepEqual(await row(contested), linkedTo(other));
    assert.equal(await sessions(userId), 0);
  });

  await step('reserva frente a reserva: otro token espera y queda ocupado; el mismo token es reentrante', async () => {
    const id = installation();
    const token = signup();
    const [first, second] = await race(pause => installations(a, pause).reserve({ installationId: id, token }),
      () => B.reserve({ installationId: id, token: oauth() }));
    assert.deepEqual([first, second], [{ value: 'reserved' }, { value: 'busy' }]);
    assert.deepEqual(await row(id), reservedBy(token));

    const shared = installation();
    const again = await race(pause => installations(a, pause).reserve({ installationId: shared, token }),
      () => B.reserve({ installationId: shared, token }));
    assert.deepEqual(again, [{ value: 'reserved' }, { value: 'reserved' }]);
    assert.deepEqual(await row(shared), reservedBy(token));
    assert.equal(await B.owner(shared), null);
  });

  await step('reserva frente a vínculo en ambos órdenes; solo su token convierte la reserva en vínculo', async () => {
    const [owner, other] = [await seedUser(), await seedUser()];
    const reserved = installation();
    const token = signup();
    const [first, second] = await race(
      pause => installations(a, pause).reserve({ installationId: reserved, token, userId: owner }),
      () => login(b, other, reserved));
    assert.deepEqual(first, { value: 'reserved' });
    assert.equal(second.error?.code, BUSY.code);
    await assert.rejects(login(b, other, reserved, { token: oauth() }), { code: LOST.code });
    assert.deepEqual(await row(reserved), reservedBy(token));
    assert.equal(await sessions(other), 0);
    await login(b, owner, reserved, { token });
    assert.deepEqual(await row(reserved), linkedTo(owner));

    for (const [userId, outcome] of [[owner, 'owned'], [other, 'conflict'], [undefined, 'conflict']]) {
      const id = installation();
      const raced = await race(pause => login(a, owner, id, { pause }),
        () => B.reserve({ installationId: id, token: signup(), userId }));
      assert.ifError(raced[0].error);
      assert.deepEqual(raced[1], { value: outcome });
      assert.deepEqual(await row(id), linkedTo(owner));
    }
  });

  await step('PostgreSQL decide el plazo al reservar, reentrar y renovar', async () => {
    const id = installation();
    const token = signup();
    async function assertTtl(seconds) {
      const { rows } = await a.query(`SELECT extract(epoch FROM reserved_until - clock_timestamp())::float8 AS left
        FROM account_installations WHERE installation_id = $1`, [id]);
      assert.ok(rows[0].left <= seconds && rows[0].left > seconds - 60, `quedan ${rows[0].left} s de ${seconds}`);
    }
    assert.equal(await A.reserve({ installationId: id, token, ttlMs: 120_000 }), 'reserved');
    await assertTtl(120);
    assert.equal(await B.reserve({ installationId: id, token }), 'reserved');
    await assertTtl(300);
    await B.renew({ installationId: id, token, ttlMs: 3_600_000 });
    await assertTtl(3600);
    await A.renew({ installationId: id, token });
    await assertTtl(300);
  });

  await step('una reserva vencida se sustituye; el token antiguo no vincula, renueva ni libera', async () => {
    const [previous, next] = [await seedUser(), await seedUser()];
    const id = installation();
    const oldToken = signup();
    const newToken = oauth();
    const assertFenced = async (refusal, expected) => {
      await assert.rejects(A.renew({ installationId: id, token: oldToken }), LOST);
      assert.equal(await A.release({ installationId: id, token: oldToken }), false);
      await assert.rejects(login(a, previous, id, { token: oldToken }), { code: refusal });
      assert.deepEqual(await row(id), expected);
      assert.equal(await sessions(previous), 0);
    };
    assert.equal(await A.reserve({ installationId: id, token: oldToken }), 'reserved');
    await expire(id);
    await assert.rejects(A.renew({ installationId: id, token: oldToken }), LOST);
    assert.deepEqual(await row(id), reservedBy(oldToken, false));
    assert.equal(await B.reserve({ installationId: id, token: newToken }), 'reserved');
    await assertFenced(LOST.code, reservedBy(newToken));
    await login(b, next, id, { token: newToken });
    await assertFenced(CONFLICT.code, linkedTo(next));
    await assert.rejects(B.renew({ installationId: id, token: newToken }), LOST);
    assert.equal(await B.release({ installationId: id, token: newToken }), false);
    assert.deepEqual(await row(id), linkedTo(next));

    const absent = installation();
    await assert.rejects(A.renew({ installationId: absent, token: oldToken }), LOST);
    assert.equal(await row(absent), undefined);

    const free = installation();
    assert.equal(await A.reserve({ installationId: free, token: oldToken }), 'reserved');
    assert.equal(await A.release({ installationId: free, token: oldToken }), true);
    assert.equal(await A.release({ installationId: free, token: oldToken }), false);
    assert.equal(await row(free), undefined);
    // El token antiguo tampoco ocupa una instalación libre ni sustituye la reserva vencida de otro.
    await assert.rejects(login(a, previous, free, { token: oldToken }), { code: LOST.code });
    assert.equal(await row(free), undefined);
    assert.equal(await B.reserve({ installationId: free, token: newToken }), 'reserved');
    await expire(free);
    await assert.rejects(login(a, previous, free, { token: oldToken }), { code: LOST.code });
    assert.deepEqual(await row(free), reservedBy(newToken, false));
    assert.equal(await sessions(previous), 0);
    assert.equal(await B.release({ installationId: free, token: newToken }), true);
    // Vencida pero aún suya: nadie la ocupó, así que su token puede vincularla y repetirlo.
    const late = installation();
    const resumed = await seedUser();
    const lateToken = signup();
    assert.equal(await A.reserve({ installationId: late, token: lateToken }), 'reserved');
    await expire(late);
    await login(a, resumed, late, { token: lateToken });
    await login(b, resumed, late, { token: lateToken });
    assert.deepEqual(await row(late), linkedTo(resumed));
    assert.equal(await A.reserve({ installationId: free, token: oldToken }), 'reserved');
    await expire(free);
    await login(b, next, free);
    assert.deepEqual(await row(free), linkedTo(next));
  });

  await step('quien espera decide con la versión que confirma el otro, no con la que vio al empezar', async () => {
    const token = signup();
    const newToken = oauth();
    const userId = await seedUser();
    for (const command of ['renew', 'release']) {
      const id = installation();
      assert.equal(await A.reserve({ installationId: id, token }), 'reserved');
      const [entry, late] = await race(pause => login(a, userId, id, { token, pause }),
        () => B[command]({ installationId: id, token }));
      assert.ifError(entry.error);
      if (command === 'renew') assert.equal(late.error?.code, LOST.code);
      else assert.deepEqual(late, { value: false });
      assert.deepEqual(await row(id), linkedTo(userId));
    }

    // The committed version has expired, but the writer being waited on is extending it.
    const renewed = installation();
    const other = await seedUser();
    for (const [contend, assertRefused] of [
      [() => B.reserve({ installationId: renewed, token: newToken }),
        result => assert.deepEqual(result, { value: 'busy' })],
      [() => login(b, other, renewed), result => assert.equal(result.error?.code, BUSY.code)],
    ]) {
      assert.equal(await A.reserve({ installationId: renewed, token }), 'reserved');
      await expire(renewed);
      const [extension, refused] = await race(
        pause => installations(a, pause).reserve({ installationId: renewed, token }), contend);
      assert.deepEqual(extension, { value: 'reserved' });
      assertRefused(refused);
      assert.deepEqual(await row(renewed), reservedBy(token));
    }
    assert.equal(await sessions(other), 0);
  });

  await step('tras esperar a una transacción que se revierte, PostgreSQL usa la hora posterior a la espera', async () => {
    // Retiene la fila o la clave hasta `during` y después se revierte.
    async function rolledBack(sql, values, command, during) {
      const blocker = await a.connect();
      let pending;
      try {
        await blocker.query('BEGIN');
        await blocker.query(sql, values);
        pending = settlement(command());
        await waitForLock(a, b);
        await during();
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      return pending;
    }

    // La reserva vence durante la espera: no se puede revivir.
    const expired = installation();
    const token = signup();
    assert.equal(await A.reserve({ installationId: expired, token, ttlMs: 1200 }), 'reserved');
    const renewal = await rolledBack('UPDATE account_installations SET linked_at = NULL WHERE installation_id = $1', [expired],
      () => B.renew({ installationId: expired, token }), async () => {
        for (let i = 0; i < 300 && (await row(expired)).live; i++) await sleep(10);
        assert.equal((await row(expired)).live, false);
      });
    assert.equal(renewal.error?.code, LOST.code);
    assert.deepEqual(await row(expired), reservedBy(token, false));

    // Si la reserva ajena vence durante la espera, la instalación ya está libre al decidir.
    const heir = await seedUser();
    for (const [claim, expected] of [
      [id => B.reserve({ installationId: id, token: oauth() }), 'reserved'],
      [id => login(b, heir, id), undefined],
    ]) {
      const id = installation();
      assert.equal(await A.reserve({ installationId: id, token, ttlMs: 1200 }), 'reserved');
      const claimed = await rolledBack('UPDATE account_installations SET linked_at = NULL WHERE installation_id = $1', [id],
        () => claim(id), async () => {
          for (let i = 0; i < 300 && (await row(id)).live; i++) await sleep(10);
          assert.equal((await row(id)).live, false);
        });
      assert.deepEqual(claimed, { value: expected });
      assert.notEqual((await row(id)).reserved_by, token);
    }

    // La reserva nueva no nace vencida, aunque la espera supere su plazo.
    const contested = installation();
    const reservation = await rolledBack(`INSERT INTO account_installations (installation_id, reserved_by, reserved_until)
      VALUES ($1, $2, now() + interval '1 hour')`, [contested, oauth()],
    () => B.reserve({ installationId: contested, token, ttlMs: 900 }), () => sleep(1100));
    assert.deepEqual(reservation, { value: 'reserved' });
    const { rows: [{ left }] } = await a.query(`SELECT extract(epoch FROM reserved_until - clock_timestamp())::float8 AS left
      FROM account_installations WHERE installation_id = $1 AND reserved_by = $2`, [contested, token]);
    assert.ok(left > 0 && left <= 0.9, `quedan ${left} s`);
  });

  await step('la lápida del dueño lo excluye de la lectura y permite sustituirlo', async () => {
    const userId = await seedUser();
    for (const reserving of [false, true]) {
      const id = installation();
      const token = signup();
      const deleted = await seedUser();
      await login(a, deleted, id);
      await tombstone(a, deleted);
      assert.equal(await B.owner(id), null);
      assert.deepEqual(await row(id), linkedTo(deleted));
      if (reserving) assert.equal(await B.reserve({ installationId: id, token }), 'reserved');
      else await login(b, userId, id);
      assert.deepEqual(await row(id), reserving ? reservedBy(token) : linkedTo(userId));
      assert.equal(await unlink(a, deleted, id), false);
    }
  });

  await step('una lápida creada durante la espera causa un rechazo reintentable, nunca un conflicto permanente', async () => {
    for (const reserving of [false, true]) {
      const id = installation();
      const token = signup();
      const [deleted, next] = [await seedUser(), await seedUser()];
      const contend = () => (reserving
        ? B.reserve({ installationId: id, token, userId: next }) : login(b, next, id));
      const [first, second] = await race(pause => login(a, deleted, id, { pause }), contend, () => tombstone(a, deleted));
      assert.ifError(first.error);
      if (reserving) assert.deepEqual(second, { value: 'busy' });
      else assert.equal(second.error?.code, BUSY.code);
      assert.deepEqual(await row(id), linkedTo(deleted));
      assert.equal(await sessions(next), 0);
      assert.equal(await contend(), reserving ? 'reserved' : undefined);
      assert.deepEqual(await row(id), reserving ? reservedBy(token) : linkedTo(next));
    }
  });

  await step('borrar un usuario elimina solo sus vínculos; las guardas del catálogo siguen actuando', async () => {
    const [deleted, kept] = [await seedUser(), await seedUser()];
    const removed = [installation(), installation()];
    const linked = installation();
    const reserved = installation();
    const token = signup();
    for (const id of removed) await login(a, deleted, id);
    await login(a, kept, linked);
    assert.equal(await A.reserve({ installationId: reserved, token }), 'reserved');
    await a.query("INSERT INTO vaults (id, user_id, telegram_chat_id) VALUES ($1, $1, '-100450001')", [kept]);
    await transactions(a).run(async tx => {
      await tx.query(`INSERT INTO catalog_libraries (user_id, vault_id, authority, active_generation_id)
        VALUES ($1, $1, 'POSTGRES', 'generation')`, [kept]);
      await tx.query(`INSERT INTO catalog_generations
        (user_id, generation_id, snapshot_id, status, source_hash, validated_at, origin)
        VALUES ($1, 'generation', 'snapshot', 'ACTIVE', $2, now(), 'NATIVE')`, [kept, sha256String(kept)]);
    });
    const catalog = async () => (await a.query(`SELECT l.*, g.* FROM catalog_libraries AS l
      JOIN catalog_generations AS g USING (user_id)`)).rows;
    const before = await catalog();
    assert.equal(before.length, 1);

    // A deletion that is still uncommitted makes the next login wait, then find the installation free.
    const next = await seedUser();
    const [deletion, entry] = await race(pause => transactions(a, pause).run(
      tx => tx.query('DELETE FROM users WHERE id = $1', [deleted])), () => login(b, next, removed[0]));
    assert.ifError(deletion.error);
    assert.ifError(entry.error);
    assert.deepEqual(await row(removed[0]), linkedTo(next));
    assert.equal(await row(removed[1]), undefined);

    await assert.rejects(a.query('DELETE FROM users WHERE id = $1', [kept]), { code: 'BGC02' });
    assert.deepEqual(await row(linked), linkedTo(kept));
    assert.deepEqual(await row(reserved), reservedBy(token));
    assert.deepEqual(await catalog(), before);
  });

  await step('desvincular: solo el dueño, idempotente; no toca reservas ni la asociación de la sesión', async () => {
    const [owner, other] = [await seedUser(), await seedUser()];
    const id = installation();
    await login(a, owner, id);
    assert.equal(await unlink(b, other, id), false);
    assert.equal(await A.owner(id), owner);
    assert.equal(await unlink(b, owner, id), true);
    assert.equal(await unlink(a, owner, id), false);
    assert.equal(await row(id), undefined);
    assert.deepEqual((await a.query('SELECT installation_id FROM auth_sessions WHERE user_id = $1', [owner])).rows,
      [{ installation_id: id }]);
    const token = signup();
    assert.equal(await A.reserve({ installationId: id, token }), 'reserved');
    assert.equal(await unlink(a, owner, id), false);
    assert.deepEqual(await row(id), reservedBy(token));
  });

  await step('COMMIT de la reserva sin acuse: indeterminado y sin repetir; el mismo token de alta reanuda', async () => {
    for (const applied of [true, false]) {
      const id = installation();
      const token = signup();
      const uncertain = async (command, expected) => {
        const lost = loseCommitAck(a, applied);
        const reservations = createIdentityInstallations({ pool: lost });
        await assert.rejects(reservations[command]({ installationId: id, token }), INDETERMINATE);
        assert.equal(lost.connections, 1);
        assert.deepEqual(await row(id), expected);
      };
      await uncertain('reserve', applied ? reservedBy(token) : undefined);
      if (applied) assert.equal(await B.reserve({ installationId: id, token: oauth() }), 'busy');
      assert.equal(await B.reserve({ installationId: id, token }), 'reserved');
      await uncertain('renew', reservedBy(token));
      assert.equal(await B.reserve({ installationId: id, token }), 'reserved');
      await uncertain('release', applied ? undefined : reservedBy(token));
      assert.equal(await B.reserve({ installationId: id, token }), 'reserved');
      const userId = await seedUser();
      await login(b, userId, id, { token });
      assert.deepEqual(await row(id), linkedTo(userId));
    }
  });

  await step('una clave que PostgreSQL no admite es un error definitivo y no deja nada', async () => {
    const userId = await seedUser();
    const token = signup();
    const bind = id => transactions(a).run(tx => bindInstallation(tx.query, { installationId: id, userId }));
    // Random base64 does not compress below the index row limit.
    for (const id of [randomBytes(8192).toString('base64'), 'install\0nul']) {
      await assert.rejects(A.reserve({ installationId: id, token }), INVALID_ID);
      await assert.rejects(bind(id), { code: INVALID_ID.code });
    }
    await assert.rejects(A.owner('install\0nul'), INVALID_ID);
    assert.equal((await a.query('SELECT 1 FROM account_installations WHERE user_id = $1 OR reserved_by = $2',
      [userId, token])).rowCount, 0);
    const long = randomBytes(750).toString('base64');
    // X140 (main 420c1b9): a NEW installation id over 160 characters is also a definitive error that leaves nothing...
    await assert.rejects(login(a, userId, long), { code: INVALID_ID.code });
    assert.equal(await B.owner(long), null);
    assert.equal((await a.query('SELECT 1 FROM auth_sessions WHERE installation_id = $1', [long])).rowCount, 0);
    // ...while a link that PostgreSQL already holds keeps working for its owner, whatever its length.
    await a.query('INSERT INTO account_installations (installation_id, user_id, linked_at) VALUES ($1, $2, now())', [long, userId]);
    await login(a, userId, long);
    assert.equal(await B.owner(long), userId);
  });
});
