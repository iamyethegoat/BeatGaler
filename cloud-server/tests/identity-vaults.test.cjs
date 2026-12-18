'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createIdentityTransactions } = require('../identity-transaction');
const { createUserCommand } = require('../identity-command');
const { createIdentityVaults } = require('../identity-vaults');
const { deterministicId } = require('../identity-primitives');

const userId = 'unit-user';
const at = new Date('2026-12-01T12:34:56.789Z');
// Ola 2: a new vault is only the anchor of a library; it has no chat. An older vault keeps its id and title.
const fresh = { id: deterministicId('vlt', userId), title: null, created_at: at };
const legacy = { id: 'vlt_legacy', title: 'Vault', created_at: new Date(0) };
// E5 §4.3: create exige una admisión cerrada; aquí, la sesión viva del actor.
const input = { userId, admission: { kind: 'account', proof: { sessionHash: 'c'.repeat(64) } } };
const unavailable = { code: 'SESSION_AUTHORITY_UNAVAILABLE', message: 'SESSION_AUTHORITY_UNAVAILABLE' };
const aborted = { code: 'IDENTITY_TX_ABORTED', message: 'IDENTITY_TX_ABORTED' };
const invalid = { code: 'SESSION_INVALID', message: 'SESSION_INVALID' };
const uncertain = { code: 'IDENTITY_COMMIT_INDETERMINATE', message: 'IDENTITY_COMMIT_INDETERMINATE' };
const VAULT_ROW = 'SELECT v.id, v.title, v.created_at FROM vaults AS v WHERE v.user_id = $1';

// Doble de pg.Pool estricto: cualquier sentencia que no sea del comando del vault falla la prueba (ni vault_creations, ni
// claves de capacidad, ni chats).
function poolDouble(options = {}) {
  let saved = { vault: options.vault ?? null, stamp: options.stamp ?? null };
  let reads = 0;
  let held = 0;
  let connections = 0;
  const steps = [];
  const releases = [];
  const secretError = (code = 'XX000') => Object.assign(new Error('private SQL detail'), { code, detail: userId });
  const rows = (...result) => ({ rows: result, rowCount: result.length });

  const pool = {
    async query(sql, values) {
      reads++;
      assert.ok(sql.startsWith(VAULT_ROW), sql);
      assert.deepEqual(values, [userId]);
      if (options.fail === 'read') throw secretError();
      return !options.tombstone && saved.vault ? rows(saved.vault) : rows();
    },
    async connect() {
      assert.equal(held++, 0, 'no checkout inside another transaction');
      const witness = ++connections > (options.witnessAfter ?? 1);
      const state = structuredClone(saved);
      const client = new EventEmitter();
      return Object.assign(client, {
        release(error) {
          held--;
          releases.push(Boolean(error));
        },
        async query(sql) {
          if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED') return { command: 'BEGIN' };
          if (sql === 'ROLLBACK') return { command: 'ROLLBACK' };
          if (sql === 'COMMIT') {
            steps.push('commit');
            if (options.ack !== 'unapplied') saved = state;
            if (options.ack) {
              options.afterCommit?.(saved);
              throw secretError('ECONNRESET');
            }
            return { command: 'COMMIT' };
          }
          const { text, values } = sql;
          if (text.startsWith('SELECT set_config')) return rows({});
          let step;
          let result;
          if (text.startsWith('SELECT id FROM users')) {
            step = 'lock';
            result = options.absent ? rows() : rows({});
          } else if (text.startsWith('SELECT 1 FROM users')) {
            step = 'live';
            result = options.tombstone ? rows() : rows({});
          } else if (text.includes('FROM auth_sessions s JOIN users u')) {
            step = 'admit';
            result = options.revoked ? rows() : rows({ session_key_hash: 'c'.repeat(64) });
          } else if (text.startsWith('INSERT INTO vaults')) {
            step = 'insert-vault';
            assert.doesNotMatch(text, /telegram_chat_id/);
            assert.deepEqual(values, [fresh.id, userId]);
            if (state.vault) result = rows();
            else {
              state.vault = { ...fresh };
              result = rows({});
            }
          } else if (text === VAULT_ROW) {
            step = 'vault';
            result = state.vault ? rows(state.vault) : rows();
          } else if (text.startsWith('UPDATE users SET identity_command_id')) {
            step = 'stamp';
            state.stamp = values[1];
            result = rows({});
          } else if (text.startsWith('SELECT identity_command_id')) {
            step = 'witness-id';
            result = rows({ identity_command_id: state.stamp });
          } else assert.fail(`unexpected database operation: ${text}`);

          steps.push(witness ? 'w:' + step : step);
          if (options.fail === step) throw secretError(options.sqlCode);
          const deadlock = options.deadlock;
          if (step === deadlock?.step) {
            delete options.deadlock;
            deadlock.change(saved);
            const { DatabaseError } = require('pg');
            throw Object.assign(new DatabaseError('deadlock', 8, 'error'), { severity: 'ERROR', code: '40P01' });
          }
          if (options.badCount?.[0] === step) result.rowCount = options.badCount[1];
          return result;
        },
      });
    },
  };
  const transactions = createIdentityTransactions({ pool });
  // The legacy queue can fail for another user. It must never gate a confirmed vault.
  transactions.flush = async () => { throw new Error('unrelated legacy flush failure'); };
  const api = createIdentityVaults({ pool, transactions });
  return { api, steps, releases, saved: () => saved, reads: () => reads, held: () => held };
}

const COMMAND = ['lock', 'live', 'admit', 'insert-vault', 'vault', 'stamp', 'commit'];

test('missingUser recibe cero argumentos tanto sin fila como con una cuenta invalidada', async () => {
  for (const locked of [false, true]) {
    const sql = [];
    const tx = {
      async query(text) {
        sql.push(text);
        return { rowCount: sql.length === 1 && locked ? 1 : 0 };
      },
    };
    const command = createUserCommand({ run: work => work(tx) }, unavailable.code);
    const received = await command(userId, { missingUser: (...args) => args }, () => assert.fail('cuenta invalidada'));
    assert.equal(received.length, 0, 'missingUser no recibe la transacción');
    assert.equal(sql.length, locked ? 2 : 1);
  }
});

test('el puerto de vaults solo lee y crea', () => {
  const { api } = poolDouble();
  assert.deepEqual(Object.keys(api).sort(), ['create', 'read']);
});

test('read distingue vault, ausencia, lápida y error de PG sin exponer detalle', async () => {
  assert.deepEqual(await poolDouble({ vault: legacy }).api.read(userId), legacy);
  assert.equal(await poolDouble().api.read(userId), null);
  assert.equal(await poolDouble({ vault: legacy, tombstone: true }).api.read(userId), null);
  await assert.rejects(poolDouble({ fail: 'read' }).api.read(userId), unavailable);
});

test('create sin vault: un solo comando SQL crea el ancla sin chat y la devuelve', async () => {
  const db = poolDouble();
  assert.deepEqual(await db.api.create(input), fresh);
  assert.deepEqual(db.steps, COMMAND);
  assert.deepEqual(db.saved().vault, fresh);
  assert.equal(db.held(), 0);
  assert.deepEqual(db.releases, [false]);
});

test('create es idempotente: un vault existente, también uno antiguo, se devuelve sin cambios', async () => {
  for (const vault of [fresh, legacy]) {
    const db = poolDouble({ vault });
    assert.deepEqual(await db.api.create(input), vault);
    assert.deepEqual(db.steps, COMMAND);
    assert.deepEqual(db.saved().vault, vault);
  }
});

test('create no crea nada con lápida, sin usuario, sin admisión o con la sesión revocada', async () => {
  for (const options of [{ tombstone: true }, { absent: true }]) {
    const db = poolDouble(options);
    await assert.rejects(db.api.create(input), invalid);
    assert.deepEqual(db.steps, options.absent ? ['lock'] : ['lock', 'live']);
  }
  for (const admission of [undefined, null]) {
    const db = poolDouble();
    await assert.rejects(db.api.create({ ...input, admission }), { code: 'IDENTITY_INPUT_INVALID' });
    assert.deepEqual(db.steps, []);
    assert.deepEqual(db.releases, []);
  }
  const malformed = poolDouble();
  await assert.rejects(malformed.api.create({ ...input, admission: { kind: 'nope' } }), { code: 'IDENTITY_INPUT_INVALID' });
  assert.ok(!malformed.steps.includes('insert-vault'), malformed.steps.join());
  const revoked = poolDouble({ revoked: true });
  await assert.rejects(revoked.api.create(input), invalid);
  assert.deepEqual(revoked.steps, ['lock', 'live', 'admit']);
  assert.equal(revoked.saved().vault, null);
});

test('create aborta sin guardar nada cuando una sentencia no afecta las filas esperadas', async () => {
  for (const badCount of [['insert-vault', 2], ['vault', 0], ['stamp', 0]]) {
    const db = poolDouble({ badCount });
    await assert.rejects(db.api.create(input), aborted);
    assert.equal(db.saved().vault, null);
    assert.equal(db.held(), 0);
  }
});

test('un acuse perdido usa un cliente nuevo; el testigo confirma el vault solo si el COMMIT se aplicó', async () => {
  for (const ack of ['applied', 'unapplied']) {
    for (const vault of [null, legacy]) {
      const db = poolDouble({ vault, ack });
      const action = db.api.create(input);
      if (ack === 'applied') assert.deepEqual(await action, vault ?? fresh);
      else await assert.rejects(action, uncertain);
      assert.deepEqual(db.releases, [true, false]);
      assert.equal(db.held(), 0);
      assert.equal(db.steps.filter(step => step === 'commit').length, 1);
      const witness = db.steps.slice(db.steps.indexOf('w:lock'));
      assert.deepEqual(witness.slice(0, 2), ['w:lock', 'w:witness-id']);
      assert.equal(witness.includes('w:vault'), ack === 'applied');
      assert.ok(!witness.includes('w:insert-vault'), 'the witness never writes');
    }
  }
});

test('el ID del COMMIT solo no confirma otro vault ni otro sello', async () => {
  for (const alter of [state => { state.vault = { ...legacy, id: 'vlt_other' }; }, state => { state.vault = null; },
    state => { state.stamp = 'another-command'; }]) {
    const db = poolDouble({ ack: 'applied', afterCommit: alter });
    await assert.rejects(db.api.create(input), uncertain);
    assert.equal(db.held(), 0);
  }
});

test('si el reintento encuentra el vault de otro escritor, lo devuelve sin escribir otro', async () => {
  const db = poolDouble({ deadlock: { step: 'stamp', change: state => { state.vault = legacy; } }, witnessAfter: 2 });
  assert.deepEqual(await db.api.create(input), legacy);
  assert.equal(db.steps.filter(step => step === 'stamp').length, 2);
  assert.equal(db.steps.filter(step => step === 'commit').length, 1);
  assert.deepEqual(db.saved().vault, legacy);
  assert.equal(db.held(), 0);
});

test('errores de PG y validación usan códigos seguros; entradas inválidas no llegan al pool', async () => {
  for (const step of ['admit', 'insert-vault', 'vault']) {
    const db = poolDouble({ fail: step });
    const error = await db.api.create(input).catch(error => error);
    assert.deepEqual({ code: error.code, message: error.message }, unavailable);
    assert.equal(error.cause, undefined);
    assert.equal(error.detail, undefined);
    assert.equal(db.saved().vault, null);
    assert.equal(db.held(), 0);
  }
  const db = poolDouble();
  await assert.rejects(db.api.read(''), invalid);
  await assert.rejects(db.api.create({ ...input, userId: 'bad\0user' }), invalid);
  await assert.rejects(db.api.create(), invalid);
  await assert.rejects(db.api.create(null), invalid);
  assert.equal(db.reads(), 0);
  assert.deepEqual(db.releases, []);
});
