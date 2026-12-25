'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { DatabaseError } = require('pg');
const { createIdentityTransactions, requireRowCount, userWitness } = require('../identity-transaction');

const BEGIN = 'BEGIN ISOLATION LEVEL READ COMMITTED';
const UNCERTAIN = { code: 'IDENTITY_COMMIT_INDETERMINATE' };
const TIMEOUT = { code: 'IDENTITY_TX_TIMEOUT' };
const ABORTED = { code: 'IDENTITY_TX_ABORTED' };

function sqlError(code, fields) {
  return Object.assign(new DatabaseError('Detalle interno', 0, 'error'), { severity: 'ERROR', code, ...fields });
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(...plans) {
  const events = [];
  const client = index => Object.assign(new EventEmitter(), {
    query(sql) {
      assert.equal(held, 1);
      const text = sql.text ?? sql;
      const operation = text.includes('set_config') ? 'set locals' : text;
      events.push([index, operation, sql.values]);
      const answer = plans[index]?.queries?.[operation];
      return Promise.resolve(answer ? answer(sql, this) : { command: text.split(' ')[0], rows: [], rowCount: 0 });
    },
    release(error) {
      assert.equal(held--, 1);
      events.push([index, error ? 'destroy' : 'release']);
    },
  });
  let next = 0;
  let held = 0;
  const pool = {
    async connect() {
      const index = next++;
      events.push([index, 'connect']);
      assert.equal(held, 0, 'el cliente anterior debe haberse soltado');
      await plans[index]?.connect?.();
      held++;
      return client(index);
    },
  };
  return {
    events, run: createIdentityTransactions({ pool }).run,
    operations: index => events.filter(event => event[0] === index).map(([, operation]) => operation),
    count: operation => events.filter(([, name]) => name === operation).length,
    get held() { return held; },
  };
}

test('BEGIN y timeouts locales parametrizados preceden el trabajo; el resultado espera COMMIT', async () => {
  const entered = deferred();
  const commit = deferred();
  const db = fixture({ queries: { COMMIT: () => { entered.resolve(); return commit.promise; } } });
  let settled = false;
  const result = db.run(async tx => {
    assert.deepEqual(Object.keys(tx).sort(), ['commandId', 'query']);
    assert.match(tx.commandId, /^[\da-f-]{36}$/);
    await tx.query('SELECT $1', ['fixture']);
    return 'resultado';
  }, { lockTimeoutMs: 200, statementTimeoutMs: 300, idleTimeoutMs: 400 }).finally(() => { settled = true; });
  await entered.promise;
  assert.equal(settled, false);
  assert.deepEqual(db.events.slice(0, 4), [
    [0, 'connect'], [0, BEGIN, undefined], [0, 'set locals', ['200ms', '300ms', '400ms']],
    [0, 'SELECT $1', ['fixture']],
  ]);
  commit.resolve({ command: 'COMMIT' });
  assert.equal(await result, 'resultado');
  assert.equal(db.events.at(-1)[1], 'release');
});

test('adquisición tardía se devuelve intacta y trabajo no empieza', async () => {
  const wait = deferred();
  const db = fixture({ connect: () => wait.promise });
  await assert.rejects(db.run(assert.fail, { timeoutMs: 30 }), TIMEOUT);
  assert.deepEqual(db.operations(0), ['connect']);
  wait.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(db.operations(0), ['connect', 'release']);
  assert.equal(db.held, 0);
});

test('adquisición rechazada conserva causa y sanea el mensaje', async () => {
  const cause = new Error('detalle que puede contener datos');
  const db = fixture({ connect: () => { throw cause; } });
  await assert.rejects(db.run(assert.fail), { code: 'IDENTITY_TX_UNAVAILABLE', message: 'IDENTITY_TX_UNAVAILABLE', cause });
});

for (const code of ['40P01', '40001']) {
  test(`reintenta ${code} antes de COMMIT con rollback confirmado e ID distinto`, async () => {
    const db = fixture({ queries: { 'UPDATE users': () => { throw sqlError(code); } } });
    const ids = [];
    assert.equal(await db.run(async tx => {
      ids.push(tx.commandId);
      await tx.query('UPDATE users');
      return tx.commandId;
    }), ids[1]);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual(db.operations(0).slice(-2), ['ROLLBACK', 'release']);
    assert.equal(db.count('COMMIT'), 1);
  });
}

test('límite de reintentos y SQLSTATE final', async () => {
  const cause = sqlError('40001');
  const db = fixture();
  await assert.rejects(db.run(() => { throw cause; }), { code: '40001', cause });
  assert.equal(db.count('ROLLBACK'), 3);
  assert.equal(db.count('COMMIT'), 0);
});

test('maxAttempts limita los intentos del ejecutor cuando el llamador reintenta', async () => {
  const cause = sqlError('40P01');
  const db = fixture();
  await assert.rejects(db.run(() => { throw cause; }, { maxAttempts: 1 }), { code: '40P01', cause });
  assert.equal(db.count('ROLLBACK'), 1);
  for (const maxAttempts of [0, 4, 1.5]) {
    await assert.rejects(db.run(() => 1, { maxAttempts }), ABORTED);
  }
  assert.equal(db.count('connect'), 1);
});

test('el plazo también limita el reintento después de rollback confirmado', async () => {
  const db = fixture({}, { connect: () => new Promise(() => {}) });
  await assert.rejects(db.run(() => { throw sqlError('40P01'); }, { timeoutMs: 30 }), TIMEOUT);
  assert.deepEqual(db.operations(0).slice(-2), ['ROLLBACK', 'release']);
  assert.deepEqual(db.operations(1), ['connect']);
});

test('rollback fallido destruye cliente y evita reintentar', async () => {
  const cause = sqlError('40P01');
  const db = fixture({ queries: { ROLLBACK: () => { throw sqlError('57014'); } } });
  await assert.rejects(db.run(() => { throw cause; }), { code: '40P01', cause });
  assert.deepEqual(db.operations(0).slice(-2), ['ROLLBACK', 'destroy']);
  assert.equal(db.count('connect'), 1);
});

test('work que lanza y 23505 preservan causa y constraint después de rollback', async () => {
  for (const error of [new Error('error interno'), sqlError('23505', { constraint: 'users_email_key' })]) {
    const db = fixture({ queries: { 'INSERT INTO users': () => { throw error; } } });
    await assert.rejects(db.run(tx => {
      if (error instanceof DatabaseError) return tx.query('INSERT INTO users');
      throw error;
    }), {
      cause: error, message: 'IDENTITY_TX_ABORTED', code: error.code ?? ABORTED.code, constraint: error.constraint,
    });
    assert.deepEqual(db.operations(0).slice(-2), ['ROLLBACK', 'release']);
    assert.equal(db.count('connect'), 1);
  }
});

test('cierra tx al concluir work e impide enviar control transaccional', async () => {
  const db = fixture({ queries: {
    'SELECT 1; COMMIT': config => {
      assert.equal(config.queryMode, 'extended');
      throw sqlError('42601');
    },
  } });
  let saved;
  await assert.rejects(db.run(async tx => {
    saved = tx;
    for (const statement of ['BEGIN', 'COMMIT', 'END', 'ROLLBACK', '-- comentario\nCOMMIT']) {
      await assert.rejects(tx.query(statement), ABORTED);
    }
    await tx.query('SELECT 1; COMMIT');
  }), { code: '42601' });
  await assert.rejects(saved.query('SELECT 1'), ABORTED);
  assert.deepEqual(db.operations(0), ['connect', BEGIN, 'set locals', 'SELECT 1; COMMIT', 'ROLLBACK', 'release']);
});

test('exige exactamente N filas y revierte si faltan', async () => {
  const db = fixture();
  await assert.rejects(db.run(async tx => requireRowCount(await tx.query('UPDATE users'), 1)), ABORTED);
  assert.equal(db.count('COMMIT'), 0);
  assert.equal(db.count('ROLLBACK'), 1);
  assert.equal(requireRowCount({ rowCount: 0 }, 0).rowCount, 0);
  assert.throws(() => requireRowCount({ rowCount: 2 }, 1), ABORTED);
});

test('destruye cliente con consulta pendiente al vencer; tx queda cerrado', async () => {
  const slow = deferred();
  const db = fixture({ queries: { 'SELECT slow': () => slow.promise } });
  let saved;
  await assert.rejects(db.run(tx => { saved = tx; return tx.query('SELECT slow'); }, { timeoutMs: 30 }), TIMEOUT);
  assert.deepEqual(db.operations(0), ['connect', BEGIN, 'set locals', 'SELECT slow', 'destroy']);
  await assert.rejects(saved.query('SELECT 1'), ABORTED);
  slow.resolve({ command: 'SELECT' });
  assert.equal(await db.run(() => 'B'), 'B');
});

test('work que sigue tras el plazo no deja rechazos sin capturar', async t => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.removeListener('unhandledRejection', onUnhandled));
  const gate = deferred();
  const finished = deferred();
  const db = fixture();
  await assert.rejects(db.run(async tx => {
    await gate.promise;
    const first = tx.query('SELECT 1');
    tx.query('SELECT 2');
    await assert.rejects(first, ABORTED);
    finished.resolve();
  }, { timeoutMs: 30 }), TIMEOUT);
  gate.resolve();
  await finished.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.equal(db.count('SELECT 1') + db.count('SELECT 2'), 0);
});

test('work que deja consulta pendiente no puede hacer COMMIT', async () => {
  const slow = deferred();
  const db = fixture({ queries: { 'SELECT slow': () => slow.promise } });
  await assert.rejects(db.run(tx => { void tx.query('SELECT slow'); }), ABORTED);
  assert.equal(db.count('COMMIT'), 0);
  assert.equal(db.count('destroy'), 1);
  slow.resolve({ command: 'SELECT' });
});

test('error emitido mientras work espera descarta el cliente', async () => {
  const entered = deferred();
  const cause = sqlError('57P01', { severity: 'FATAL' });
  const db = fixture({ queries: { 'SELECT wait': (_, client) => { entered.resolve(client); return {}; } } });
  const result = db.run(async tx => { await tx.query('SELECT wait'); await new Promise(() => {}); });
  (await entered.promise).emit('error', cause);
  await assert.rejects(result, { code: '57P01', cause });
  assert.deepEqual(db.operations(0).slice(-2), ['SELECT wait', 'destroy']);
});

test('COMMIT con etiqueta ROLLBACK aborta definitivamente', async () => {
  const db = fixture({ queries: { COMMIT: () => ({ command: 'ROLLBACK' }) } });
  await assert.rejects(db.run(() => true, { witness: userWitness('u') }), ABORTED);
  assert.deepEqual(db.operations(0).slice(-2), ['COMMIT', 'release']);
  assert.equal(db.count('connect'), 1);
});

for (const code of ['23505', '40001']) {
  test(`rechazo de servidor ${code} en COMMIT es definitivo y no repite COMMIT`, async () => {
    const cause = sqlError(code);
    const db = fixture({ queries: { COMMIT: () => { throw cause; } } });
    await assert.rejects(db.run(() => 'resultado', { witness: userWitness('u') }), {
      ...ABORTED, sqlState: code, cause,
    });
    assert.deepEqual(db.operations(0).slice(-3), ['COMMIT', 'ROLLBACK', 'release']);
    assert.equal(db.count('COMMIT'), 1);
    assert.equal(db.count('connect'), 1);
  });
}

test('errores no concluyentes en COMMIT, etiqueta desconocida y ausencia de testigo', async () => {
  for (const commit of [
    () => { throw new Error('socket'); },
    () => { throw sqlError('57P01'); },
    () => { throw sqlError('08006'); },
    () => { throw sqlError('40003'); },
    () => ({ command: 'SELECT' }),
    () => new Promise(() => {}),
  ]) {
    const db = fixture({ queries: { COMMIT: commit } });
    await assert.rejects(db.run(() => 'resultado', { timeoutMs: 80 }), UNCERTAIN);
    assert.deepEqual(db.operations(0).slice(-2), ['COMMIT', 'destroy']);
    assert.equal(db.count('connect'), 1);
  }
});

for (const scenario of ['igual', 'distinto', 'nulo', 'sin fila', 'sin lock', 'error']) {
  test(`testigo ${scenario}: bloquea y lee con otro cliente tras descartar el primero`, async () => {
    let commandId;
    const lock = 'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE';
    const read = 'SELECT identity_command_id FROM users WHERE id = $1';
    const db = fixture({ queries: { COMMIT: () => { throw new Error('socket'); } } }, { queries: {
      [lock]: sql => {
        assert.deepEqual(sql.values, ['u']);
        if (scenario === 'error') throw sqlError('55P03');
        return { rowCount: Number(scenario !== 'sin lock') };
      },
      [read]: sql => {
        assert.deepEqual(sql.values, ['u']);
        if (scenario === 'sin fila') return { rows: [] };
        return { rows: [{ identity_command_id: { igual: commandId, distinto: 'otro', nulo: null }[scenario] }] };
      },
    } });
    const request = db.run(tx => { ({ commandId } = tx); return 'resultado'; }, { witness: userWitness('u') });
    if (scenario === 'igual') assert.equal(await request, 'resultado');
    else await assert.rejects(request, UNCERTAIN);
    const expected = ['connect', BEGIN, 'set locals', lock];
    if (!['sin lock', 'error'].includes(scenario)) expected.push(read);
    assert.deepEqual(db.operations(1), [...expected, 'ROLLBACK', 'release']);
    assert.equal(db.count('COMMIT'), 1);
    const destroyed = db.events.findIndex(entry => entry[1] === 'destroy');
    assert.ok(destroyed >= 0 && destroyed < db.events.findIndex(entry => entry[0] === 1));
    assert.equal(db.held, 0);
  });
}

test('testigo incompleto nunca lee y el testigo lento tiene plazo propio', async () => {
  const lostCommit = { queries: { COMMIT: () => { throw new Error('socket'); } } };
  const missing = fixture(lostCommit);
  await assert.rejects(missing.run(() => true, { witness: { read: assert.fail } }), UNCERTAIN);
  assert.equal(missing.count('connect'), 1);
  const skippedLock = fixture(lostCommit);
  let reads = 0;
  await assert.rejects(skippedLock.run(() => true, {
    witness: { lock: () => true, read: () => { reads++; } },
  }), UNCERTAIN);
  assert.equal(reads, 0);
  assert.deepEqual(skippedLock.operations(1), ['connect', BEGIN, 'set locals', 'ROLLBACK', 'release']);
  const slow = fixture(lostCommit);
  await assert.rejects(slow.run(() => true, {
    timeoutMs: 4000, witnessTimeoutMs: 30,
    witness: { lock: () => new Promise(() => {}), read: assert.fail },
  }), UNCERTAIN);
  assert.deepEqual(slow.operations(1), ['connect', BEGIN, 'set locals', 'destroy']);
});

test('plazo vencido después de enviar COMMIT admite confirmación en el presupuesto del testigo', async () => {
  let id;
  const lock = 'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE';
  const read = 'SELECT identity_command_id FROM users WHERE id = $1';
  const db = fixture({ queries: { COMMIT: () => new Promise(() => {}) } }, { queries: {
    [lock]: () => ({ rowCount: 1 }),
    [read]: () => ({ rows: [{ identity_command_id: id }] }),
  } });
  const result = await db.run(tx => { id = tx.commandId; return 'resultado'; }, {
    timeoutMs: 60, witnessTimeoutMs: 1000, witness: userWitness('u'),
  });
  assert.equal(result, 'resultado');
  assert.deepEqual(db.operations(0).slice(-2), ['COMMIT', 'destroy']);
  assert.deepEqual(db.operations(1).slice(-2), ['ROLLBACK', 'release']);
});
