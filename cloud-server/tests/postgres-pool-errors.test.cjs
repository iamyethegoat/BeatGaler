'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { Pool } = require('pg');
const { createPostgresPool } = require('../postgres-runtime-config');

const connectionString = 'postgres://synthetic-user:synthetic-password@example.invalid/test';

class FakeClient extends EventEmitter {
  _queryable = true;

  connect(callback) { callback(); }
  end(callback) { callback(); }
}

class OfflinePool extends Pool {
  constructor(options) {
    super({ ...options, Client: FakeClient });
  }
}

function createTestPool(t) {
  const pool = createPostgresPool(OfflinePool, {
    BEATGALER_POSTGRES_POOL_MAX: '1',
    DATABASE_URL: connectionString,
  });
  t.after(() => pool.end());
  return pool;
}

function connectionError() {
  return Object.assign(new Error(`Connection failed: ${connectionString}`), {
    code: '57P01', detail: 'synthetic SQL, parameters and data',
  });
}

test('un error de un cliente inactivo permite al pool seguir prestando', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const pool = createTestPool(t);
  const client = await pool.connect();
  client.release();

  client.emit('error', connectionError());
  const replacement = await pool.connect();
  replacement.release();

  assert.notEqual(replacement, client);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['[postgres-pool] client-error'],
    ['[postgres-pool] idle-client-error'],
  ]);
});

test('el mismo oyente protege todos los préstamos sin acumularse', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const pool = createTestPool(t);
  const first = await pool.connect();
  const listeners = [first.listeners('error')];
  first.release();

  for (let i = 0; i < 3; i++) {
    const client = await pool.connect();
    try {
      assert.equal(client, first);
      listeners.push(client.listeners('error'));
      client.emit('error', connectionError());
    } finally {
      client.release();
    }
  }

  assert.equal(listeners[0].length, 1);
  assert.deepEqual(listeners, Array(4).fill(listeners[0]));
  assert.deepEqual(log.mock.calls.map(call => call.arguments), Array(3).fill(['[postgres-pool] client-error']));
});
