'use strict';

// X80-C §3 · retirada de X80 (sustituye a x80-current-failures-retire-in-e6.test.cjs). Sin cola global ni barrera de
// respuestas: el COMMIT de un comando de la cuenta A (identity-transaction + createSealedCommand, el camino de P9-B) no
// retiene /healthz ni el comando de otra cuenta, y su desenlace se decide por comando con el testigo de su fila:
// aplicado (acuse perdido, sello visible) → valor; no aplicado (COMMIT no llegó) → IDENTITY_COMMIT_INDETERMINATE sin
// cambio; huérfano (testigo bloqueado) → IDENTITY_COMMIT_INDETERMINATE. No hay veneno: el siguiente comando de A y el
// cambio ya confirmado de B siguen intactos. La versión contra PostgreSQL real es
// commit-isolation-postgres.integration.cjs.
const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { createIdentityTransactions } = require('../identity-transaction');
const { createSealedCommand } = require('../identity-admission');
const { createGuardContext, mountAccountRouteGuards } = require('../account-route-guards');
const { installRuntimeOperability } = require('../runtime-operability');

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { open, wait };
}

// PostgreSQL double: per-client pending seals, a committed table, and a COMMIT of user `held` that waits for `release`
// and then ends as `mode` says. `lockHangs` makes the witness's row lock wait forever (orphaned transaction).
function database({ held: firstHeld = null, mode = 'commit' } = {}) {
  let held = firstHeld;
  const committed = new Map([['a', null], ['b', null]]);
  const atCommit = gate();
  const release = gate();
  let clients = 0;
  let witnessLockHangs = false;
  const pool = {
    async connect() {
      clients++;
      const pending = new Map();
      let witnessing = false;
      const listeners = new Set();
      return {
        on(_event, fn) { listeners.add(fn); },
        removeListener(_event, fn) { listeners.delete(fn); },
        release() {},
        async query(input) {
          const sql = typeof input === 'string' ? input : input.text;
          const values = typeof input === 'string' ? [] : input.values ?? [];
          if (/^BEGIN/.test(sql)) return { command: 'BEGIN' };
          if (sql === 'ROLLBACK') return { command: 'ROLLBACK' };
          if (/set_config/.test(sql)) return { rows: [], rowCount: 1 };
          if (/FOR NO KEY UPDATE/.test(sql)) {
            if (witnessing && witnessLockHangs) await new Promise(() => {});
            return { rows: [{ id: values[0] }], rowCount: 1 };
          }
          if (/SET identity_command_id/.test(sql)) {
            pending.set(values[0], values[1]);
            return { rows: [], rowCount: 1 };
          }
          if (/SELECT identity_command_id FROM users/.test(sql)) {
            witnessing = true;
            return { rows: [{ identity_command_id: committed.get(values[0]) }], rowCount: 1 };
          }
          if (sql === 'COMMIT') {
            if (held && pending.has(held)) {
              held = null;
              atCommit.open();
              await release.wait;
              if (mode === 'applied') for (const [user, id] of pending) committed.set(user, id);
              if (mode === 'orphan') witnessLockHangs = true;
              throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
            }
            for (const [user, id] of pending) committed.set(user, id);
            return { command: 'COMMIT' };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
      };
    },
  };
  return { pool, committed, atCommit: atCommit.wait, release: release.open, clients: () => clients };
}

function sealedCommandOn(pool) {
  const transactions = createIdentityTransactions({ pool });
  const run = createSealedCommand(transactions, { maxAttempts: 1, witnessTimeoutMs: 200 });
  return (user, value) => run({ user }, async tx => {
    assert.equal((await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [user])).rowCount, 1);
    return { userId: user, value, commandId: tx.commandId };
  });
}

async function healthServer(t) {
  const app = express();
  const ctx = createGuardContext();
  installRuntimeOperability(ctx, { env: { NODE_ENV: 'test', BEATGALER_DEPLOYMENT_ENV: 'test' } });
  mountAccountRouteGuards(app, undefined, ctx);
  app.use((_req, res) => res.status(404).end());
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

for (const [mode, outcome] of [['applied', 'value'], ['dropped', 'indeterminate'], ['orphan', 'indeterminate']]) {
  test(`A's COMMIT (${mode}) holds neither /healthz nor B; its outcome is decided only for A's command`, async t => {
    const db = database({ held: 'a', mode });
    const command = sealedCommandOn(db.pool);
    const base = await healthServer(t);
    const a = command('a', 'new-a');
    void a.catch(() => {});
    await db.atCommit;
    // While A waits at COMMIT: /healthz answers without opening a transaction, and B commits on its own client.
    const clientsBefore = db.clients();
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    assert.equal(db.clients(), clientsBefore, '/healthz never touches the account authority');
    const b = await command('b', 'new-b');
    assert.equal(db.committed.get('b'), b.commandId, 'B committed while A was at COMMIT');
    db.release();
    if (outcome === 'value') {
      const result = await a;
      assert.equal(result.value, 'new-a');
      assert.equal(db.committed.get('a'), result.commandId, 'applied: the seal of this command is the witness');
    } else {
      await assert.rejects(a, { code: 'IDENTITY_COMMIT_INDETERMINATE' });
      assert.equal(db.committed.get('a'), null, `${mode}: nothing of A was applied`);
    }
    // No poison: B's committed change stays, and the next command of A runs on its own.
    assert.equal(db.committed.get('b'), b.commandId);
    const again = await command('a', 'retry-a');
    assert.equal(db.committed.get('a'), again.commandId);
  });
}
