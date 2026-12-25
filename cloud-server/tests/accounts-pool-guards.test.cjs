'use strict';

// X80-C corte · R1 «agotamiento del pool» (defectos hallados por accounts-load.integration.cjs, escenarios 2a-2c):
// - deadlineQuery: una lectura fuera de transacción tiene el plazo del ejecutor, incluida la adquisición; al vencer, el
//   cliente se destruye (release con error) y nunca vuelve al pool con la consulta pendiente.
// - withTargetConcurrency: como mucho `max` peticiones del mismo objetivo de cuota pasan a la vez; las demás esperan sin
//   cliente de PostgreSQL y, pasado el plazo, reciben 503 ACCOUNT_BUSY. Otro objetivo no espera.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { deadlineQuery } = require('../identity-transaction');
const { targetIdentity, withTargetConcurrency } = require('../auth-durable-abuse-controls');

function fakePool({ connectMs = 0, answer = 'never' } = {}) {
  const releases = [];
  return {
    releases,
    connect: () => new Promise(resolve => setTimeout(() => resolve({
      query: () => (answer === 'never' ? new Promise(() => {}) : Promise.resolve(answer)),
      release: error => releases.push(error),
    }), connectMs)),
  };
}

test('deadlineQuery: una consulta colgada falla en su plazo y destruye su cliente', async () => {
  const pool = fakePool();
  const started = Date.now();
  await assert.rejects(deadlineQuery(pool, 60)('SELECT 1'), { code: 'IDENTITY_TX_TIMEOUT' });
  assert.ok(Date.now() - started < 1000);
  assert.equal(pool.releases.length, 1);
  assert.ok(pool.releases[0] instanceof Error, 'el cliente vuelve con error (pg lo destruye), no limpio');
});

test('deadlineQuery: con respuesta, el cliente vuelve limpio y la fila llega', async () => {
  const pool = fakePool({ answer: { rows: [{ ok: 1 }] } });
  assert.deepEqual(await deadlineQuery(pool, 1000)('SELECT 1'), { rows: [{ ok: 1 }] });
  assert.deepEqual(pool.releases, [undefined]);
});

test('deadlineQuery: el plazo incluye la adquisición; el cliente que llega tarde se devuelve sin usar', async () => {
  const pool = fakePool({ connectMs: 120, answer: { rows: [] } });
  await assert.rejects(deadlineQuery(pool, 40)('SELECT 1'), { code: 'IDENTITY_TX_TIMEOUT' });
  await delay(200);
  assert.deepEqual(pool.releases, [undefined]);
});

function harness(options) {
  const passed = [];
  const controls = { ip: (_path, _req, _res, next) => next(), target: (_path, req, _res, next) => { passed.push(req.name); return next(); } };
  const limited = withTargetConcurrency(controls, options);
  const request = (name, email) => {
    const req = { name, accountInput: { email }, body: {} };
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200, headers: {}, sent: null,
      setHeader(key, value) { this.headers[key] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.sent = body; this.emit('finish'); this.emit('close'); return this; },
      finish() { this.emit('finish'); this.emit('close'); },
    });
    limited.target('/auth/login', req, res, () => {});
    return res;
  };
  return { passed, request, limited };
}

test('withTargetConcurrency: la cuarta petición del mismo objetivo espera a que salga una; otro objetivo no espera', async () => {
  const { passed, request, limited } = harness({ max: 3, queueMs: 1000 });
  const first = [1, 2, 3].map(i => request(`a${i}`, 'a@example.test'));
  const fourth = request('a4', 'a@example.test');
  request('b1', 'b@example.test');
  assert.deepEqual(passed, ['a1', 'a2', 'a3', 'b1']);
  assert.equal(limited.inFlight('input:a@example.test'), 3);
  first[0].finish();
  assert.deepEqual(passed, ['a1', 'a2', 'a3', 'b1', 'a4']);
  assert.equal(limited.inFlight('input:a@example.test'), 3);
  for (const res of [...first.slice(1), fourth]) res.finish();
  assert.equal(limited.inFlight('input:a@example.test'), 0);
});

test('withTargetConcurrency: quien se va mientras espera no ocupa sitio; pasado el plazo de espera, 503 ACCOUNT_BUSY', async () => {
  const { passed, request, limited } = harness({ max: 1, queueMs: 80 });
  const holder = request('a1', 'a@example.test');
  const gone = request('a2', 'a@example.test');
  const next = request('a3', 'a@example.test');
  gone.emit('close');
  holder.finish();
  assert.deepEqual(passed, ['a1', 'a3'], 'el sitio pasa a la siguiente que sigue esperando');
  const late = request('a4', 'a@example.test');
  await delay(150);
  assert.equal(late.statusCode, 503);
  assert.equal(late.sent.code, 'ACCOUNT_BUSY');
  assert.equal(late.headers['Retry-After'], '1');
  assert.deepEqual(passed, ['a1', 'a3']);
  next.finish();
  assert.equal(limited.inFlight('input:a@example.test'), 0);
  request('a5', 'a@example.test');
  assert.deepEqual(passed, ['a1', 'a3', 'a5']);
});

// Escenario 3 de la prueba de carga: el inicio anónimo de OAuth publica { provider, installationId }; su cuota por objetivo
// era «google» para todo el mundo (20 inicios cada 10 min en total). El objetivo es la instalación.
test('targetIdentity: el inicio anónimo de OAuth cuenta por instalación, nunca por proveedor', () => {
  const start = installationId => ({ accountInput: { provider: 'google', installationId }, body: {} });
  assert.equal(targetIdentity(start('inst-a')), 'input:inst-a');
  assert.notEqual(targetIdentity(start('inst-a')), targetIdentity(start('inst-b')));
  assert.equal(targetIdentity({ accountInput: { provider: 'google' }, body: {} }), '');
});
