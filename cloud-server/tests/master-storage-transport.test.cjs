'use strict';

// La conexión acotada de MASTER que usan las herramientas de operador (operator/drawers-cli.js). Sin red: el socket es un doble.
const assert = require('node:assert/strict');
const test = require('node:test');
const { MASTER_TIMEOUTS, createMasterTransport, withMasterDeadline } = require('../master-storage-transport');

function socketDouble(events) {
  return class Socket {
    connect(...args) { events.push(['connect', ...args]); return 'connected'; }
    write(data) { events.push(['write', data]); return true; }
    close() { events.push(['close']); }
  };
}

test('solo queda el plazo de cierre', () => {
  assert.deepEqual(MASTER_TIMEOUTS, { close: 3000 });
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
