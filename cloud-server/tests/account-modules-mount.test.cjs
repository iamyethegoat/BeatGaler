'use strict';

// Punto de montaje de los módulos de cuentas. Montado en una app Express real; la petición prueba que la
// ruta existe y recibe la autoridad compuesta; las negativas prueban idempotencia, conflictos y autoridad cerrada.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { mountAccountModules } = require('../account-modules-mount');

const identity = (open = true) => ({ isOpen: () => open, port: { resolve() {} }, oauthFlows: { clear() {} },
  epoch: 'e'.repeat(32), actorOf: req => req.actor ?? null });

function moduleOf(name, routes, onMount = () => {}) {
  return { name, routes, mount(app, deps) {
    onMount(deps);
    for (const { method, path } of routes) app[method.toLowerCase()](path, (_req, res) => res.json({ module: name }));
  } };
}

async function call(app, method, path) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method });
    return { status: res.status, body: res.status === 200 ? await res.json() : null };
  } finally { await new Promise(resolve => server.close(resolve)); }
}

test('monta A y B una vez, con la autoridad compuesta, y devuelve el inventario dorado método/ruta/guardas', async () => {
  const app = express();
  let received;
  const inventory = mountAccountModules(app, { identity: identity(), modules: [
    moduleOf('A', [{ method: 'POST', path: '/auth/login', guards: ['containment', 'csrf', 'json', 'abuse'] }], deps => { received = deps; }),
    moduleOf('B', [{ method: 'POST', path: '/auth/mfa/enable', guards: ['session', 'csrf', 'json', 'reauth'] }]),
  ] });
  assert.deepEqual(inventory, [
    'POST /auth/login :: A :: containment > csrf > json > abuse',
    'POST /auth/mfa/enable :: B :: session > csrf > json > reauth',
  ]);
  assert.equal(received.epoch, 'e'.repeat(32));
  assert.equal(typeof received.port.resolve, 'function');
  assert.ok(Object.isFrozen(received));
  assert.deepEqual(await call(app, 'POST', '/auth/login'), { status: 200, body: { module: 'A' } });
  assert.deepEqual(await call(app, 'POST', '/auth/mfa/enable'), { status: 200, body: { module: 'B' } });
  assert.throws(() => mountAccountModules(app, { identity: identity(), modules: [moduleOf('C', [{ method: 'GET', path: '/x', guards: [] }])] }),
    /already mounted/);
});

test('rechaza autoridad cerrada, rutas duplicadas, rutas ya montadas y rutas declaradas que no se montan', () => {
  const route = { method: 'POST', path: '/auth/login', guards: ['csrf'] };
  assert.throws(() => mountAccountModules(express(), { identity: identity(false), modules: [moduleOf('A', [route])] }), /open PostgreSQL/);
  assert.throws(() => mountAccountModules(express(), { identity: identity(), modules: [moduleOf('A', [route]), moduleOf('B', [route])] }),
    /declared by A and B/);
  const legacy = express();
  legacy.post('/auth/login', (_req, res) => res.end());
  assert.throws(() => mountAccountModules(legacy, { identity: identity(), modules: [moduleOf('A', [route])] }), /already mounted before A/);
  const lazy = { name: 'A', routes: [route], mount() {} };
  assert.throws(() => mountAccountModules(express(), { identity: identity(), modules: [lazy] }), /not mounted: POST \/auth\/login/);
  assert.throws(() => mountAccountModules(express(), { identity: identity(), modules: [moduleOf('A', [{ ...route, guards: [''] }])] }),
    /invalid route/);
});

test('routerModule adapta las fábricas de A/B (express.Router) y exige su inventario de guardas ruta a ruta', async () => {
  const { routerModule } = require('../account-modules-mount');
  const router = express.Router();
  router.post('/auth/mfa/setup', (_req, res) => res.json({ ok: true }));
  router.get('/auth/oauth/:provider/callback', (_req, res) => res.json({ ok: true }));
  const guards = { 'POST /auth/mfa/setup': ['I', 'A', 'S!', 'CSRF', 'P256', 'B', 'Q'],
    'GET /auth/oauth/:provider/callback': ['I', 'A', 'F'] };
  const app = express();
  const inventory = mountAccountModules(app, { identity: identity(), modules: [routerModule('B', router, guards)] });
  assert.deepEqual(inventory, ['GET /auth/oauth/:provider/callback :: B :: I > A > F',
    'POST /auth/mfa/setup :: B :: I > A > S! > CSRF > P256 > B > Q']);
  assert.equal((await call(app, 'POST', '/auth/mfa/setup')).status, 200);
  assert.throws(() => routerModule('B', router, { 'POST /auth/mfa/setup': ['I'] }), /unlisted: GET \/auth\/oauth/);
  assert.throws(() => routerModule('B', router, { ...guards, 'POST /auth/reauth': ['I'] }), /absent: POST \/auth\/reauth/);
  assert.throws(() => routerModule('B', () => {}, guards), /not an Express router/);
});
