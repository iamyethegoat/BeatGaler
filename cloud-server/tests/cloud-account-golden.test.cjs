'use strict';

// X80-C §2.5 / §3 (unión 2, U1). Golden HTTP over the REAL server.js, with the P8-A memory port injected explicitly
// into its composition (cloud-authority-boot.injectAccountAuthorityForTests). Per method and route of A and B:
//   429 IP before the parser · 401 session before CSRF · 403 CSRF before the parser · 413/400 before the target quota ·
//   429 target quota with Retry-After.
// Also: the mounted inventory, mounting twice fails, `json` is refused before listening, and the injection is refused
// in production.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

const web = { 'x-beatgaler-client': 'web' };
const installation = account.beatgalerUserId;
const huge = { padding: 'x'.repeat(300 * 1024) };

// Session routes of A and B with a body their phase B accepts (the target quota then decides).
const sessionRoutes = {
  '/auth/session': { beatgalerUserId: installation },
  '/auth/account': {},
  '/auth/lifecycle/status': {},
  '/auth/security/notifications': {},
  '/auth/sessions': {},
  '/auth/sessions/revoke': { session_id: 'ses_unknown' },
  '/auth/sessions/revoke-all': {},
  '/auth/logout': {},
  '/telegram/disconnect': { beatgalerUserId: installation },
  '/auth/password/change': { currentPassword: account.password, newPassword: 'replacement secret' },
  '/auth/mfa/setup': {},
  '/auth/mfa/enable': {},
  '/auth/mfa/disable': {},
  '/auth/mfa/recovery/regenerate': {},
  '/auth/reauth': {},
  '/auth/oauth/disconnect': { provider: 'google' },
  '/auth/email/change/start': { email: 'changed@example.test' },
  '/auth/email/change/resend': {},
  '/auth/email/change/confirm': {},
  '/auth/email/app-link': {},
  '/auth/account/export': {},
  '/auth/account/delete': {},
};
// Public routes whose target quota runs on a valid body (email or input).
const publicRoutes = {
  '/auth/login': { email: account.email, password: 'wrong password', beatgalerUserId: installation },
  '/auth/register': { email: 'new@example.test', username_base: 'new_member', password: 'new member password' },
  '/auth/password/reset/request': { email: account.email },
};
// Every other POST: only the IP stage is checked here (its later stages need a signup cookie, a flow or a token).
const otherPosts = ['/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status', '/auth/password/reset/complete',
  '/auth/oauth/start', '/auth/oauth/poll', '/auth/email/verification/request', '/auth/email/verification/confirm',
  '/auth/email/change'];

const EXPECTED_INVENTORY = [
  ...Object.keys(sessionRoutes), ...Object.keys(publicRoutes), ...otherPosts,
].map(route => `POST ${route}`).concat('GET /auth/oauth/:provider/callback').sort();

function cookiesOf(response) {
  const jar = {};
  for (const line of [].concat(response.headers['set-cookie'] ?? [])) {
    const [pair] = line.split(';');
    const index = pair.indexOf('=');
    jar[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return jar;
}

test('golden §2.5 on the real server.js with the injected memory port', { timeout: 180_000 }, async () => {
  await withCloud(async (app, request, memory) => {
    const { quotas } = memory;
    const call = (url, { body, headers = {} } = {}) => request('POST', url, { rawWeb: true, body, headers: { ...web, ...headers } });

    // Inventory: every route of A and B mounted once, each with its declared guards.
    const inventory = app.locals.beatgalerAccountModules.map(line => line.split(' :: ')[0]).sort();
    assert.deepEqual(inventory, EXPECTED_INVENTORY);
    // Mounting twice fails, on the very app that serves.
    const { mountAccountModules } = require('../account-modules-mount');
    const again = { name: 'again', routes: [{ method: 'post', path: '/auth/again', guards: ['x'] }], mount() {} };
    assert.throws(() => mountAccountModules(app, { identity: memory.authority, modules: [again] }),
      { code: 'ACCOUNT_MODULE_MOUNT_INVALID', message: /already mounted on this app/ });

    const login = await call('/auth/login', { body: { email: account.email, password: account.password, beatgalerUserId: installation } });
    assert.equal(login.status, 200, login.data);
    const jar = cookiesOf(login);
    const session = jar['__Host-beatgaler_session'];
    const csrf = jar['__Host-beatgaler_csrf'];
    assert.ok(session && csrf, 'login must set the Web session cookies');
    const live = { cookie: `__Host-beatgaler_session=${session}; __Host-beatgaler_csrf=${csrf}`, 'x-beatgaler-csrf': csrf };
    const badCsrf = { cookie: live.cookie, 'x-beatgaler-csrf': 'not-the-cookie' };
    const deadSession = { cookie: `__Host-beatgaler_session=${'z'.repeat(43)}; __Host-beatgaler_csrf=x`, 'x-beatgaler-csrf': 'y' };

    const reset = () => { quotas.calls.length = 0; quotas.deny.clear(); };
    const json = response => (response.headers['content-type']?.includes('application/json') ? JSON.parse(response.data) : null);

    for (const route of [...Object.keys(sessionRoutes), ...Object.keys(publicRoutes), ...otherPosts]) {
      // 429 IP: before the fields, the session, CSRF and the parser; only the IP bucket is charged.
      reset();
      quotas.deny.add(`${route}:ip`);
      const ip = await call(route, { body: '{', headers: badCsrf });
      assert.equal(ip.status, 429, `${route} IP`);
      assert.equal(json(ip).code, 'AUTH_RATE_LIMITED', route);
      assert.ok(Number(ip.headers['retry-after']) >= 1, `${route} Retry-After`);
      assert.deepEqual(quotas.calls, [`${route}:ip`], `${route} only the IP bucket`);
    }

    for (const [route, body] of Object.entries(sessionRoutes)) {
      // Without any credential a required session is never an anonymous actor.
      reset();
      const anonymous = await call(route, { body });
      assert.equal(anonymous.status, 401, `${route} anonymous`);
      assert.equal(json(anonymous).code, 'SESSION_INVALID', route);
      // 401 session before CSRF (and before the parser).
      reset();
      const unauthenticated = await call(route, { body: '{', headers: deadSession });
      assert.equal(unauthenticated.status, 401, `${route} 401 before CSRF`);
      assert.equal(json(unauthenticated).code, 'SESSION_INVALID', route);
      // 403 CSRF before the parser (POST /auth/session is the explicit exemption of A).
      if (route !== '/auth/session') {
        reset();
        const forged = await call(route, { body: '{', headers: badCsrf });
        assert.equal(forged.status, 403, `${route} CSRF`);
        assert.equal(json(forged).code, 'CSRF_REQUIRED', route);
      }
      // 400 / 413 before the target quota: a denied target is never consulted.
      reset();
      quotas.deny.add(`${route}:target`);
      const malformed = await call(route, { body: '{', headers: live });
      assert.equal(malformed.status, 400, `${route} 400`);
      const oversized = await call(route, { body: huge, headers: live });
      assert.equal(oversized.status, 413, `${route} 413`);
      assert.ok(!quotas.calls.some(scope => scope.endsWith(':target')), `${route} target after the parser`);
      // 429 target quota with Retry-After, before the command.
      const limited = await call(route, { body, headers: live });
      assert.equal(limited.status, 429, `${route} target 429 ${limited.data}`);
      assert.equal(json(limited).code, 'AUTH_RATE_LIMITED', route);
      assert.ok(Number(limited.headers['retry-after']) >= 1, `${route} target Retry-After`);
      assert.ok(quotas.calls.includes(`${route}:target`), `${route} charges its target`);
    }

    for (const [route, body] of Object.entries(publicRoutes)) {
      reset();
      quotas.deny.add(`${route}:target`);
      assert.equal((await call(route, { body: '{' })).status, 400, `${route} 400`);
      assert.equal((await call(route, { body: huge })).status, 413, `${route} 413`);
      assert.ok(!quotas.calls.some(scope => scope.endsWith(':target')), `${route} target after the parser`);
      const limited = await call(route, { body });
      assert.equal(limited.status, 429, `${route} target 429 ${limited.data}`);
      assert.ok(Number(limited.headers['retry-after']) >= 1, `${route} target Retry-After`);
    }

    // The same session still works afterwards: no check above reached a command that ends it.
    reset();
    const account2 = await call('/auth/account', { body: {}, headers: live });
    assert.equal(account2.status, 200, account2.data);
    assert.equal(JSON.parse(account2.data).user.id, account.id);

    // U3a: the Direct containment of server.js is mounted on the core routes. It names the installation from the
    // session the resolver accepted (never from the body), so a ticket request without one is served for its own.
    const ticket = await request('POST', '/events/ticket', { rawWeb: true, body: {}, headers: { ...web, ...live } });
    assert.equal(ticket.status, 200, ticket.data);
  }, {
    prepare() {
      Object.assign(process.env, { BEATGALER_AUTH_RATE_IP_MAX: '100000', BEATGALER_AUTH_RATE_ACCOUNT_MAX: '100000',
        BEATGALER_AUTH_RATE_TENANT_MAX: '100000' });
    },
  });
});

test('server.js refuses the json authority before anything listens', () => {
  const cloudDir = path.resolve(__dirname, '..');
  const result = spawnSync(process.execPath, ['-e', [
    "require('express').application.listen = () => { console.log('LISTENED'); process.exit(3); };",
    "require('./server');",
  ].join('\n')], {
    cwd: cloudDir, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, NODE_ENV: 'development', BEATGALER_CONTROL_PLANE_AUTHORITY: 'json',
      BEATGALER_POSTGRES_ENABLED: 'false', BEATGALER_STATE_DIR: path.join(require('node:os').tmpdir(), 'bg-u1-json-refused') },
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /LISTENED/);
  assert.match(result.stderr, /ACCOUNT_AUTHORITY_JSON_RETIRED/);
});

test('the memory authority cannot be injected in production', () => {
  const { injectAccountAuthorityForTests, takeAccountAuthorityBoot, bootAccountAuthority } = require('../cloud-authority-boot');
  assert.throws(() => injectAccountAuthorityForTests(async () => ({}), { NODE_ENV: 'production' }),
    { code: 'ACCOUNT_AUTHORITY_INJECTION_REFUSED' });
  injectAccountAuthorityForTests(async () => ({}), { NODE_ENV: 'test' });
  assert.throws(() => takeAccountAuthorityBoot({ NODE_ENV: 'production' }), { code: 'ACCOUNT_AUTHORITY_INJECTION_REFUSED' });
  assert.equal(takeAccountAuthorityBoot({ NODE_ENV: 'test' }), bootAccountAuthority, 'an injection is consumed once');
});
