'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { writeFile, unlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { createIdentityTransactions } = require('../identity-transaction');
const { createIdentityVaults } = require('../identity-vaults');
const { applyMigrations, listMigrations } = require('../postgres-migrations');
const { deterministicId } = require('../legacy-import-executor');
const { createNativeCli } = require('../catalog/native-cli');
const { createUserStorageLifecycle } = require('../user-storage-lifecycle');
const { createMasterDouble } = require('./helpers/master-double.cjs');

const UNKNOWN = { code: 'IDENTITY_COMMIT_INDETERMINATE' };
const INVALID = { code: 'SESSION_INVALID' };
const ABORTED = { code: 'IDENTITY_TX_ABORTED' };
const date = new Date('2026-12-01T12:34:56.789Z');
const create = { status: 'create' };
const pending = { status: 'pending' };
const full = { status: 'full' };
const conflict = { status: 'conflict' };
const userLock = 'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE';
const advisory = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { wait, open };
}

function observed(promise) {
  return promise.then(value => ({ value }), error => ({ error }));
}

async function waitForLock(observer, applicationName) {
  for (let i = 0; i < 250; i++) {
    const { rows } = await observer.query(`SELECT query FROM pg_stat_activity
      WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0`, [applicationName]);
    if (rows.length) return rows[0].query;
    await sleep(10);
  }
  assert.fail('PostgreSQL no observó un bloqueo pendiente');
}

function vaults(pool, { txPool = pool, beforeQuery, beforeCommit, creationOpen = true, ...timeouts } = {}) {
  const executor = createIdentityTransactions({ pool: txPool });
  return createIdentityVaults({ pool, creationOpen, transactions: {
    run(work, options) {
      return executor.run(async tx => {
        const result = await work({
          commandId: tx.commandId,
          async query(sql, values) {
            await beforeQuery?.(tx, sql);
            return tx.query(sql, values);
          },
        });
        await beforeCommit?.();
        return result;
      }, { ...options, lockTimeoutMs: 4000, idleTimeoutMs: 8000, timeoutMs: 9000, ...timeouts });
    },
  } });
}

// The first real backend can commit, roll back on disposal, or hold its locks after acknowledgement is lost.
function loseCommit(pool, mode, afterApplied) {
  let connections = 0;
  let orphan;
  const txPool = {
    async connect() {
      const client = await pool.connect();
      if (++connections !== 1) return client;
      return {
        on: client.on.bind(client),
        removeListener: client.removeListener.bind(client),
        release(error) {
          if (mode === 'active') orphan = client;
          else client.release(error);
        },
        async query(sql) {
          if (sql !== 'COMMIT') return client.query(sql);
          if (mode === 'applied') {
            assert.equal((await client.query(sql)).command, 'COMMIT');
            await afterApplied?.();
          }
          throw Object.assign(new Error('acuse simulado perdido'), { code: 'ECONNRESET' });
        },
      };
    },
  };
  return {
    txPool,
    connections: () => connections,
    // The COMMIT that PostgreSQL receives late.
    async commit() {
      const client = orphan;
      orphan = null;
      try { assert.equal((await client.query('COMMIT')).command, 'COMMIT'); } finally { client.release(); }
    },
    async close() {
      if (!orphan) return;
      try { await orphan.query('ROLLBACK'); } finally { orphan.release(); }
    },
  };
}

test('autoridad del vault con PostgreSQL efímero verificado por el runner', { timeout: 120_000 }, async t => {
  const { url } = runnerDatabase();
  const [a, b] = ['a', 'b'].map(side => new Pool({
    connectionString: url, ssl: false, max: 4, connectionTimeoutMillis: 3000,
    application_name: `identity_vaults_${side}_${randomUUID()}`,
  }));
  for (const pool of [a, b]) pool.on('error', () => {});
  t.after(() => Promise.all([a.end(), b.end()]));
  const A = vaults(a);
  const B = vaults(b);
  let seq = 0;
  const chat = () => `-1001${String(++seq).padStart(9, '0')}`;
  const attempt = async userId => (await a.query(
    'SELECT attempt_id, created_chat_id FROM vault_creations WHERE user_id = $1', [userId],
  )).rows[0];
  const tombstone = (db, userId) => db.query(
    "INSERT INTO account_tombstones(user_id, source, deleted_at) VALUES ($1, 'ACCOUNT_DELETE', now())", [userId],
  );
  // E5 §4.3: begin exige una admisión cerrada; cada usuario sembrado tiene una sesión viva con este hash.
  const sessionHashOf = userId => require('node:crypto').createHash('sha256').update(`session:${userId}`).digest('hex');
  const begin = (fixture, limit = 450) => ({ userId: fixture.userId, attemptId: fixture.attemptId, limit,
    admission: { kind: 'account', proof: { sessionHash: sessionHashOf(fixture.userId) } } });
  const assign = (fixture, chatId = chat()) => ({ ...fixture, chatId, title: 'Vault', createdAt: date });
  const expectedVault = input => ({ status: 'assigned', vault: {
    telegram_chat_id: input.chatId, title: input.title, created_at: input.createdAt,
  } });

  await t.test('0046 es aditiva, tiene los permisos de 0045 y exige usuario no vacío y UUID', async () => {
    await applyMigrations(a, listMigrations().filter(migration => migration.version < '0046'));
    const userId = 'legacy-vault-permissions';
    const chatId = chat();
    try {
      await a.query('INSERT INTO users (id) VALUES ($1)', [userId]);
      await a.query('INSERT INTO vaults (id, user_id, telegram_chat_id) VALUES ($1, $1, $2)', [userId, chatId]);
      const original = await A.read(userId);
      assert.deepEqual((await applyMigrations(a)).applied, ['0046', '0047', '0048', '0049', '0050', '0051', '0052', '0053', '0054']);
      assert.deepEqual((await applyMigrations(a)).applied, []);
      assert.deepEqual(await A.read(userId), original);
      assert.equal((await a.query('SELECT 1 FROM vault_creations')).rowCount, 0);
      const { rows } = await a.query(`SELECT relname, pg_get_userbyid(relowner) AS owner,
        coalesce(relacl, acldefault('r', relowner))::text AS acl,
        (SELECT bool_and(has_table_privilege(current_user, oid, privilege))
          FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(privilege)) AS access,
        NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(relacl, acldefault('r', relowner))) WHERE grantee = 0) AS private
        FROM pg_class WHERE oid IN ('vault_creations'::regclass, 'account_installations'::regclass)
        ORDER BY relname`);
      assert.equal(rows.length, 2);
      assert.equal(rows[1].owner, rows[0].owner);
      assert.equal(rows[1].acl, rows[0].acl);
      assert.equal(rows[1].access, true);
      assert.equal(rows[1].private, true);
      await assert.rejects(a.query("INSERT INTO vault_creations(user_id, attempt_id) VALUES ('', $1)", [randomUUID()]),
        { code: '23514' });
      await assert.rejects(a.query("INSERT INTO vault_creations(user_id) VALUES ('missing-attempt')"), { code: '23502' });
    } finally {
      assert.equal((await a.query('DELETE FROM users WHERE id = $1', [userId])).rowCount, 1);
    }
  });

  async function step(name, exercise) {
    await t.test(name, async () => {
      const userIds = new Set();
      const orphanIds = new Set();
      async function seed() {
        const userId = `vault-test-${randomUUID()}`;
        await a.query('INSERT INTO users(id) VALUES ($1)', [userId]);
        await a.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
          VALUES ($1, $2, now(), now() + interval '1 hour')`, [sessionHashOf(userId), userId]);
        userIds.add(userId);
        return { userId, attemptId: randomUUID() };
      }
      try {
        await exercise(seed, { userIds, orphanIds });
        for (const pool of [a, b]) {
          assert.equal(pool.totalCount - pool.idleCount, 0);
          assert.equal(pool.waitingCount, 0);
        }
      } finally {
        const fixtureIds = [...userIds, ...orphanIds];
        await a.query('DELETE FROM vault_creations WHERE user_id = ANY($1)', [fixtureIds]);
        await a.query('DELETE FROM account_tombstones WHERE user_id = ANY($1)', [fixtureIds]);
        assert.equal((await a.query('DELETE FROM users WHERE id = ANY($1)', [[...userIds]])).rowCount, userIds.size);
      }
    });
  }

  async function race(first, second, waitingFor, during) {
    const ready = gate();
    const release = gate();
    const beforeCommit = async () => { ready.open(); await release.wait; };
    const firstDone = observed(first(beforeCommit));
    let secondDone;
    try {
      await Promise.race([ready.wait, firstDone.then(() => assert.fail('primer comando terminó antes de la barrera'))]);
      secondDone = observed(second());
      const waitingSql = await waitForLock(a, b.options.application_name);
      assert.match(waitingSql, waitingFor);
      if (during) await during();
    } finally {
      release.open();
      await Promise.all([firstDone, secondDone]);
    }
    return Promise.all([firstDone, secondDone]);
  }

  async function holdUser(fixture, beforeCommit, change = async () => {}) {
    const client = await a.connect();
    try {
      await client.query('BEGIN');
      await client.query(userLock, [fixture.userId]);
      await change(client);
      await beforeCommit();
      await client.query('COMMIT');
    } finally {
      try { await client.query('ROLLBACK'); } finally { client.release(); }
    }
  }

  await step('dos begin del mismo usuario: el segundo ve el intento incluso con el mismo UUID y con fecha antigua', async seed => {
    const user = await seed();
    const input = begin(user);
    const [first, second] = await race(
      beforeCommit => vaults(a, { beforeCommit }).begin(input), () => B.begin(input), /FOR NO KEY UPDATE/,
    );
    assert.deepEqual(first, { value: create });
    assert.deepEqual(second, { value: pending });
    await a.query("UPDATE vault_creations SET started_at = now() - interval '20 years' WHERE user_id = $1", [user.userId]);
    assert.deepEqual(await B.begin(begin({ ...user, attemptId: randomUUID() })), pending);
  });

  await step('dos usuarios compiten por una plaza: el segundo espera capacidad y lee el intento confirmado', async seed => {
    const first = await seed();
    const second = await seed();
    const results = await race(
      beforeCommit => vaults(a, { beforeCommit }).begin(begin(first, 1)),
      () => B.begin(begin(second, 1)), /pg_advisory_xact_lock/,
    );
    assert.deepEqual(results, [{ value: create }, { value: full }]);
    assert.equal(await attempt(second.userId), undefined);
  });

  await step('con la creación cerrada no se guarda ningún intento; leer, adoptar y cancelar siguen funcionando', async seed => {
    const user = await seed();
    const cancelling = await seed();
    assert.deepEqual(await A.begin(begin(cancelling)), create);
    const closed = vaults(b, { creationOpen: false });
    assert.deepEqual(await closed.begin(begin(user)), { status: 'closed' });
    assert.deepEqual(await closed.begin(begin({ ...cancelling, attemptId: randomUUID() })), pending);
    assert.equal(await attempt(user.userId), undefined);
    const input = assign({ ...user, attemptId: undefined });
    assert.deepEqual(await closed.assign(input), expectedVault(input));
    assert.deepEqual(await closed.begin(begin(user)), expectedVault(input));
    assert.equal(await closed.cancel(cancelling), true);
  });

  await step('449/450 cuenta usuarios distintos, intentos huérfanos y cuentas con lápida', async (seed, { orphanIds }) => {
    const both = await seed();
    const deletedVault = await seed();
    const deletedAttempt = await seed();
    const next = await seed();
    const last = await seed();
    // 446 huérfanos + both (vault e intento) + dos cuentas con lápida = 449.
    const historical = Array.from({ length: 446 }, () => `historical-${randomUUID()}`);
    for (const id of historical) orphanIds.add(id);
    await a.query(`INSERT INTO vault_creations(user_id, attempt_id)
      SELECT id, gen_random_uuid() FROM unnest($1::text[]) AS previous(id)`, [historical]);
    for (const user of [both, deletedAttempt]) {
      await a.query('INSERT INTO vault_creations(user_id, attempt_id) VALUES ($1, $2)', [user.userId, user.attemptId]);
    }
    for (const user of [both, deletedVault]) {
      await a.query('INSERT INTO vaults(id, user_id, telegram_chat_id) VALUES ($1, $1, $2)', [user.userId, chat()]);
    }
    await tombstone(a, deletedVault.userId);
    await tombstone(a, deletedAttempt.userId);
    assert.deepEqual(await B.begin(begin(last, 449)), full);
    assert.equal(await attempt(last.userId), undefined);
    assert.deepEqual(await A.begin(begin(next)), create);
    assert.deepEqual(await attempt(next.userId), { attempt_id: next.attemptId, created_chat_id: null });
    assert.deepEqual(await B.begin(begin(last)), full);
    assert.equal(await attempt(last.userId), undefined);
  });

  await step('begin espera usuario y encuentra el vault nuevo antes que el intento y el límite', async seed => {
    const user = await seed();
    assert.deepEqual(await A.begin(begin(user)), create);
    const input = assign(user);
    const results = await race(beforeCommit => vaults(a, { beforeCommit }).assign(input),
      () => B.begin(begin(user, 1)), /FOR NO KEY UPDATE/);
    assert.deepEqual(results, [{ value: expectedVault(input) }, { value: expectedVault(input) }]);
  });

  for (const kind of ['same', 'different', 'foreign']) {
    await step(`dos assign concurrentes: ${kind}`, async seed => {
      const owner = await seed();
      const waiter = kind === 'foreign' ? await seed() : owner;
      assert.deepEqual(await A.begin(begin(waiter)), create);
      const original = assign(owner);
      const other = { ...assign(waiter, kind === 'different' ? chat() : original.chatId), title: 'No reemplaza' };
      const results = await race(
        beforeCommit => vaults(a, { beforeCommit }).assign({ ...original, attemptId: undefined }),
        () => B.assign(other), kind === 'foreign' ? /^INSERT INTO vaults/ : /FOR NO KEY UPDATE/,
      );
      assert.deepEqual(results, [{ value: expectedVault(original) },
        { value: kind === 'same' ? expectedVault(original) : conflict }]);
      assert.deepEqual(await A.read(owner.userId), expectedVault(original).vault);
      assert.deepEqual(await attempt(waiter.userId), { attempt_id: waiter.attemptId, created_chat_id: other.chatId });
      if (kind === 'foreign') assert.equal(await A.read(waiter.userId), null);
      const { rows } = await a.query(`SELECT id, index_bootstrap_pending, catalog_native_eligible
        FROM vaults WHERE user_id = $1`, [owner.userId]);
      assert.deepEqual(rows, [{
        id: deterministicId('vlt', owner.userId, original.chatId), index_bootstrap_pending: true, catalog_native_eligible: false,
      }]);
    });
  }

  await step('evidencia anterior distinta o intento ajeno: no sobrescribe ni deja un vault provisional', async seed => {
    const user = await seed();
    const evidence = chat();
    await a.query('INSERT INTO vault_creations(user_id, attempt_id, created_chat_id) VALUES ($1, $2, $3)',
      [user.userId, user.attemptId, evidence]);
    await assert.rejects(A.assign(assign(user)), ABORTED);
    await assert.rejects(B.assign(assign({ ...user, attemptId: randomUUID() }, evidence)), ABORTED);
    assert.equal(await A.read(user.userId), null);
    assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: evidence });
  });

  await step('un INSERT de intento suprimido por PG afecta a cero filas y no autoriza crear', async seed => {
    const user = await seed();
    await a.query(`CREATE FUNCTION suppress_vault_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RETURN NULL; END; $$`);
    try {
      await a.query(`CREATE TRIGGER suppress_vault_attempt BEFORE INSERT ON vault_creations
        FOR EACH ROW EXECUTE FUNCTION suppress_vault_attempt()`);
      await assert.rejects(B.begin(begin(user)), ABORTED);
      assert.equal(await attempt(user.userId), undefined);
    } finally {
      await a.query('DROP TRIGGER IF EXISTS suppress_vault_attempt ON vault_creations');
      await a.query('DROP FUNCTION suppress_vault_attempt()');
    }
  });

  await step('lápida previa: oculta un vault, niega begin, guarda evidencia de assign y permite cancelar otro intento', async seed => {
    const assigned = await seed();
    const user = await seed();
    const cancelling = await seed();
    assert.deepEqual(await A.assign(assign({ ...assigned, attemptId: undefined })).then(result => result.status), 'assigned');
    for (const fixture of [user, cancelling]) assert.deepEqual(await A.begin(begin(fixture)), create);
    for (const fixture of [assigned, user, cancelling]) await tombstone(a, fixture.userId);
    assert.equal(await B.read(assigned.userId), null);
    await assert.rejects(B.begin(begin(user)), INVALID);
    const input = assign(user);
    await assert.rejects(B.assign(input), INVALID);
    assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: input.chatId });
    assert.equal((await a.query('SELECT 1 FROM vaults WHERE user_id = $1', [user.userId])).rowCount, 0);
    assert.equal(await B.cancel(cancelling), true);
  });

  for (const operation of ['begin', 'assign']) {
    await step(`lápida confirmada durante la espera del usuario: ${operation} vuelve a comprobarla`, async seed => {
      const user = await seed();
      const input = operation === 'assign' ? assign(user) : begin(user);
      if (operation === 'assign') assert.deepEqual(await A.begin(begin(user)), create);
      const [first, second] = await race(
        pause => holdUser(user, pause, client => tombstone(client, user.userId)),
        () => B[operation](input), /FOR NO KEY UPDATE/,
      );
      assert.ifError(first.error);
      assert.equal(second.error?.code, INVALID.code);
      assert.deepEqual(await attempt(user.userId), operation === 'assign'
        ? { attempt_id: user.attemptId, created_chat_id: input.chatId } : undefined);
      assert.equal((await a.query('SELECT 1 FROM vaults WHERE user_id = $1', [user.userId])).rowCount, 0);
    });
  }

  await step('lápida sin confirmar al ejecutar assign: límite E5, termina assigned y después read lo oculta', async seed => {
    const user = await seed();
    const input = assign({ ...user, attemptId: undefined });
    const client = await a.connect();
    try {
      await client.query('BEGIN');
      await tombstone(client, user.userId);
      assert.deepEqual(await B.assign(input), expectedVault(input));
      await client.query('COMMIT');
      assert.equal(await B.read(user.userId), null);
      assert.equal((await a.query('SELECT 1 FROM vaults WHERE user_id = $1', [user.userId])).rowCount, 1);
    } finally {
      try { await client.query('ROLLBACK'); } finally { client.release(); }
    }
  });

  await step('cancel propio, ajeno, repetido, tras assign y tras evidencia', async seed => {
    const user = await seed();
    const owner = await seed();
    const evidence = await seed();
    for (const fixture of [user, owner, evidence]) assert.deepEqual(await A.begin(begin(fixture)), create);
    assert.equal(await B.cancel({ ...user, attemptId: owner.attemptId }), false);
    assert.notEqual(await attempt(owner.userId), undefined);
    assert.equal(await B.cancel(user), true);
    assert.equal(await B.cancel(user), false);
    const input = assign({ ...owner, attemptId: undefined });
    assert.deepEqual(await A.assign(input), expectedVault(input));
    assert.equal(await B.cancel(owner), false);
    assert.equal(await attempt(owner.userId).then(row => row.created_chat_id), null);
    assert.deepEqual(await A.assign(assign(evidence, input.chatId)), conflict);
    assert.equal(await B.cancel(evidence), false);
    assert.equal(await attempt(evidence.userId).then(row => row.created_chat_id), input.chatId);
  });

  for (const method of ['begin', 'assign', 'cancel']) {
    for (const mode of ['applied', 'unapplied', 'active']) {
      await step(`${method}: COMMIT sin acuse ${mode}`, async seed => {
        const user = await seed();
        const input = method === 'begin' ? begin(user) : method === 'assign' ? assign(user) : user;
        if (method !== 'begin') assert.deepEqual(await A.begin(begin(user)), create);
        const fault = loseCommit(b, mode);
        const api = vaults(b, { txPool: fault.txPool, witnessTimeoutMs: 1500 });
        const action = observed(api[method](input));
        try {
          if (mode === 'active') assert.match(await waitForLock(a, b.options.application_name), /FOR NO KEY UPDATE/);
          const result = await action;
          if (mode === 'applied') {
            assert.deepEqual(result, { value: method === 'begin' ? create : method === 'assign' ? expectedVault(input) : true });
          } else {
            assert.equal(result.error?.code, UNKNOWN.code);
            if (mode === 'active') {
              const { rows } = await a.query(`SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE application_name = $1 AND state = 'idle in transaction'`, [b.options.application_name]);
              assert.equal(rows[0].n, 1);
            }
          }
          assert.equal(fault.connections(), 2);
        } finally {
          await action;
          await fault.close();
        }
        const applied = mode === 'applied';
        assert.deepEqual(await attempt(user.userId), (method === 'begin' && !applied) || (method === 'cancel' && applied)
          ? undefined : { attempt_id: user.attemptId, created_chat_id: method === 'assign' && applied ? input.chatId : null });
        assert.deepEqual(await A.read(user.userId), method === 'assign' && applied ? expectedVault(input).vault : null);
      });
    }
  }

  // R9: PostgreSQL confirma `begin` después de que su autor dejara de esperarlo. Nadie envió nada.
  for (const when of ['antes del reintento', 'durante la espera']) {
    await step(`begin confirmado tarde, ${when}: cancel espera el mismo bloqueo y no deja intento`, async seed => {
      const user = await seed();
      const fault = loseCommit(b, 'active');
      try {
        await assert.rejects(vaults(b, { txPool: fault.txPool, lockTimeoutMs: 300 }).begin(begin(user)), UNKNOWN);
        assert.equal(await attempt(user.userId), undefined, 'aún sin confirmar');
        if (when === 'antes del reintento') {
          await assert.rejects(vaults(b, { lockTimeoutMs: 300 }).cancel(user), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
          await fault.commit();
          assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: null });
          assert.equal(await B.cancel(user), true);
        } else {
          const cancelling = observed(B.cancel(user));
          assert.match(await waitForLock(a, b.options.application_name), /FOR NO KEY UPDATE/);
          await fault.commit();
          assert.deepEqual(await cancelling, { value: true });
        }
      } finally {
        await fault.close();
      }
      assert.equal(await attempt(user.userId), undefined);
      assert.deepEqual(await A.begin(begin({ ...user, attemptId: randomUUID() })), create);
    });
  }

  await step('cancel con el acuse perdido se puede repetir; nunca borra el intento nuevo de otro proceso', async seed => {
    const lost = await seed();
    assert.deepEqual(await A.begin(begin(lost)), create);
    await assert.rejects(vaults(b, { txPool: loseCommit(b, 'unapplied').txPool }).cancel(lost), UNKNOWN);
    assert.equal(await B.cancel(lost), true);

    const late = await seed();
    assert.deepEqual(await A.begin(begin(late)), create);
    const fault = loseCommit(b, 'active');
    try {
      await assert.rejects(vaults(b, { txPool: fault.txPool, lockTimeoutMs: 300 }).cancel(late), UNKNOWN);
      await fault.commit();
    } finally {
      await fault.close();
    }
    assert.equal(await B.cancel(late), false, 'ya se había borrado');
    assert.equal(await attempt(late.userId), undefined);

    // Otro proceso empieza de nuevo entre el COMMIT y el testigo.
    const raced = await seed();
    const attemptId = randomUUID();
    assert.deepEqual(await A.begin(begin(raced)), create);
    const { txPool } = loseCommit(b, 'applied', async () => {
      assert.deepEqual(await A.begin(begin({ ...raced, attemptId })), create);
    });
    await assert.rejects(vaults(b, { txPool }).cancel(raced), UNKNOWN);
    assert.equal(await B.cancel(raced), false);
    assert.deepEqual(await attempt(raced.userId), { attempt_id: attemptId, created_chat_id: null });
  });

  await step('R3: otro usuario libera el chat entre el INSERT y la lectura; repetir assign guarda vault y evidencia', async seed => {
    const other = await seed();
    const user = await seed();
    const input = assign(user);
    assert.deepEqual(await A.assign({ ...input, ...other, attemptId: undefined }).then(result => result.status), 'assigned');
    assert.deepEqual(await A.begin(begin(user)), create);
    let freed = false;
    const racing = vaults(b, { beforeQuery: async (_tx, sql) => {
      if (freed || !sql.includes(' AS other_owner')) return;
      freed = true;
      await a.query('DELETE FROM vaults WHERE user_id = $1', [other.userId]);
    } });
    await assert.rejects(racing.assign(input), ABORTED);
    assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: null }, 'la evidencia se revirtió');
    assert.deepEqual(await racing.assign(input), expectedVault(input));
    assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: input.chatId });
  });

  await step('R2/R3: el ciclo de vida recupera ambos casos con los plazos de producción y un solo envío', async seed => {
    const user = await seed();
    const account = { id: user.userId, username: 'lifecycle' };
    // E5 §4.3: la petición presenta la sesión viva del usuario; `begin` la admite antes de autorizar el envío.
    const admitted = { admission: begin(user).admission };
    const groupChat = chat();
    let sends = 0;
    let send = async () => {};
    // P10 (U1): el ciclo de vida recibe los vaults del puerto tal cual (server.js → createCloudStorage); ya no hay `flush`
    // ni envoltorio de session-authority. La duda del COMMIT llega como tal al ciclo y a la composición, que la deja
    // pendiente; la ruta la responde 503 SESSION_AUTHORITY_UNAVAILABLE (account-sensitive-http).
    const authority = api => api;
    const production = options => createIdentityVaults({
      pool: b, transactions: createIdentityTransactions({ pool: b }), creationOpen: true, ...options,
    });
    const lifecycle = api => createUserStorageLifecycle({
      validateStoredChatId: Number, masterStorageReady: () => true, storageGroupLimit: 450, vaults: authority(api),
      createPrivateUserStorageGroup: createMasterDouble({
        async send() { sends += 1; await send(); return { botApiChatId: Number(groupChat) }; },
      }),
      logger: { warn() {} },
    });

    // `begin` queda sin acuse, con su transacción abierta. El primer `cancel` no obtiene el bloqueo. Después se confirma.
    const fault = loseCommit(b, 'active');
    const cancels = [];
    const orphaned = production({ transactions: createIdentityTransactions({ pool: fault.txPool }) });
    try {
      await assert.rejects(lifecycle({ ...production(), begin: orphaned.begin, async cancel(input) {
        const result = await observed(production().cancel(input));
        cancels.push(result.error?.code ?? result.value);
        if (cancels.length === 1) await fault.commit();
        if (result.error) throw result.error;
        return result.value;
      } }).ensureAssigned(account, admitted), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
    } finally {
      await fault.close();
    }
    assert.deepEqual(cancels, ['SESSION_AUTHORITY_UNAVAILABLE', true]);
    assert.equal(sends, 0);
    assert.equal(await attempt(user.userId), undefined);

    // Con el grupo creado, otra transacción bloquea al usuario más que `lock_timeout`. `assign` se repite.
    const blocker = await a.connect();
    const assigns = [];
    send = async () => {
      await blocker.query('BEGIN');
      await blocker.query(userLock, [user.userId]);
    };
    try {
      const vault = await lifecycle({ ...production(), async assign(input) {
        assigns.push(input);
        const result = await observed(production().assign(input));
        if (assigns.length === 1) await blocker.query('COMMIT');
        if (result.error) throw result.error;
        return result.value;
      } }).ensureAssigned(account, admitted);
      assert.equal(vault.telegram_chat_id, groupChat);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    }
    assert.equal(assigns.length, 2);
    assert.deepEqual(assigns[0], assigns[1]);
    assert.equal(sends, 1);
    assert.equal(await attempt(user.userId).then(row => row.created_chat_id), groupChat);
  });

  await step('acuse aplicado de assign con conflicto o lápida: se acredita la evidencia antes de responder', async seed => {
    const owner = await seed();
    const conflicting = await seed();
    const deleted = await seed();
    const existing = assign({ ...owner, attemptId: undefined });
    assert.deepEqual(await A.assign(existing), expectedVault(existing));
    for (const user of [conflicting, deleted]) assert.deepEqual(await A.begin(begin(user)), create);
    await tombstone(a, deleted.userId);
    for (const user of [conflicting, deleted]) {
      const fault = loseCommit(b, 'applied');
      const input = assign(user, existing.chatId);
      const action = vaults(b, { txPool: fault.txPool }).assign(input);
      if (user === deleted) await assert.rejects(action, INVALID);
      else assert.deepEqual(await action, conflict);
      assert.equal(fault.connections(), 2);
      assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: input.chatId });
      assert.equal((await a.query('SELECT 1 FROM vaults WHERE user_id = $1', [user.userId])).rowCount, 0);
    }
  });

  await step('acuse aplicado pero testigo cambiado: rechaza UUID, chat, conflicto y cancel que ya no se pueden acreditar', async seed => {
    for (const method of ['begin', 'assign-chat', 'assign-conflict', 'cancel']) {
      const user = await seed();
      const input = method === 'begin' ? begin(user) : method === 'cancel' ? user : assign(user);
      if (method !== 'begin') assert.deepEqual(await A.begin(begin(user)), create);
      const other = method === 'assign-conflict' ? await seed() : null;
      if (other) await A.assign(assign({ ...other, attemptId: undefined }, input.chatId));
      const fault = loseCommit(b, 'applied', async () => {
        if (method === 'begin') await a.query('UPDATE vault_creations SET attempt_id = $2 WHERE user_id = $1',
          [user.userId, randomUUID()]);
        if (method === 'assign-chat') await a.query('UPDATE vault_creations SET created_chat_id = $2 WHERE user_id = $1',
          [user.userId, chat()]);
        if (method === 'assign-conflict') await a.query('DELETE FROM vaults WHERE user_id = $1', [other.userId]);
        if (method === 'cancel') await a.query('INSERT INTO vault_creations (user_id, attempt_id) VALUES ($1, $2)',
          [user.userId, user.attemptId]);
      });
      const api = vaults(b, { txPool: fault.txPool });
      await assert.rejects(api[method.startsWith('assign') ? 'assign' : method](input), UNKNOWN);
      assert.equal(fault.connections(), 2);
    }
  });

  await step('deadlock real antes de COMMIT: revierte, reintenta y conserva un solo intento', async seed => {
    const user = await seed();
    const key = randomUUID();
    const blocker = await a.connect();
    const holdsUser = gate();
    const cycle = gate();
    const ids = [];
    let action;
    let waiting;
    try {
      await blocker.query('BEGIN');
      await blocker.query("SET LOCAL deadlock_timeout = '5s'");
      await blocker.query(advisory, [key]);
      action = observed(vaults(b, { beforeQuery: async (tx, sql) => {
        if (!sql.includes('pg_advisory_xact_lock')) return;
        ids.push(tx.commandId);
        if (ids.length === 1) { holdsUser.open(); await cycle.wait; }
        await tx.query("SELECT set_config('deadlock_timeout', '100ms', true)");
        await tx.query(advisory, [key]);
      } }).begin(begin(user)));
      await Promise.race([holdsUser.wait, action.then(() => assert.fail('begin no llegó a la barrera'))]);
      waiting = observed(blocker.query(userLock, [user.userId]));
      assert.match(await waitForLock(b, a.options.application_name), /FOR NO KEY UPDATE/);
      cycle.open();
      assert.ifError((await waiting).error);
      await blocker.query('COMMIT');
      assert.deepEqual(await action, { value: create });
      assert.equal(new Set(ids).size, 2);
      assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: null });
    } finally {
      cycle.open();
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      await Promise.all([action, waiting]);
    }
  });

  await step('borrar la fila de usuario no borra el intento; sin fila que bloquear, cancel falla cerrado', async (seed, { userIds, orphanIds }) => {
    const user = await seed();
    assert.deepEqual(await A.begin(begin(user)), create);
    assert.equal((await a.query('DELETE FROM users WHERE id = $1', [user.userId])).rowCount, 1);
    userIds.delete(user.userId);
    orphanIds.add(user.userId);
    assert.deepEqual(await attempt(user.userId), { attempt_id: user.attemptId, created_chat_id: null });
    await assert.rejects(B.cancel(user), INVALID);
  });

  // This fixture activates the scratch database and writes append-only audit, so run it last.
  await step('rebind-chat gana entre el bloqueo del usuario y el INSERT de una adopción antigua', async seed => {
    const user = await seed();
    const original = assign({ ...user, attemptId: undefined });
    const newChat = chat();
    const vaultId = deterministicId('vlt', user.userId, original.chatId);
    await a.query(`INSERT INTO catalog_native_activation
      (environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
      VALUES ('vault-lab', 'vault-run', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, ['a'.repeat(64)]);
    const fresh = await A.assign({ ...original, createdAt: undefined });
    assert.equal(fresh.status, 'assigned');
    const { rows } = await a.query(`SELECT catalog_native_eligible, index_bootstrap_pending,
      created_at = date_trunc('milliseconds', created_at) AS millisecond_precision
      FROM vaults WHERE id = $1`, [vaultId]);
    assert.deepEqual(rows, [{ catalog_native_eligible: true, index_bootstrap_pending: true, millisecond_precision: true }]);
    const manifestPath = join(tmpdir(), `vault-rebind-${randomUUID()}.json`);
    await writeFile(manifestPath, JSON.stringify({
      environment_id: 'vault-lab', user_id: user.userId, vault_id: vaultId,
      from_chat_id: original.chatId, to_chat_id: newChat, approval_ref: 'vault-lab-test',
    }), { flag: 'wx' });
    try {
      const cli = createNativeCli({ pool: a });
      const adopted = await vaults(b, { beforeQuery: async (_tx, sql) => {
        if (!sql.startsWith('INSERT INTO vaults')) return;
        const { exitCode, result } = await cli.run(['rebind-chat', '--manifest', manifestPath, '--apply']);
        assert.equal(exitCode, 0);
        assert.equal(result.outcome, 'REBOUND');
      } }).assign(original);
      assert.deepEqual(adopted, conflict);
      assert.deepEqual(await A.read(user.userId), { ...fresh.vault, telegram_chat_id: newChat });
      assert.equal((await a.query('SELECT to_chat_id FROM catalog_vault_rebind_audit WHERE vault_id = $1', [vaultId])).rows[0]?.to_chat_id,
        newChat);
    } finally {
      await unlink(manifestPath);
    }
  });
});
