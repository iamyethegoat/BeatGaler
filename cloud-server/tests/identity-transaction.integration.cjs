'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const net = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { applyMigrations, listMigrations } = require('../postgres-migrations');
const { createIdentityTransactions, requireRowCount, userWitness } = require('../identity-transaction');

const UNKNOWN = { code: 'IDENTITY_COMMIT_INDETERMINATE' };
const HOST = '127.0.0.1';

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { open, wait };
}

function setupPool(url, max = 4) {
  const pool = new Pool({ connectionString: url, ssl: false, max, connectionTimeoutMillis: 3000 });
  pool.on('error', () => {});
  const { run } = createIdentityTransactions({ pool });
  return { pool, run };
}

// PostgreSQL v3: startup has a length only; all subsequent frames have type and length.
function frames(consume, startup = false) {
  let buffered = Buffer.alloc(0);
  return chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= (startup ? 4 : 5)) {
      const offset = startup ? 0 : 1;
      const size = buffered.readUInt32BE(offset) + offset;
      if (buffered.length < size) return;
      const packet = buffered.subarray(0, size);
      buffered = buffered.subarray(size);
      consume(startup ? null : String.fromCharCode(packet[0]), packet);
      startup = false;
    }
  };
}

async function withCommitFault(url, mode, exercise, afterApplied) {
  const target = new URL(url);
  const upstream = { host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port || 5432) };
  const sockets = new Set();
  const observed = { hits: 0, applied: false, cutAt: 0, error: null };
  const server = net.createServer(front => {
    const back = net.connect(upstream);
    let cut = false;
    for (const socket of [front, back]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
    }
    const fromClient = frames((type, packet) => {
      const commit = type === 'Q' && packet.subarray(5, -1).toString() === 'COMMIT';
      if (commit && observed.hits === 0) {
        observed.hits++;
        observed.cutAt = performance.now();
        cut = true;
        if (mode === 'applied') back.write(packet);
        else front.destroy();
        if (mode === 'dropped') back.destroy();
      } else if (!cut) {
        back.write(packet);
      }
    }, true);
    const fromServer = frames((type, packet) => {
      if (!cut) front.write(packet);
      else if (mode === 'applied') {
        if (type === 'C' && packet.subarray(5, -1).toString() === 'COMMIT') observed.applied = true;
        if (type === 'Z') {
          Promise.resolve().then(() => afterApplied?.()).catch(error => { observed.error = error; })
            .finally(() => front.destroy());
        }
      }
    });
    front.on('data', chunk => {
      // Force fragmentation at the parser boundary even when TCP coalesces writes.
      for (let offset = 0; offset < chunk.length; offset += 7) fromClient(chunk.subarray(offset, offset + 7));
    });
    back.on('data', fromServer);
    front.on('close', () => { if (!cut || mode !== 'orphan') back.destroy(); });
    back.on('close', () => { if (!cut || mode === 'applied') front.destroy(); });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    const listen = () => server.listen(0, HOST, () => {
      if ([5432, 5433, 5434, 6432, upstream.port].includes(server.address().port)) server.close(listen);
      else resolve();
    });
    listen();
  });
  const local = new URL(url);
  local.hostname = HOST;
  local.port = server.address().port;
  local.search = '';
  const { pool, run } = setupPool(local.href, 1);
  try {
    await exercise(run, observed);
    assert.ifError(observed.error);
    assert.equal(observed.hits, 1);
    assert.equal(observed.applied, mode === 'applied');
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all([pool.end(), new Promise(resolve => server.close(resolve))]);
  }
}

const lockUser = (tx, id) => userWitness(id).lock(tx);
const lockKey = (tx, key) => tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
const stamp = async (tx, id) => requireRowCount(await tx.query(
  'UPDATE users SET identity_command_id = $2 WHERE id = $1', [id, tx.commandId],
), 1);
const readId = async (pool, id) => (await pool.query('SELECT identity_command_id FROM users WHERE id = $1', [id])).rows[0]?.identity_command_id;
const pidOf = async tx => (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

async function waitUntilBlocked(pool, pid) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if ((await pool.query('SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked', [pid])).rows[0].blocked) return;
    await sleep(10);
  }
  assert.fail('La segunda transacción no llegó a esperar el bloqueo.');
}

test('ejecutor de identidad con PostgreSQL efímero verificado por el runner', { timeout: 60_000 }, async t => {
  const { url } = runnerDatabase();
  const { pool, run } = setupPool(url);
  t.after(() => pool.end());

  await t.test('upgrade 0044 deja usuarios previos con testigo UUID nulo, sin default y conserva sus datos', async () => {
    const migrations = listMigrations();
    await applyMigrations(pool, migrations.filter(migration => migration.version < '0044'));
    await pool.query("INSERT INTO users (id, email) VALUES ('legacy', 'legacy@example.test')");
    assert.deepEqual((await applyMigrations(pool)).applied, ['0044', '0045', '0046', '0047', '0048', '0049', '0050', '0051', '0052', '0053', '0054', '0055', '0080', '0081', '0082', '0083']);
    assert.deepEqual((await applyMigrations(pool)).applied, []);
    const { rows } = await pool.query(`SELECT email, identity_command_id, pg_typeof(identity_command_id)::text AS type
      FROM users WHERE id = 'legacy'`);
    assert.deepEqual(rows, [{ email: 'legacy@example.test', identity_command_id: null, type: 'uuid' }]);
    const { rows: column } = await pool.query(`SELECT column_default, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'identity_command_id'`);
    assert.deepEqual(column, [{ column_default: null, is_nullable: 'YES' }]);
    await pool.query("INSERT INTO users (id) VALUES ('a'), ('b'), ('orphan'), ('dropped'), ('replaced'), ('slow-a'), ('fast-b')");
    assert.equal(await readId(pool, 'a'), null);
  });

  await t.test('acuse perdido aplicado: la fila ancla acredita el COMMIT de dos usuarios', () => withCommitFault(url, 'applied', async via => {
    const id = await via(async tx => {
      assert.equal(await lockUser(tx, 'a'), true);
      assert.equal(await lockUser(tx, 'b'), true);
      await stamp(tx, 'a');
      await stamp(tx, 'b');
      return tx.commandId;
    }, { witness: userWitness('a') });
    assert.equal(await readId(pool, 'a'), id);
    assert.equal(await readId(pool, 'b'), id);
  }));

  await t.test('COMMIT no reenviado: el acuse perdido deja el testigo nulo', () => withCommitFault(url, 'dropped', async via => {
    await assert.rejects(via(async tx => {
      assert.equal(await lockUser(tx, 'dropped'), true);
      await stamp(tx, 'dropped');
    }, { witness: userWitness('dropped') }), UNKNOWN);
    assert.equal(await readId(pool, 'dropped'), null);
  }));

  await t.test('una restricción diferida real rechaza definitivamente COMMIT y revierte el testigo', async () => {
    await pool.query('CREATE TABLE identity_tx_deferred (n int UNIQUE DEFERRABLE INITIALLY DEFERRED)');
    await assert.rejects(run(async tx => {
      await stamp(tx, 'legacy');
      await tx.query('INSERT INTO identity_tx_deferred VALUES (1), (1)');
    }, { witness: userWitness('legacy') }), {
      code: 'IDENTITY_TX_ABORTED', sqlState: '23505', constraint: 'identity_tx_deferred_n_key',
    });
    assert.equal(await readId(pool, 'legacy'), null);
  });

  await t.test('huérfana: el testigo queda bloqueado y no confirma; PG libera el bloqueo por idle timeout', t => withCommitFault(url, 'orphan', async (via, observed) => {
    const row = userWitness('orphan');
    let lockError;
    await assert.rejects(via(async tx => {
      assert.equal(await row.lock(tx), true);
      await stamp(tx, 'orphan');
    }, {
      idleTimeoutMs: 2500, lockTimeoutMs: 120, witnessTimeoutMs: 1500,
      witness: { ...row, lock: async tx => {
        try { return await row.lock(tx); } catch (error) { lockError = error.code; throw error; }
      } },
    }), UNKNOWN);
    assert.equal(lockError, '55P03');
    await run(async tx => {
      assert.equal(await row.lock(tx), true);
      assert.equal(await row.read(tx), null);
    }, { lockTimeoutMs: 4000 });
    t.diagnostic(`Bloqueo huérfano liberado tras ${Math.round(performance.now() - observed.cutAt)} ms`);
  }));

  await t.test('INSERT concurrente: mismo ID de usuario y clave natural, distinto ID de comando', () => withCommitFault(url, 'dropped', async via => {
    const locked = gate();
    const contender = gate();
    const release = gate();
    const row = userWitness('new-user');
    const naturalKey = 'email:new-user@example.test';
    const lock = async tx => { await lockKey(tx, naturalKey); return true; };
    const witness = { lock, read: row.read };
    async function insert(tx) {
      requireRowCount(await tx.query('INSERT INTO users(id, email, identity_command_id) VALUES ($1, $2, $3)',
        ['new-user', 'new-user@example.test', tx.commandId]), 1);
      return tx.commandId;
    }
    const first = via(async tx => {
      await lock(tx);
      const id = await insert(tx);
      locked.open();
      await release.wait;
      return id;
    }, { witness });
    const indeterminate = assert.rejects(first, UNKNOWN);
    await Promise.race([locked.wait, first]);
    const second = run(async tx => {
      contender.open(await pidOf(tx));
      await lock(tx);
      return insert(tx);
    }, { lockTimeoutMs: 3000 });
    try {
      await waitUntilBlocked(pool, await Promise.race([contender.wait, second]));
    } finally {
      release.open();
      await Promise.all([indeterminate, second]);
    }
    assert.equal(await readId(pool, 'new-user'), await second);
  }));

  await t.test('un COMMIT aplicado cuyo ID fue sustituido sigue indeterminado', async () => {
    let laterId;
    await withCommitFault(url, 'applied', async via => {
      await assert.rejects(via(async tx => {
        assert.equal(await lockUser(tx, 'replaced'), true);
        await stamp(tx, 'replaced');
      }, { witness: userWitness('replaced') }), UNKNOWN);
      assert.ok(laterId);
      assert.equal(await readId(pool, 'replaced'), laterId);
    }, async () => {
      laterId = await run(async tx => {
        assert.equal(await lockUser(tx, 'replaced'), true);
        await stamp(tx, 'replaced');
        return tx.commandId;
      });
    });
  });

  await t.test('deadlock real: un intento se revierte, cambia el UUID y ambos comandos terminan', async () => {
    const locks = [gate(), gate()];
    const ids = [[], []];
    const commands = [['a', 'b'], ['b', 'a']];
    const results = await Promise.all(commands.map(([first, second], index) => run(async tx => {
      ids[index].push(tx.commandId);
      assert.equal(await lockUser(tx, first), true);
      if (ids[index].length === 1) {
        locks[index].open();
        await locks[1 - index].wait;
      }
      assert.equal(await lockUser(tx, second), true);
      await stamp(tx, first);
      return tx.commandId;
    }, { timeoutMs: 12_000, lockTimeoutMs: 7000, statementTimeoutMs: 8000 })));
    assert.deepEqual(ids.map(list => list.length).sort(), [1, 2]);
    assert.equal(new Set(ids.flat()).size, 3);
    assert.deepEqual(await Promise.all(['a', 'b'].map(id => readId(pool, id))), results);
  });

  await t.test('lock_timeout y statement_timeout reales, locales incluso al devolver el mismo backend', async () => {
    const serial = setupPool(url, 1);
    const blocker = await pool.connect();
    try {
      const settings = () => serial.pool.query(`SELECT pg_backend_pid() AS pid,
        current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement,
        current_setting('idle_in_transaction_session_timeout') AS idle`).then(result => result.rows[0]);
      const before = await settings();
      await blocker.query('BEGIN');
      await blocker.query("SELECT id FROM users WHERE id = 'a' FOR NO KEY UPDATE");
      await assert.rejects(serial.run(tx => lockUser(tx, 'a'), { lockTimeoutMs: 100 }), { code: '55P03' });
      assert.deepEqual(await settings(), before);
      await assert.rejects(serial.run(tx => tx.query('SELECT pg_sleep(1)'), { statementTimeoutMs: 100 }), { code: '57014' });
      assert.deepEqual(await settings(), before);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); await serial.pool.end(); }
    }
  });

  await t.test('plazo de A durante pg_sleep descarta el backend y COMMIT de B no confirma A', async () => {
    const serial = setupPool(url, 1);
    try {
      let aPid;
      await assert.rejects(serial.run(async tx => {
        aPid = await pidOf(tx);
        await stamp(tx, 'slow-a');
        await tx.query('SELECT pg_sleep(1.5)');
      }, { timeoutMs: 450 }), { code: 'IDENTITY_TX_TIMEOUT' });
      assert.ok(aPid);
      const bId = await serial.run(async tx => {
        assert.notEqual(await pidOf(tx), aPid);
        await stamp(tx, 'fast-b');
        return tx.commandId;
      });
      assert.equal(await readId(pool, 'fast-b'), bId);
      assert.equal(await serial.run(async tx => {
        assert.equal(await lockUser(tx, 'slow-a'), true);
        return userWitness('slow-a').read(tx);
      }, { lockTimeoutMs: 3000 }), null);
    } finally {
      await serial.pool.end();
    }
  });

  await t.test('la FK de una hija progresa con FOR NO KEY UPDATE; FOR UPDATE sí la bloquea', async () => {
    await pool.query('CREATE TABLE identity_tx_child (id uuid PRIMARY KEY, user_id text REFERENCES users(id))');
    const blocker = await pool.connect();
    async function insert(tx) {
      return requireRowCount(await tx.query('INSERT INTO identity_tx_child VALUES ($1, $2)', [randomUUID(), 'a']), 1);
    }
    try {
      await blocker.query('BEGIN');
      await blocker.query("SELECT id FROM users WHERE id = 'a' FOR NO KEY UPDATE");
      await run(insert, { lockTimeoutMs: 120 });
      await blocker.query("SELECT id FROM users WHERE id = 'a' FOR UPDATE");
      await assert.rejects(run(insert, { lockTimeoutMs: 120 }), { code: '55P03' });
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM identity_tx_child')).rows[0].n, 1);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    }
  });
});
