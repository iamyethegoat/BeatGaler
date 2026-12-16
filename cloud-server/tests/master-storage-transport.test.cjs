'use strict';

// La conexión acotada de MASTER (monitor de cajones y herramientas de operador), su traducción de sesión revocada y el cerrojo MASTER. Sin
// red ni PostgreSQL: socket, cliente y pool son dobles.
const assert = require('node:assert/strict');
const test = require('node:test');
const { MASTER_TIMEOUTS, createMasterTransport, withMasterDeadline } = require('../master-storage-transport');
const { connectBoundedMasterClient, acquireMasterLock, MASTER_LOCK_KEY } = require('../master-storage');
const { openMasterSession } = require('../drawer-operator');

function socketDouble(events) {
  return class Socket {
    connect(...args) { events.push(['connect', ...args]); return 'connected'; }
    write(data) { events.push(['write', data]); return true; }
    close() { events.push(['close']); }
  };
}

test('plazos de conexión y de cierre', () => {
  assert.deepEqual(MASTER_TIMEOUTS, { connect: 15000, close: 3000 });
  assert.equal(Object.isFrozen(MASTER_TIMEOUTS), true);
});

test('una sola conexión; al cerrar se sella antes de limpiar y nada vuelve a conectar ni escribir', async () => {
  const events = [];
  const transport = createMasterTransport(socketDouble(events));
  const socket = new transport.networkSocket();
  assert.equal(socket.connect('dc', 443), 'connected');
  assert.equal(socket.write('a'), true);
  // GramJS puede construir otra conexión aunque autoReconnect sea false.
  assert.throws(() => new transport.networkSocket().connect('dc', 443), /MASTER connection is closed/);
  let sealedFirst;
  await transport.close({
    destroy() {
      sealedFirst = (() => { try { socket.write('late'); return false; } catch { return true; } })();
      events.push(['destroy']);
    },
  });
  assert.equal(sealedFirst, true, 'sellado antes de destruir el cliente');
  assert.throws(() => socket.write('b'), /MASTER connection is closed/);
  assert.throws(() => new transport.networkSocket().connect('dc', 443), /MASTER connection is closed/);
  assert.deepEqual(events, [['connect', 'dc', 443], ['write', 'a'], ['close'], ['destroy']]);
});

test('cerrar sin conexión sella igual; un fallo de limpieza se propaga', async () => {
  const events = [];
  const transport = createMasterTransport(socketDouble(events));
  const failure = new Error('destroy failed');
  await assert.rejects(transport.close({ async destroy() { throw failure; } }), error => error === failure);
  assert.throws(() => new transport.networkSocket().connect('dc', 443), /MASTER connection is closed/);
  assert.deepEqual(events, []);
});

test('withMasterDeadline devuelve el resultado a tiempo y, si vence, aborta la señal con MASTER_DEADLINE_EXCEEDED', async () => {
  assert.equal(await withMasterDeadline('close', { close: 1000 }, async signal => (signal.aborted ? 'aborted' : 'ok')), 'ok');
  let seen;
  await assert.rejects(withMasterDeadline('close', { close: 5 }, signal => {
    seen = signal;
    return new Promise(() => {});
  }), { code: 'MASTER_DEADLINE_EXCEEDED', message: 'Telegram MASTER close deadline exceeded.' });
  assert.equal(seen.aborted, true);
  assert.equal(seen.reason.code, 'MASTER_DEADLINE_EXCEEDED');
});

test('connectBoundedMasterClient: 401 y 406 AUTH_KEY_DUPLICATED son una sesión guardada revocada; el resto se propaga tal cual', async () => {
  class RPCError extends Error { constructor(code, errorMessage) { super(errorMessage); this.code = code; this.errorMessage = errorMessage; } }
  const Api = { updates: { GetState: class GetState {} } };
  const master = ({ connected = true, fail = null } = {}) => {
    const calls = [];
    return { calls, Api, RPCError, client: {
      async connect() { calls.push('connect'); return connected; },
      async invoke(request) { calls.push(request.constructor.name); if (fail) throw fail; return {}; },
    } };
  };
  const ok = master();
  await connectBoundedMasterClient(ok);
  assert.deepEqual(ok.calls, ['connect', 'GetState']);
  await assert.rejects(connectBoundedMasterClient(master({ connected: false })), /Could not connect to Telegram MASTER/);
  for (const fail of [new RPCError(401, 'AUTH_KEY_UNREGISTERED'), new RPCError(401, 'SESSION_REVOKED'), new RPCError(406, 'AUTH_KEY_DUPLICATED')]) {
    await assert.rejects(connectBoundedMasterClient(master({ fail })), { message: 'Saved master Telegram session is no longer authorized.' }, fail.errorMessage);
  }
  for (const fail of [new RPCError(406, 'PHONE_NUMBER_INVALID'), new RPCError(420, 'FLOOD_WAIT_5'), Object.assign(new Error('timeout'), { code: 401 })]) {
    await assert.rejects(connectBoundedMasterClient(master({ fail })), (error) => error === fail, String(fail.message));
  }
});

// Pool de prueba para el cerrojo MASTER: anota consultas y devoluciones de la conexión.
function lockPool({ held = true, failLock = null, failUnlock = null } = {}) {
  const trace = [];
  const client = {
    async query(sql, params) {
      trace.push([sql.includes('pg_try_advisory_lock') ? 'lock' : 'unlock', params[0]]);
      if (sql.includes('pg_try_advisory_lock')) { if (failLock) throw failLock; return { rows: [{ held }] }; }
      if (failUnlock) throw failUnlock;
      return { rows: [{ pg_advisory_unlock: true }] };
    },
    release(error) { trace.push(['release', error ? error.message : null]); },
  };
  return { trace, pool: { connect: async () => client } };
}

test('cerrojo MASTER: try-lock de sesión en su propia conexión; ocupado → MASTER_BUSY al instante; release() idempotente', async () => {
  const free = lockPool();
  const release = await acquireMasterLock(free.pool);
  assert.deepEqual(free.trace, [['lock', MASTER_LOCK_KEY]], 'la conexión queda retenida con el cerrojo');
  await Promise.all([release(), release()]);
  await release();
  assert.deepEqual(free.trace, [['lock', MASTER_LOCK_KEY], ['unlock', MASTER_LOCK_KEY], ['release', null]]);

  const busy = lockPool({ held: false });
  await assert.rejects(acquireMasterLock(busy.pool), (e) => e.code === 'MASTER_BUSY' && e.stop === 'STOP-ENV' && /Another MASTER session is running/.test(e.message));
  assert.deepEqual(busy.trace, [['lock', MASTER_LOCK_KEY], ['release', null]]);

  const broken = lockPool({ failLock: new Error('connection lost') });
  await assert.rejects(acquireMasterLock(broken.pool), /connection lost/);
  assert.deepEqual(broken.trace.at(-1), ['release', 'connection lost'], 'una conexión rota se destruye');

  const stuck = lockPool({ failUnlock: new Error('unlock failed') });
  await (await acquireMasterLock(stuck.pool))();
  assert.deepEqual(stuck.trace.at(-1), ['release', 'unlock failed'], 'si no se suelta, se destruye la conexión (y con ella el cerrojo)');
});

test('openMasterSession: toma el cerrojo antes de MASTER y lo suelta si MASTER no abre; ocupado no llega a crear el cliente', async () => {
  const free = lockPool();
  await assert.rejects(openMasterSession({ pool: free.pool }), /Master Telegram account is not configured/);
  assert.deepEqual(free.trace.map(([what]) => what), ['lock', 'unlock', 'release']);
  const busy = lockPool({ held: false });
  await assert.rejects(openMasterSession({ pool: busy.pool }), { code: 'MASTER_BUSY' });
});
