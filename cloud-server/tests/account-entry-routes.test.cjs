'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('../node_modules/express');
const { createAccountEntryRoutes } = require('../account-entry-routes');
const { createSessionAuthority, requestSession } = require('../session-authority');
const { createSessionSecurityRuntime, SESSION_COOKIE, CSRF_COOKIE } = require('../session-security');
const { createAuthAbuseControls } = require('../auth-abuse-controls');
const { createDurableAuthAbuseControls } = require('../auth-durable-abuse-controls');
const { sha256String } = require('../auth-helpers');
const { createEventStreams } = require('../cloud-event-streams');
const { createIdentityAccountMfa } = require('../identity-account-mfa');
const { createPostgresAccounts } = require('../identity-accounts');
const { createPublicDeliveryWindow } = require('../identity-account-delivery');
const { hashPassword } = require('../password-kdf');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');

const email = 'member@example.test';
const web = { 'x-beatgaler-client': 'web' };
const initialPassword = 'first secret';
const derive = async (secret, salt) => sha256String(secret + ':' + salt).repeat(2);
const deferred = () => Promise.withResolvers();
const cookieAuth = token => ({ ...web, cookie: SESSION_COOKIE + '=' + token + '; ' + CSRF_COOKIE + '=same',
  'x-beatgaler-csrf': 'same' });
const failure = code => Object.assign(new Error('private SQL detail'), { code, sqlState: '42P01' });
const signupCookie = { ...web, cookie: '__Host-beatgaler_signup=psu_a.sc_verified' };

async function fixture(t, overrides = {}) {
  const f = createMemoryFixture();
  const salt = '1'.repeat(32);
  const userId = f.seed.user({ username: 'member#1234', email, password: {
    hash: await (overrides.seedDerive ?? derive)(initialPassword, salt), salt, algorithm: 'scrypt-v1',
  } });
  f.seed.vault(userId, { chatId: -100123, title: 'Private library' });
  const calls = [];
  const denied = new Set();
  async function open(port) {
    const accounts = { ...port.accounts, signupGate: async () => ({ blocked: false }), ...overrides.accounts };
    const sessions = createSessionAuthority({
      ...port.sessions,
      resolve(hash) { calls.push('resolve'); return port.sessions.resolve(hash); },
      async list(id) {
        const rows = await port.sessions.list(id);
        await overrides.afterList?.();
        return rows;
      },
      accounts,
    });
    const token = await sessions.issue({ userId, proof: { userId, generation: '1', kind: 'password' }, installationId: 'inst-a' });
    const security = createSessionSecurityRuntime({ sessions });
    const store = {
      async consume(scope) {
        calls.push(scope);
        if (denied.has('fault')) throw failure('42P01');
        return { allowed: !denied.has(scope), retryAfterMs: 2500 };
      },
      async cleanupExpired() {},
    };
    const app = express();
    app.disable('x-powered-by');
    app.use(security.cors);
    overrides.configureApp?.(app);
    const streams = createEventStreams({ sessions, safeRequestId: value => value,
      authenticatedInstallation(req) {
        const { record } = requestSession(req);
        return { beatgalerUserId: record.installation_id };
      } });
    app.post('/beatgaler-api/events/ticket', security.requestMiddleware, security.requireSession, streams.issueTicket);
    app.get('/beatgaler-api/events', streams.open);
    app.use('/beatgaler-api', createAccountEntryRoutes({
      sessions, security, durable: createDurableAuthAbuseControls({ env: {}, store }),
      memory: createAuthAbuseControls({ env: { BEATGALER_AUTH_RATE_IP_MAX: '10000',
        BEATGALER_AUTH_RATE_ACCOUNT_MAX: '10000', BEATGALER_AUTH_RATE_TENANT_MAX: '10000' }, sleep: async () => {} }),
      ensureVault: async () => ({ telegram_chat_id: -100123 }),
      provePassword: async candidate => ({ userId: candidate.userId, generation: candidate.generation, kind: 'password' }),
      resolveUserPlan: async () => 'test',
      registrationOpen: () => true,
      deliveryConfigured: true,
      derivePassword: derive,
      ...overrides.dependencies,
    }));
    app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Test route failure.' }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/beatgaler-api';
    async function post(path, data, headers = {}) {
      const response = await fetch(base + path,
        { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
          body: typeof data === 'string' ? data : JSON.stringify(data), signal: AbortSignal.timeout(5000) });
      return { status: response.status, headers: response.headers, body: await response.json() };
    }
    return { post, sessions, token, base };
  }
  return { ...await open(f.port), open: () => open(f.reopen()), userId, calls, denied, seed: f.seed, advance: f.advance };
}

const signup = { email: 'new@example.test', username_base: 'new_member', password: 'new member password' };
const publicCases = [
  ['/auth/register', signup, web],
  ['/auth/signup/verify', { code: '123456' }, signupCookie],
  ['/auth/signup/resend', {}, signupCookie],
  ['/auth/signup/status', {}, signupCookie],
  ['/auth/login', { email, password: initialPassword, beatgalerUserId: 'inst-a' }, web],
  ['/auth/password/reset/request', { email }, web],
  ['/auth/password/reset/complete', { email, code: '123-456', newPassword: 'replacement' }, web],
];
const protectedCases = [
  ['/auth/session', { beatgalerUserId: 'inst-a' }],
  ['/auth/account', {}],
  ['/auth/lifecycle/status', {}],
  ['/auth/security/notifications', {}],
  ['/auth/sessions', {}],
  ['/auth/sessions/revoke', { session_id: 'ses_x' }],
  ['/auth/sessions/revoke-all', {}],
  ['/auth/logout', {}],
  ['/telegram/disconnect', { beatgalerUserId: 'inst-a' }],
  ['/auth/password/change', { currentPassword: initialPassword, newPassword: 'replacement' }],
];

test('HTTP B charges IP before parsing, session before CSRF, and parsing before target', async t => {
  const f = await fixture(t);
  for (const [path, valid, headers = cookieAuth(f.token)] of [...publicCases, ...protectedCases]) {
    const ip = path + ':ip';
    const target = path + ':target';
    const hit = async (body, requestHeaders = headers) => {
      f.calls.length = 0;
      const result = await f.post(path, body, requestHeaders);
      assert.equal(f.calls.filter(item => item === ip).length, 1, path);
      return result;
    };

    f.denied.add(ip);
    assert.equal((await hit('{')).status, 429, path);
    assert.deepEqual(f.calls, [ip], path);
    f.denied.delete(ip);
    assert.equal((await hit('{', { ...headers, authorization: 'Bearer ' + 'x'.repeat(512) })).status, 400, path);
    assert.deepEqual(f.calls, [ip], path);

    if (protectedCases.some(([name]) => name === path)) {
      const withoutCsrf = { ...headers, 'x-beatgaler-csrf': 'bad' };
      const revoked = await hit('{', { ...cookieAuth('revoked'), 'x-beatgaler-csrf': 'bad' });
      assert.equal(revoked.status, 401, path);
      assert.equal(revoked.body.code, 'SESSION_INVALID', path);
      // The rejected Web credential is answered by the resolver itself: it clears both cookies before CSRF is read.
      assert.deepEqual(revoked.headers.getSetCookie().filter(value => /Max-Age=0/.test(value))
        .map(value => value.split('=')[0]).sort(), [CSRF_COOKIE, SESSION_COOKIE].sort(), path);
      assert.deepEqual(f.calls, [ip, 'resolve'], path);
      if (path !== '/auth/session') {
        assert.equal((await hit('{', withoutCsrf)).status, 403, path);
        assert.deepEqual(f.calls, [ip, 'resolve'], path);
      }
    }

    assert.equal((await hit('{')).status, 400, path);
    assert.ok(!f.calls.includes(target), path);
    assert.equal((await hit(JSON.stringify({ huge: 'x'.repeat(262144) }))).status, 413, path);
    assert.ok(!f.calls.includes(target), path);
    if (path === '/auth/sessions/revoke') {
      assert.equal((await hit({ session_id: 'ses_x', padding: 'x'.repeat(16384) })).status, 413, path);
      assert.ok(!f.calls.includes(target), path);
    }

    if (path === '/auth/password/reset/complete') continue; // This route limits by IP, with no account target.
    f.denied.add(target);
    const limited = await hit(valid);
    assert.equal(limited.status, 429, path);
    assert.equal(limited.headers.get('retry-after'), '3', path);
    assert.equal(f.calls.filter(item => item === target).length, 1, path);
    f.denied.delete(target);
  }
});

test('CORS preflight adds the Web and CSRF headers and restricts credentialed responses to explicit origins', async t => {
  const origin = 'https://web.example.test';
  const f = await fixture(t, { configureApp(app) {
    app.options('/beatgaler-api/auth/account', (req, res) => {
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Allow-Origin', req.get('origin') === origin ? origin : '*');
      res.sendStatus(204);
    });
  } });
  for (const candidate of [origin, 'https://other.example.test']) {
    const response = await fetch(f.base + '/auth/account', { method: 'OPTIONS', headers: {
      origin: candidate, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, x-beatgaler-client, x-beatgaler-csrf',
    } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), candidate === origin ? origin : '*');
    assert.equal(response.headers.get('access-control-allow-credentials'), candidate === origin ? 'true' : null);
    assert.equal(response.headers.get('access-control-allow-headers'), 'Content-Type, X-BeatGaler-Client, X-BeatGaler-CSRF');
  }
});

test('durable outage stops before session resolution and never exposes provider or SQL errors', async t => {
  const f = await fixture(t);
  f.denied.add('fault');
  const result = await f.post('/auth/account', '{', cookieAuth('invalid'));
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'AUTH_RATE_LIMIT_STORE_UNAVAILABLE');
  assert.deepEqual(f.calls, ['/auth/account:ip']);
  assert.deepEqual(result.headers.getSetCookie(), []);
});

test('password rotation survives across independent runtimes and preserves the other session', async t => {
  const a = await fixture(t);
  const b = await a.open();
  const headers = cookieAuth(a.token);
  const change = await a.post('/auth/password/change', { currentPassword: initialPassword, newPassword: 'replacement' }, headers);
  assert.equal(change.status, 200);
  assert.equal(change.body.session_rotated, true);
  assert.equal(change.body.token, undefined);
  const cookie = change.headers.getSetCookie().find(value => value.startsWith(SESSION_COOKIE + '='));
  assert.match(cookie, /Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict/);
  const replacement = cookie.split(';')[0].slice(SESSION_COOKIE.length + 1);
  assert.equal((await b.post('/auth/account', {}, headers)).status, 401);
  assert.equal((await b.post('/auth/account', {}, cookieAuth(replacement))).status, 200);
  assert.equal((await a.post('/auth/account', {}, cookieAuth(b.token))).status, 200);
});

test('login and password change use real asynchronous scrypt and persist the new salt and hash', async t => {
  const sync = t.mock.method(crypto, 'scryptSync', () => assert.fail('request used synchronous scrypt'));
  const mfa = createIdentityAccountMfa({ keyring: { key: Buffer.alloc(32, 9), keyVersion: 1 } });
  const f = await fixture(t, { seedDerive: hashPassword, dependencies: {
    provePassword: mfa.provePassword, derivePassword: hashPassword,
  } });
  const login = password => f.post('/auth/login', { email, password, beatgalerUserId: 'inst-a' }, web);
  assert.equal((await login(initialPassword)).status, 200);
  assert.equal((await login('incorrect')).status, 401);
  const headers = cookieAuth(f.token);
  const change = (currentPassword, newPassword) => f.post('/auth/password/change', { currentPassword, newPassword }, headers);
  assert.equal((await change('incorrect', 'new password')).status, 401);
  assert.equal((await change(initialPassword, 'short')).status, 400);
  assert.equal((await change(initialPassword, 'new password')).status, 200);
  assert.equal((await login(initialPassword)).status, 401);
  assert.equal((await login('new password')).status, 200);
  sync.mock.restore();
  const stored = await f.sessions.accounts.loginCandidate(email);
  assert.notEqual(stored.salt, '1'.repeat(32));
  assert.equal(stored.hash, crypto.scryptSync('new password', Buffer.from(stored.salt, 'hex'), 64).toString('hex'));
});

test('R2: every login denial keeps the public contract of main, and a username never reaches the account', async t => {
  const mfa = createIdentityAccountMfa({ keyring: { key: Buffer.alloc(32, 9), keyVersion: 1 } });
  const looked = [];
  const f = await fixture(t, { seedDerive: hashPassword, dependencies: { provePassword: mfa.provePassword, derivePassword: hashPassword } });
  const port = f.sessions.accounts;
  const loginCandidate = port.loginCandidate.bind(port);
  port.loginCandidate = address => { looked.push(address); return loginCandidate(address); };
  const denied = { error: 'Invalid email or password.' };
  const login = body => f.post('/auth/login', { password: initialPassword, beatgalerUserId: 'inst-a', ...body }, web);
  for (const body of [{ email, password: 'incorrect' }, { email: 'nobody@example.test' }]) {
    const answer = await login(body);
    assert.deepEqual([answer.status, answer.body, answer.headers.getSetCookie()], [401, denied, []]);
  }
  for (const body of [{ identifier: 'member#1234' }, { email: 'member#1234' }, {}]) {
    const answer = await login(body);
    assert.deepEqual([answer.status, answer.body, answer.headers.getSetCookie()],
      [401, { ...denied, code: 'EMAIL_LOGIN_REQUIRED' }, []]);
  }
  assert.deepEqual(looked, [email, 'nobody@example.test']);
});

test('E5: /telegram/disconnect answers 403 when the installation is no longer of this account (held by another or by none)', async t => {
  const f = await fixture(t);
  const headers = cookieAuth(f.token);
  const other = f.seed.user({ username: 'other#0001', email: 'other@example.test' });
  f.seed.installation(other, 'inst-a');
  const foreign = await f.post('/telegram/disconnect', { beatgalerUserId: 'inst-a' }, headers);
  assert.deepEqual([foreign.status, foreign.body], [403, { error: 'This installation is not authorized for the signed-in account.' }]);
  f.seed.installation(f.userId, 'inst-a');
  const own = await f.post('/telegram/disconnect', { beatgalerUserId: 'inst-a' }, headers);
  assert.deepEqual([own.status, own.body], [200, { ok: true }]);
  const gone = await f.post('/telegram/disconnect', { beatgalerUserId: 'inst-a' }, headers);
  assert.deepEqual([gone.status, gone.body], [403, { error: 'This installation is not authorized for the signed-in account.' }]);
});

test('lifecycle status and the account carry email_verified_at from the port (ISO date or null)', async t => {
  const f = await fixture(t);
  const headers = cookieAuth(f.token);
  const status = await f.post('/auth/lifecycle/status', {}, headers);
  assert.equal(status.status, 200);
  assert.equal(status.body.email_verified, true);
  assert.match(status.body.email_verified_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const account = await f.post('/auth/account', {}, headers);
  assert.equal(account.status, 200);
  assert.equal(account.body.user.email_verified_at, status.body.email_verified_at);
});

test('/auth/session renews the session in use and gives a browser that lost its storage the installation it holds', async t => {
  const DAY = 24 * 60 * 60 * 1000;
  const f = await fixture(t);
  const restore = body => f.post('/auth/session', body, cookieAuth(f.token));
  const current = async () => (await f.post('/auth/sessions', {}, cookieAuth(f.token))).body.sessions.find(row => row.current);
  const signedIn = Date.parse((await current()).expires_at);

  f.advance(20 * DAY);
  const adopted = await restore({ beatgalerUserId: 'inst-fresh', adoptInstallation: true });
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.installation_id, 'inst-a', 'the installation the session holds');
  assert.equal((await f.sessions.resolve(sha256String(f.token))).installation_id, 'inst-a');
  const renewed = await current();
  assert.equal(Date.parse(renewed.expires_at), Date.parse(renewed.last_seen_at) + 30 * DAY);
  assert.equal(Date.parse(renewed.expires_at), signedIn + 20 * DAY);

  // Without the request, or once the account no longer holds that installation, the browser's own id is linked as before.
  assert.equal((await restore({ beatgalerUserId: 'inst-b' })).body.installation_id, 'inst-b');
  assert.equal((await f.post('/telegram/disconnect', { beatgalerUserId: 'inst-b' }, cookieAuth(f.token))).status, 200);
  assert.equal((await restore({ beatgalerUserId: 'inst-c', adoptInstallation: true })).body.installation_id, 'inst-c');
});

test('a password change paused in KDF rechecks the actor after another runtime revokes it', async t => {
  const entered = deferred();
  const release = deferred();
  const a = await fixture(t, { dependencies: { derivePassword: async (secret, salt) => {
    if (secret === 'replacement') { entered.resolve(); await release.promise; }
    return derive(secret, salt);
  } } });
  const b = await a.open();
  const change = a.post('/auth/password/change', { currentPassword: initialPassword, newPassword: 'replacement' }, cookieAuth(a.token));
  await Promise.race([entered.promise, change.then(() => assert.fail('change did not reach KDF'))]);
  try {
    const { body: { sessions } } = await b.post('/auth/sessions', {}, cookieAuth(b.token));
    const target = sessions.find(session => !session.current);
    const revoked = await b.post('/auth/sessions/revoke', { session_id: target.id }, cookieAuth(b.token));
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.current_revoked, false);
  } finally { release.resolve(); }
  const rejected = await change;
  assert.equal(rejected.status, 401);
  assert.equal(rejected.body.code, 'SESSION_INVALID');
  assert.ok(rejected.headers.getSetCookie().every(value => value.includes('Max-Age=0')));
});

test('revoking another session rechecks the original actor after target lookup', async t => {
  let afterList;
  const a = await fixture(t, { afterList: () => afterList?.() });
  const b = await a.open();
  const headers = cookieAuth(a.token);
  const { body: { sessions } } = await a.post('/auth/sessions', {}, headers);
  const target = sessions.find(row => !row.current);
  afterList = () => b.sessions.revoke({
    actor: { userId: a.userId, sessionHash: sha256String(b.token) },
    target: sha256String(a.token),
  });
  const refused = await a.post('/auth/sessions/revoke', { session_id: target.id }, headers);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, 'SESSION_INVALID');
  assert.equal((await b.post('/auth/account', {}, cookieAuth(b.token))).status, 200);
});

test('reset request returns the same 202 when its 1200 ms command expires', async t => {
  const commands = [];
  const f = await fixture(t, {
    accounts: { async requestReset(input) { commands.push(input); throw failure('IDENTITY_TX_TIMEOUT'); } },
    dependencies: {},
  });
  const result = await f.post('/auth/password/reset/request', { email }, web);
  assert.equal(result.status, 202);
  assert.equal(result.body.message, 'If an account matches, password reset instructions will be sent.');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].email, email);
  assert.ok(commands[0].timeoutMs > 0 && commands[0].timeoutMs <= 1200);
  assert.deepEqual(result.headers.getSetCookie(), []);
});

test('both public mail commands spend the same budget on pool checkout and never start late work', async t => {
  const checkouts = [];
  let transactions = 0;
  let queries = 0;
  let releases = 0;
  const alerts = [];
  const { accounts } = createPostgresAccounts({
    keyring: { key: crypto.randomBytes(32), keyVersion: 1 },
    signupPepper: 'test-only-password-budget',
    pool: { connect() { const slot = deferred(); checkouts.push(slot); return slot.promise; } },
    transactions: { async run() { transactions += 1; } },
  });
  const deliveryWindow = createPublicDeliveryWindow({ now: performance.now.bind(performance),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)), deliveryConfigured: true,
    alert: code => alerts.push(code),
  });
  const f = await fixture(t, {
    accounts: { requestReset: accounts.requestReset },
    dependencies: { deliveryWindow },
    configureApp(app) {
      app.post('/beatgaler-api/test-verification-window', async (_req, res) => {
        const result = await deliveryWindow('email_verification', ({ remainingMs }) =>
          accounts.requestVerification({ email, timeoutMs: Math.floor(remainingMs()) }));
        res.status(result.status).json(result.body);
      });
    },
  });
  const [reset, verification] = await Promise.all([
    f.post('/auth/password/reset/request', { email }, web),
    f.post('/test-verification-window', {}, web),
  ]);
  assert.equal(reset.status, 202);
  assert.equal(verification.status, 202);
  assert.deepEqual(alerts, ['PUBLIC_DELIVERY_FAILED', 'PUBLIC_DELIVERY_FAILED']);
  assert.equal(checkouts.length, 2);
  const client = { async query() { queries += 1; return { rows: [] }; }, release() { releases += 1; } };
  for (const checkout of checkouts) checkout.resolve(client);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases, 2);
  assert.equal(queries, 0);
  assert.equal(transactions, 0);
});

test('both mail writers give the transaction only the budget remaining after the lookup', async () => {
  const { accounts } = createPostgresAccounts({
    keyring: { key: crypto.randomBytes(32), keyVersion: 1 },
    signupPepper: 'test-only-password-budget',
    pool: { async connect() { return {
      async query({ text }) {
        await new Promise(resolve => setTimeout(resolve, 25));
        return { rows: [text.includes('clock_timestamp()') ? { now: Date.now() } : { userId: 'member', email }] };
      },
      release() {},
    }; } },
    transactions: { async run(_work, options) {
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 1175);
      assert.equal(options.maxAttempts, 1);
      throw failure('IDENTITY_TX_TIMEOUT');
    } },
  });
  for (const request of [accounts.requestReset, accounts.requestVerification]) {
    await assert.rejects(request({ email, timeoutMs: 1200 }), { code: 'IDENTITY_TX_TIMEOUT' });
  }
});

test('signup KDF can outlast the write budget without ever borrowing a transaction', async t => {
  const started = deferred();
  const resume = deferred();
  const writes = [];
  const now = Date.now();
  const { accounts } = createPostgresAccounts({
    keyring: { key: crypto.randomBytes(32), keyVersion: 1 },
    signupPepper: 'test-only-signup-budget',
    commandOptions: { timeoutMs: 100 },
    async derivePassword(secret, salt) {
      started.resolve();
      await resume.promise;
      return derive(secret, salt);
    },
    pool: { async query(text) {
      return { rows: text.includes('clock_timestamp()') ? [{ now }] : [] };
    } },
    transactions: { async run(work, options) {
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 100);
      return work({ async query(text) {
        if (text.startsWith('INSERT')) writes.push(text.split(' ')[2]);
        if (text.includes('hashtext')) return { rows: [{ hash: 1 }] };
        return { rowCount: 1, rows: text.includes('clock_timestamp()') ? [{ now }] : [] };
      } });
    } },
  });
  const f = await fixture(t, { accounts: {
    register: accounts.register,
    signupStatus: async () => ({ status: 'DELIVERY_PENDING', expires_at: new Date(now + 60000) }),
  } });
  const request = f.post('/auth/register', signup, web);
  await Promise.race([started.promise, request.then(() => assert.fail('signup did not reach the KDF'))]);
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(writes, []);
  } finally { resume.resolve(); }
  const result = await request;
  assert.equal(result.status, 202);
  assert.ok(result.body.signup_id);
  assert.deepEqual(writes, ['pending_signups', 'auth_delivery_outbox']);
});

test('logout closes an open stream when the authority confirms revocation', async t => {
  const f = await fixture(t);
  const headers = cookieAuth(f.token);
  const { body: { ticket } } = await f.post('/events/ticket', {}, headers);
  const stream = await fetch(f.base + '/events?beatgalerUserId=inst-a&ticket=' + ticket, { signal: AbortSignal.timeout(4000) });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString('utf8'), /event: ready/);
  assert.equal((await f.post('/auth/logout', {}, headers)).status, 200);
  const closed = await Promise.race([reader.read(), new Promise(resolve => {
    const timeout = setTimeout(() => resolve({ done: false }), 750);
    timeout.unref();
  })]);
  assert.equal(closed.done, true);
});

test('signup with no created continuation gives a generic 202 with no cookie or ID', async t => {
  const requests = [];
  const f = await fixture(t, { accounts: { register: async input => { requests.push(input); return { created: false }; } } });
  const a = await f.post('/auth/register', signup, web);
  f.denied.add('/auth/register:email');
  const b = await f.post('/auth/register', signup, web);
  assert.deepEqual(a.body, b.body);
  for (const response of [a, b]) {
    assert.equal(response.status, 202);
    assert.equal(response.body.signup_id, undefined);
    assert.deepEqual(response.headers.getSetCookie(), []);
  }
  assert.deepEqual(requests.map(request => request.mailAllowed), [true, false]);
});

test('uncertain vault creation retains the signup concession and sends no session', async t => {
  const seen = [];
  const f = await fixture(t, {
    accounts: {
      async verifySignup(input) { seen.push(input); return { status: 'VERIFIED', verified: true }; },
      async claimSignup(input) {
        seen.push(input);
        return { status: 'PROVISIONING', userId: 'usr_a', signupId: input.signupId, activationId: 'attempt-a' };
      },
      async failSignup() { assert.fail('uncertain creation must retain the concession'); },
      async finishSignup() { assert.fail('uncertain creation cannot issue a session'); },
    },
    dependencies: {
      async ensureVault(input) { seen.push(input); throw failure('VAULT_REVIEW_REQUIRED'); },
    },
  });
  const result = await f.post('/auth/signup/verify', { code: '123456' }, signupCookie);
  assert.equal(result.status, 202);
  assert.equal(result.body.status, 'PROVISIONING');
  assert.deepEqual(result.headers.getSetCookie(), []);
  assert.deepEqual(seen, [
    { signupId: 'psu_a', continuation: 'sc_verified', mailAllowed: true, challenge: '123456' },
    { signupId: 'psu_a', continuation: 'sc_verified', mailAllowed: true },
    { userId: 'usr_a', admission: { kind: 'signup', signupId: 'psu_a', activationId: 'attempt-a' } },
  ]);
});

test('H4 (corte R1): reset/complete derives nothing for a dead token and revalidates only its owner after the command', async t => {
  const derived = [];
  let outcome = null;
  const f = await fixture(t, {
    accounts: {
      // The port contract: the account's email and its code first, then the credential (identity-accounts.resetPassword).
      async resetPassword({ email: address, token, password: credential }) {
        if (address !== 'owner@example.test' || token !== '123-456') throw failure('ACCOUNT_TOKEN_INVALID');
        const replacement = typeof credential === 'function' ? await credential({ userId: 'reset-owner' }) : credential;
        assert.ok(replacement.hash && replacement.salt);
        if (outcome) throw failure(outcome);
        return { ok: true };
      },
    },
    dependencies: { derivePassword: async (secret, salt) => { derived.push(secret); return derive(secret, salt); } },
  });
  const notified = [];
  f.sessions.watchRevocations(userId => notified.push(userId));
  const reset = (code, address = 'Owner@Example.test') => f.post('/auth/password/reset/complete',
    { email: address, code, newPassword: 'replacement secret' }, web);

  const dead = await reset('654-321');
  assert.equal(dead.status, 400);
  assert.equal(dead.body.code, 'PASSWORD_RESET_INVALID');
  assert.deepEqual(derived, [], 'no KDF for a token that does not exist');
  assert.deepEqual(notified, [], 'no stream is revalidated for a refused reset');
  assert.equal((await reset('123-456', 'other@example.test')).status, 400, 'E2: the code is bound to its account');
  assert.equal((await reset('123-456', 'not-an-email')).body.code, 'PASSWORD_RESET_INVALID');
  assert.deepEqual(derived, []);

  assert.equal((await reset('123-456')).status, 200);
  assert.deepEqual(notified, ['reset-owner']);

  outcome = 'IDENTITY_TX_TIMEOUT';
  assert.equal((await reset('123-456')).status, 503);
  assert.deepEqual(notified, ['reset-owner'], 'a command that did not commit revokes nothing');

  outcome = 'IDENTITY_COMMIT_INDETERMINATE';
  assert.equal((await reset('123-456')).status, 503);
  assert.deepEqual(notified, ['reset-owner', 'reset-owner'], 'an unknown COMMIT may have revoked: its owner only');
  assert.equal(derived.length, 3);
});
