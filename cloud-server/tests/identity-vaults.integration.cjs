'use strict';

// Ola 2: el vault de una cuenta es solo el ancla de su biblioteca. Crearlo es un comando SQL (identity-vaults.create) sin
// chat privado, sin intento en vault_creations y sin clave de capacidad. PostgreSQL efímero verificado por el runner.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { createIdentityTransactions } = require('../identity-transaction');
const { createIdentityVaults } = require('../identity-vaults');
const { deterministicId } = require('../identity-primitives');
const { applyMigrations, listMigrations } = require('../postgres-migrations');

const UNKNOWN = { code: 'IDENTITY_COMMIT_INDETERMINATE' };
const INVALID = { code: 'SESSION_INVALID' };
const userLock = 'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE';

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

function vaults(pool, { txPool = pool, beforeCommit, ...timeouts } = {}) {
  const executor = createIdentityTransactions({ pool: txPool });
  return createIdentityVaults({ pool, transactions: {
    run(work, options) {
      return executor.run(async tx => {
        const result = await work(tx);
        await beforeCommit?.();
        return result;
      }, { ...options, lockTimeoutMs: 4000, idleTimeoutMs: 8000, timeoutMs: 9000, ...timeouts });
    },
  } });
}

// The first real backend can commit or roll back on disposal after its acknowledgement is lost.
function loseCommit(pool, mode) {
  let connections = 0;
  return {
    async connect() {
      const client = await pool.connect();
      if (++connections !== 1) return client;
      return {
        on: client.on.bind(client),
        removeListener: client.removeListener.bind(client),
        release: error => client.release(error),
        async query(sql) {
          if (sql !== 'COMMIT') return client.query(sql);
          if (mode === 'applied') assert.equal((await client.query(sql)).command, 'COMMIT');
          throw Object.assign(new Error('acuse simulado perdido'), { code: 'ECONNRESET' });
        },
      };
    },
  };
}

test('vault de una cuenta con PostgreSQL efímero verificado por el runner', { timeout: 120_000 }, async t => {
  const { url } = runnerDatabase();
  const [a, b] = ['a', 'b'].map(side => new Pool({
    connectionString: url, ssl: false, max: 4, connectionTimeoutMillis: 3000,
    application_name: `identity_vaults_${side}_${randomUUID()}`,
  }));
  for (const pool of [a, b]) pool.on('error', () => {});
  t.after(() => Promise.all([a.end(), b.end()]));
  const A = vaults(a);
  const B = vaults(b);
  const tombstone = (db, userId) => db.query(
    "INSERT INTO account_tombstones(user_id, source, deleted_at) VALUES ($1, 'ACCOUNT_DELETE', now())", [userId],
  );
  // E5 §4.3: create exige una admisión cerrada; cada usuario sembrado tiene una sesión viva con este hash.
  const sessionHashOf = userId => createHash('sha256').update(`session:${userId}`).digest('hex');
  const input = userId => ({ userId, admission: { kind: 'account', proof: { sessionHash: sessionHashOf(userId) } } });
  const row = async userId => (await a.query(`SELECT id, telegram_chat_id, title, index_bootstrap_pending
    FROM vaults WHERE user_id = $1`, [userId])).rows;
  const creations = async userId => (await a.query('SELECT 1 FROM vault_creations WHERE user_id = $1', [userId])).rowCount;

  await t.test('0046 sigue siendo aditiva y la tabla vault_creations queda solo como historial', async () => {
    await applyMigrations(a, listMigrations().filter(migration => migration.version < '0046'));
    const userId = 'legacy-vault-permissions';
    try {
      await a.query('INSERT INTO users (id) VALUES ($1)', [userId]);
      await a.query("INSERT INTO vaults (id, user_id, telegram_chat_id) VALUES ($1, $1, '-1001000000001')", [userId]);
      const original = await A.read(userId);
      assert.deepEqual(original && { id: original.id, title: original.title }, { id: userId, title: null });
      assert.deepEqual((await applyMigrations(a)).applied, ['0046', '0047', '0048', '0049', '0050', '0051', '0052', '0053', '0054', '0055', '0080', '0081', '0082', '0083']);
      assert.deepEqual((await applyMigrations(a)).applied, []);
      assert.deepEqual(await A.read(userId), original);
      assert.equal((await a.query('SELECT 1 FROM vault_creations')).rowCount, 0);
    } finally {
      assert.equal((await a.query('DELETE FROM users WHERE id = $1', [userId])).rowCount, 1);
    }
  });

  async function step(name, exercise) {
    await t.test(name, async () => {
      const userIds = new Set();
      async function seed() {
        const userId = `vault-test-${randomUUID()}`;
        await a.query('INSERT INTO users(id) VALUES ($1)', [userId]);
        await a.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
          VALUES ($1, $2, now(), now() + interval '1 hour')`, [sessionHashOf(userId), userId]);
        userIds.add(userId);
        return userId;
      }
      try {
        await exercise(seed);
        for (const pool of [a, b]) {
          assert.equal(pool.totalCount - pool.idleCount, 0);
          assert.equal(pool.waitingCount, 0);
        }
      } finally {
        await a.query('DELETE FROM account_tombstones WHERE user_id = ANY($1)', [[...userIds]]);
        assert.equal((await a.query('DELETE FROM users WHERE id = ANY($1)', [[...userIds]])).rowCount, userIds.size);
      }
    });
  }

  await step('create sin vault: un solo comando crea el ancla sin chat; repetir devuelve el mismo; nada en vault_creations ni en chats', async seed => {
    const userId = await seed();
    assert.equal(await A.read(userId), null);
    const created = await A.create(input(userId));
    assert.equal(created.id, deterministicId('vlt', userId));
    assert.equal(created.title, null);
    assert.ok(created.created_at instanceof Date);
    assert.deepEqual(await row(userId), [{ id: created.id, telegram_chat_id: null, title: null, index_bootstrap_pending: true }]);
    assert.deepEqual(await B.create(input(userId)), created);
    assert.deepEqual(await B.read(userId), created);
    assert.equal(await creations(userId), 0);
    assert.equal((await a.query('SELECT 1 FROM catalog_library_chats WHERE user_id = $1', [userId])).rowCount, 0);
  });

  await step('un vault anterior a la Ola 2, con su chat, se devuelve sin cambios', async seed => {
    const userId = await seed();
    await a.query("INSERT INTO vaults (id, user_id, telegram_chat_id, title) VALUES ($1, $2, '-1001000000002', 'Vault')",
      [`vlt_legacy_${userId}`, userId]);
    const before = await row(userId);
    const vault = await A.create(input(userId));
    assert.equal(vault.id, `vlt_legacy_${userId}`);
    assert.equal(vault.title, 'Vault');
    assert.deepEqual(await row(userId), before);
  });

  await step('dos create del mismo usuario a la vez: el segundo espera al usuario y devuelve el vault del primero', async seed => {
    const userId = await seed();
    const ready = gate();
    const release = gate();
    const first = observed(vaults(a, { beforeCommit: async () => { ready.open(); await release.wait; } }).create(input(userId)));
    let second;
    try {
      await Promise.race([ready.wait, first.then(() => assert.fail('el primer create terminó antes de la barrera'))]);
      second = observed(B.create(input(userId)));
      assert.match(await waitForLock(a, b.options.application_name), /FOR NO KEY UPDATE/);
    } finally {
      release.open();
    }
    const [one, two] = await Promise.all([first, second]);
    assert.ifError(one.error);
    assert.ifError(two.error);
    assert.deepEqual(two.value, one.value);
    assert.equal((await row(userId)).length, 1);
  });

  await step('usuarios distintos no se esperan: sin clave de capacidad, cada uno crea el suyo', async seed => {
    const userIds = await Promise.all(Array.from({ length: 6 }, () => seed()));
    const holder = await a.connect();
    try {
      // Una clave (2,0) tomada por otro ya no detiene a nadie: crear un vault no cuenta nada.
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(2, 0)');
      const created = await Promise.all(userIds.map((userId, i) => (i % 2 ? A : B).create(input(userId))));
      assert.deepEqual(created.map(vault => vault.id), userIds.map(userId => deterministicId('vlt', userId)));
    } finally {
      try { await holder.query('ROLLBACK'); } finally { holder.release(); }
    }
  });

  await step('sin admisión válida, con la sesión revocada o con lápida no se crea nada', async seed => {
    const revoked = await seed();
    await a.query('DELETE FROM auth_sessions WHERE user_id = $1', [revoked]);
    await assert.rejects(A.create(input(revoked)), INVALID);
    await assert.rejects(A.create({ userId: revoked, admission: null }), { code: 'IDENTITY_INPUT_INVALID' });
    assert.deepEqual(await row(revoked), []);

    const buried = await seed();
    await tombstone(a, buried);
    await assert.rejects(A.create(input(buried)), INVALID);
    assert.deepEqual(await row(buried), []);

    const hidden = await seed();
    const vault = await A.create(input(hidden));
    await tombstone(a, hidden);
    assert.equal(await A.read(hidden), null, 'una lápida oculta el vault');
    await assert.rejects(A.create(input(hidden)), INVALID);
    assert.deepEqual((await row(hidden)).map(r => r.id), [vault.id], 'la lápida no borra ni duplica');
  });

  await step('acuse perdido: aplicado, el testigo confirma el vault; sin aplicar, resultado incierto y nada guardado', async seed => {
    const applied = await seed();
    const vault = await vaults(b, { txPool: loseCommit(b, 'applied') }).create(input(applied));
    assert.equal(vault.id, deterministicId('vlt', applied));
    assert.equal((await row(applied)).length, 1);

    const lost = await seed();
    await assert.rejects(vaults(b, { txPool: loseCommit(b, 'unapplied') }).create(input(lost)), UNKNOWN);
    assert.deepEqual(await row(lost), []);
    assert.equal((await B.create(input(lost))).id, deterministicId('vlt', lost), 'repetir crea el vault');
  });

  await step('un usuario bloqueado por otro comando: create espera su turno y no crea dos', async seed => {
    const userId = await seed();
    const blocker = await a.connect();
    let action;
    try {
      await blocker.query('BEGIN');
      await blocker.query(userLock, [userId]);
      action = observed(B.create(input(userId)));
      assert.match(await waitForLock(a, b.options.application_name), /FOR NO KEY UPDATE/);
      await blocker.query("INSERT INTO vaults (id, user_id) VALUES ($1, $2)", [`vlt_other_${userId}`, userId]);
      await blocker.query('COMMIT');
      const { value, error } = await action;
      assert.ifError(error);
      assert.equal(value.id, `vlt_other_${userId}`, 've el vault confirmado por el otro comando');
      assert.equal((await row(userId)).length, 1);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      await action;
    }
  });
});
