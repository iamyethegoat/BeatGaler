'use strict';

// X80-C §3 (X123/B8) · instrumentación de STATE_DIR sobre el server.js REAL (puerto P8-A inyectado). Se recorren todas
// las rutas de cuenta montadas (A, B y ciclo de vida, leídas del inventario de la app) con y sin sesión, más las rutas
// del núcleo que leen la cuenta. Garantías:
//  · ninguna petición escribe, renombra, crea ni borra nada en STATE_DIR (ni temporales ni archivos de cuentas);
//  · los centinelas inventados del antiguo almacén JSON (cuentas, sesiones, vínculos, cloud-data) no son autoridad:
//    su usuario no inicia sesión, su token no abre sesión y su instalación no se acepta (sin bypass), y quedan intactos.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

const web = { 'x-beatgaler-client': 'web' };
const SENTINEL_EMAIL = 'sentinel-json@example.test';
const SENTINEL_PASSWORD = 'sentinel json password';
const SENTINEL_TOKEN = 'sentinel-json-session-token-0123456789abcdefghij';
const SENTINEL_INSTALLATION = 'sentinel-json-installation';

// Invented files with the names and shapes of the retired JSON authority.
function sentinels(stateDir) {
  const files = {
    'accounts-data.json': { users: [{ id: 'usr_sentinel', username: 'sentinel', email: SENTINEL_EMAIL,
      passwordHash: 'sentinel-hash', passwordSalt: 'sentinel-salt', createdAt: 1 }],
    sessions: { [SENTINEL_TOKEN]: { userId: 'usr_sentinel', createdAt: 1, expiresAt: 4_102_444_800_000 } } },
    'sessions.json': { [SENTINEL_TOKEN]: { userId: 'usr_sentinel', installationId: SENTINEL_INSTALLATION } },
    'authz-session-bindings.json': { [SENTINEL_TOKEN]: { userId: 'usr_sentinel', installationId: SENTINEL_INSTALLATION } },
    'cloud-data.json': { linkedAccounts: { [SENTINEL_INSTALLATION]: { userId: 'usr_sentinel' } }, beatTopics: {} },
  };
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(stateDir, name), JSON.stringify(value));
}

function tree(dir) {
  const out = {};
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const key = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) { out[`${key}/`] = 'dir'; walk(full); }
      else out[key] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(dir);
  return out;
}

// Records every fs mutation of this process whose path is inside `dir` while armed.
function instrument(dir) {
  const root = path.resolve(dir).toLowerCase();
  const inside = target => {
    try { return path.resolve(String(target instanceof URL ? target.pathname : target)).toLowerCase().startsWith(root); }
    catch { return false; }
  };
  const writes = [];
  let armed = false;
  const restore = [];
  const wrap = (owner, name, paths = [0]) => {
    const original = owner[name];
    if (typeof original !== 'function') return;
    owner[name] = function instrumented(...args) {
      if (armed) for (const i of paths) if (args[i] !== undefined && typeof args[i] !== 'number' && inside(args[i])) writes.push(`${name} ${args[i]}`);
      return original.apply(this, args);
    };
    restore.push(() => { owner[name] = original; });
  };
  for (const name of ['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir', 'mkdtempSync',
    'mkdtemp', 'unlinkSync', 'unlink', 'rmSync', 'rm', 'rmdirSync', 'truncateSync', 'createWriteStream']) wrap(fs, name);
  for (const name of ['renameSync', 'rename', 'copyFileSync', 'copyFile', 'linkSync', 'symlinkSync']) wrap(fs, name, [0, 1]);
  for (const name of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'unlink', 'rm', 'truncate', 'open']) wrap(fs.promises, name);
  for (const name of ['rename', 'copyFile']) wrap(fs.promises, name, [0, 1]);
  const openSync = fs.openSync;
  fs.openSync = function instrumentedOpen(target, flags, ...rest) {
    if (armed && inside(target) && flags !== undefined && !/^r$|^rs$/.test(String(flags)) && flags !== fs.constants.O_RDONLY) {
      writes.push(`openSync ${target} ${flags}`);
    }
    return openSync.call(this, target, flags, ...rest);
  };
  restore.push(() => { fs.openSync = openSync; });
  return { writes, arm() { armed = true; }, disarm() { armed = false; }, restore() { for (const fn of restore) fn(); } };
}

test('STATE_DIR: the account routes write nothing there and the retired JSON files are no authority', { timeout: 180_000 }, async () => {
  let stateDir;
  let probe;
  try {
    await withCloud(async (app, request) => {
      const before = tree(stateDir);
      probe = instrument(stateDir);
      probe.arm();
      const call = (method, url, { body, headers = {} } = {}) => request(method, url, { rawWeb: true, body,
        headers: { ...web, ...headers } });
      const jar = response => Object.fromEntries([].concat(response.headers['set-cookie'] ?? [])
        .map(line => line.split(';')[0].split('=')).map(([key, ...value]) => [key, value.join('=')]));

      // No bypass: the sentinel account, its token and its installation decide nothing.
      const sentinelLogin = await call('POST', '/auth/login', { body: { email: SENTINEL_EMAIL, password: SENTINEL_PASSWORD,
        beatgalerUserId: SENTINEL_INSTALLATION } });
      assert.equal(sentinelLogin.status, 401, sentinelLogin.data);
      for (const headers of [{ authorization: `Bearer ${SENTINEL_TOKEN}` },
        { cookie: `__Host-beatgaler_session=${SENTINEL_TOKEN}; __Host-beatgaler_csrf=x`, 'x-beatgaler-csrf': 'x' }]) {
        const account = await call('POST', '/auth/account', { body: {}, headers });
        assert.equal(account.status, 401, account.data);
      }

      const login = await call('POST', '/auth/login', { body: { email: account.email, password: account.password,
        beatgalerUserId: account.beatgalerUserId } });
      assert.equal(login.status, 200, login.data);
      const cookies = jar(login);
      const live = { cookie: `__Host-beatgaler_session=${cookies['__Host-beatgaler_session']}; `
        + `__Host-beatgaler_csrf=${cookies['__Host-beatgaler_csrf']}`, 'x-beatgaler-csrf': cookies['__Host-beatgaler_csrf'] };

      // Every mounted account route, anonymous and with the live session (ending routes last).
      const ending = new Set(['/auth/logout', '/auth/sessions/revoke-all', '/auth/account/delete']);
      const routes = app.locals.beatgalerAccountModules.map(line => line.split(' :: ')[0].split(' '));
      assert.ok(routes.length >= 30, 'the whole inventory is walked');
      const ordered = [...routes.filter(([, url]) => !ending.has(url)), ...routes.filter(([, url]) => ending.has(url))];
      for (const [method, url] of ordered) {
        const target = url.replace(':provider', 'google');
        const anonymous = await call(method, target, method === 'GET' ? {} : { body: {} });
        assert.notEqual(anonymous.status, 500, `${method} ${url} anonymous ${anonymous.data}`);
        const withSession = await call(method, target, method === 'GET' ? { headers: live } : { body: {}, headers: live });
        assert.notEqual(withSession.status, 500, `${method} ${url} ${withSession.data}`);
      }
      // The core route that reads the account.
      const plan = await call('GET', '/plans/me', { headers: live });
      assert.notEqual(plan.status, 500, plan.data);

      probe.disarm();
      assert.deepEqual(probe.writes, [], 'no request writes inside STATE_DIR');
      assert.deepEqual(tree(stateDir), before, 'STATE_DIR is byte-identical: no temporaries, no account files');
    }, {
      prepare(dir) {
        stateDir = dir;
        sentinels(dir);
      },
      requestTimeoutMs: 10_000,
    });
  } finally {
    probe?.restore();
  }
});
