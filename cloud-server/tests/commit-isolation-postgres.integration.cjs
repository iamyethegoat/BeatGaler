'use strict';

// Aislamiento del COMMIT entre cuentas con PostgreSQL efímero real (run-cloud-tests --integration). El COMMIT del comando de A
// queda retenido en un proxy TCP: mientras tanto /healthz responde y el comando de la cuenta B confirma en su propio
// cliente. Después el COMMIT de A termina como aplicado (acuse perdido), no aplicado (no llega) o huérfano (la
// transacción sigue abierta en el servidor); cada desenlace se decide solo para A por su testigo, sin veneno: B
// conserva su cambio y el siguiente comando de A confirma. Versión sin PostgreSQL: commit-isolation.test.cjs.
const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const express = require('express');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { applyMigrations } = require('../postgres-migrations');
const { createIdentityTransactions } = require('../identity-transaction');
const { createSealedCommand } = require('../identity-admission');
const { createGuardContext, mountAccountRouteGuards } = require('../account-route-guards');
const { installRuntimeOperability } = require('../runtime-operability');

const HOST = '127.0.0.1';

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { open, wait };
}

function framesOf(consume, startup = false) {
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

// The first COMMIT through the proxy is held until `release()`; then `applied` forwards it and drops the answer,
// `dropped` never sends it and closes both sides, `orphan` closes only the client side (the server transaction stays).
async function holdingProxy(url, mode) {
  const target = new URL(url);
  const upstream = { host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port || 5432) };
  const sockets = new Set();
  const atCommit = gate();
  const release = gate();
  let hits = 0;
  const server = net.createServer(front => {
    const back = net.connect(upstream);
    let cut = false;
    for (const socket of [front, back]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
    }
    const fromClient = framesOf((type, packet) => {
      if (type === 'Q' && packet.subarray(5, -1).toString() === 'COMMIT' && hits === 0) {
        hits++;
        cut = true;
        atCommit.open();
        release.wait.then(() => {
          if (mode === 'applied') back.write(packet);
          front.destroy();
          if (mode === 'dropped') back.destroy();
        });
      } else if (!cut) back.write(packet);
    }, true);
    front.on('data', fromClient);
    back.on('data', chunk => { if (!cut) front.write(chunk); });
    front.on('close', () => { if (!cut || mode === 'dropped') back.destroy(); });
    back.on('close', () => front.destroy());
  });
  await new Promise(resolve => server.listen(0, HOST, resolve));
  const local = new URL(url);
  local.hostname = HOST;
  local.port = server.address().port;
  local.search = '';
  return {
    url: local.href, atCommit: atCommit.wait, release: release.open,
    close: () => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); },
  };
}

function poolOf(url, max) {
  const pool = new Pool({ connectionString: url, ssl: false, max, connectionTimeoutMillis: 3000 });
  pool.on('error', () => {});
  return pool;
}

function sealed(pool) {
  const run = createSealedCommand(createIdentityTransactions({ pool }),
    { maxAttempts: 1, lockTimeoutMs: 150, idleTimeoutMs: 2500, witnessTimeoutMs: 1500 });
  return (user, value) => run({ user }, async tx => {
    assert.equal((await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [user])).rowCount, 1);
    await tx.query('UPDATE users SET email = $2 WHERE id = $1', [user, `${value}@example.test`]);
    return { value, commandId: tx.commandId };
  });
}

async function healthUrl(t) {
  const app = express();
  const ctx = createGuardContext();
  installRuntimeOperability(ctx, { env: { NODE_ENV: 'test', BEATGALER_DEPLOYMENT_ENV: 'test' } });
  mountAccountRouteGuards(app, undefined, ctx);
  app.use((_req, res) => res.status(404).end());
  const server = await new Promise(resolve => { const s = app.listen(0, HOST, () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://${HOST}:${server.address().port}/healthz`;
}

test('X80 retirado: el COMMIT de A no retiene /healthz ni a otra cuenta; aplicado/no aplicado/huérfano por comando', { timeout: 90_000 }, async t => {
  const { url } = runnerDatabase();
  const admin = poolOf(url, 4);
  t.after(() => admin.end());
  await applyMigrations(admin);
  const row = async id => (await admin.query('SELECT email, identity_command_id FROM users WHERE id = $1', [id])).rows[0];
  const health = await healthUrl(t);

  for (const mode of ['applied', 'dropped', 'orphan']) {
    await t.test(mode, async () => {
      const a = `x80-a-${mode}`;
      const b = `x80-b-${mode}`; // users.email is unique: every value carries the mode
      await admin.query('INSERT INTO users (id, email) VALUES ($1, $3), ($2, $4)', [a, b, `${a}@example.test`, `${b}@example.test`]);
      const proxy = await holdingProxy(url, mode);
      const proxied = poolOf(proxy.url, 1);
      try {
        const viaA = sealed(proxied)(a, `new-${a}`);
        void viaA.catch(() => {});
        await proxy.atCommit;
        const answer = await fetch(health);
        assert.equal(answer.status, 200, '/healthz while A waits at COMMIT');
        const committedB = await sealed(admin)(b, `new-${b}`);
        assert.deepEqual(await row(b), { email: `new-${b}@example.test`, identity_command_id: committedB.commandId });
        proxy.release();
        if (mode === 'applied') {
          const result = await viaA;
          assert.deepEqual(await row(a), { email: `new-${a}@example.test`, identity_command_id: result.commandId });
        } else {
          await assert.rejects(viaA, { code: 'IDENTITY_COMMIT_INDETERMINATE' });
          if (mode === 'dropped') assert.deepEqual(await row(a), { email: `${a}@example.test`, identity_command_id: null });
        }
        // No poison, no lost delta: B keeps its change and A's next command commits (after PostgreSQL ends an orphan).
        assert.deepEqual(await row(b), { email: `new-${b}@example.test`, identity_command_id: committedB.commandId });
        const again = await createSealedCommand(createIdentityTransactions({ pool: admin }),
          { lockTimeoutMs: 4000, statementTimeoutMs: 5000, timeoutMs: 6000 })({ user: a }, async tx => {
          await tx.query('UPDATE users SET email = $2 WHERE id = $1', [a, `retry-${a}@example.test`]);
          return { commandId: tx.commandId };
        });
        assert.deepEqual(await row(a), { email: `retry-${a}@example.test`, identity_command_id: again.commandId });
      } finally {
        await proxied.end().catch(() => {});
        await proxy.close();
      }
    });
  }
});
