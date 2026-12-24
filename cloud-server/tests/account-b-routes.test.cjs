'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');
const { listen, testGuards } = require('./helpers/account-b-http.cjs');
const { createAccountMfaRoutes } = require('../account-mfa-routes');
const { createAccountEmailRoutes } = require('../account-email-routes');
const { createPublicDeliveryWindow } = require('../identity-account-delivery');
const { createAccountOAuthRoutes, proveAccountOAuthCookie } = require('../account-oauth-routes');
const { createOAuthFlows } = require('../oauth-flows');
const { failure } = require('../identity-command');
const { sha256String } = require('../auth-helpers');
const { actor: mfaActor, other: otherMfaActor, fixture: mfaFixture } = require('./helpers/identity-mfa-double.cjs');

const epoch = 'a'.repeat(32);
const foreignEpoch = 'b'.repeat(32);
const origin = 'https://beatgaler.test';
const browser = { host: 'beatgaler.test', 'x-beatgaler-client': 'web' };
const installationId = 'b-test';

async function oauthApp(t) {
  let now = 0;
  let liveEpoch = epoch;
  let g = '1';
  let phase;
  let lostAck = false;
  let expiredAtCommit = false;
  let gate;
  const effects = [];
  const oauthFlows = createOAuthFlows({ now: () => now, proveH4: proveAccountOAuthCookie,
    readStart: async () => ({ epoch: liveEpoch, snapshot: '14:14:' }) });
  const fixture = createMemoryFixture();
  const userId = fixture.seed.user({ username: 'listener', email: 'listener@example.test' });
  fixture.seed.installation(userId, installationId);
  const proof = { kind: 'password', userId, generation: '1' };
  const token = await fixture.port.sessions.issue({ userId, installationId, proof });
  const sessionHash = sha256String(token);
  const evidence = claim => ({ epoch: liveEpoch, userId, g, sessionHash, providerSubject: 'profile-google',
    snapshotVisible: true, installationId: claim.installationId, associated: true, sessionLive: true });
  const accounts = {
    ...fixture.port.accounts,
    async profile(actor) {
      const profile = await fixture.port.accounts.profile(actor);
      profile.user.providers.google = { id: 'profile-google' };
      return profile;
    },
    async inspectMfa() { return { generation: g }; },
    async providerCandidate({ claim }) {
      effects.push('candidate');
      if (phase === 'candidate') throw failure('SESSION_AUTHORITY_UNAVAILABLE');
      if (!oauthFlows.verified(claim, { userId, g, providerSubject: 'profile-google' }, evidence(claim))) {
        throw failure('OAUTH_FLOW_INVALID');
      }
      return { userId: phase === 'prepare' ? null : userId };
    },
    async prepareProvider() {
      effects.push('prepare');
      throw failure('SESSION_AUTHORITY_UNAVAILABLE');
    },
    async completeProvider({ claim }) {
      effects.push('complete');
      assert.ok(oauthFlows.claimCompletion(claim, evidence(claim)));
      if (expiredAtCommit) now += 180_000;
      if (!oauthFlows.assertActive(claim, evidence(claim), { admit: true })) throw failure('OAUTH_FLOW_INVALID');
      effects.push('commit');
      if (lostAck) now += 180_000;
      assert.equal(oauthFlows.finish(claim, { ok: true, g, sessionHash, sessionToken: 'session-test-token' }), true);
    },
    async confirmProviderDelivery({ ticket }) {
      effects.push('confirm');
      if (phase === 'delivery') throw failure('IDENTITY_TX_TIMEOUT');
      if (gate) {
        const wait = gate;
        gate = null;
        await wait;
      }
      return oauthFlows.consume(ticket, await Promise.resolve(evidence(ticket)));
    },
  };
  const guards = testGuards({ resolveActor: async req => {
    const session = req.get('authorization');
    return session ? { userId, installationId, sessionHash: session === 'owner' ? sessionHash : 'foreign-session' } : null;
  } });
  const server = await listen(createAccountOAuthRoutes({
    ...guards, accounts, oauthFlows, webOrigin: origin, requestHost: req => req.get('host'), epoch,
    getProviderConfig: provider => ({ clientId: 'test-client', authUrl: 'https://provider.test/authorize',
      callbackUrl: `${origin}/auth/oauth/${provider}/callback` }),
    exchangeProvider: async () => {
      effects.push('exchange');
      if (phase === 'exchange') throw new Error('secret from provider');
      if (phase === 'identity') return { raw: { sub: 'profile-google', email: 'profile@example.test', email_verified: false } };
      return { raw: { sub: 'profile-google', email: 'profile@example.test', email_verified: true } };
    },
    reserveProviderInstallation: async () => {
      effects.push('reserve');
      if (phase === 'reserve') throw failure('OAUTH_INSTALLATION_INVALID');
      return { provisional: false };
    },
    ensureProviderVault: async () => {
      effects.push('vault');
      if (phase === 'vault') throw failure('SESSION_AUTHORITY_UNAVAILABLE');
    },
    async verifyProviderReauth({ claim, identity }) {
      assert.ok(oauthFlows.verified(claim, { userId, g, providerSubject: identity.id }, evidence(claim)));
    },
    async completeProviderReauth({ ticket, actor }) {
      assert.equal(actor.sessionHash, sessionHash);
      const current = evidence(ticket);
      const { claim } = oauthFlows.claimCompletion(ticket, current);
      assert.ok(oauthFlows.assertActive(claim, current, { admit: true }));
      effects.push('permit-commit');
      assert.ok(oauthFlows.finish(claim, { ok: true, g, sessionHash, permission: 'test-reauth', permissionTtlMs: 300_000 }));
    },
    prepareSessionDelivery: async ({ ticket }) => {
      await accounts.profile({ userId: ticket.userId, sessionHash: ticket.sessionHash });
      return (_res, result) => ({ ok: true, user: { id: userId }, linked: !result.sessionToken });
    },
  }));
  t.after(server.close);
  async function start(extra = {}) {
    const opened = await server.request('/auth/oauth/start', { headers: browser,
      body: { provider: 'google', beatgalerUserId: installationId, ...extra } });
    assert.equal(opened.status, 200);
    assert.match(opened.cookies[0], /^__Host-beatgaler_oauth_.+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    const url = new URL(opened.body.authorization_url);
    assert.equal(new URL(url.searchParams.get('redirect_uri')).origin, origin);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    return { id: opened.body.flow_id, state: url.searchParams.get('state'), cookie: opened.cookies[0].split(';')[0] };
  }
  function callback(flow, cookie = flow.cookie, host = browser.host) {
    return server.request(`/auth/oauth/google/callback?state=${flow.state}&code=synthetic`,
      { method: 'GET', headers: { host, cookie } });
  }
  function poll(flow, cookie = flow.cookie, install = installationId) {
    return server.request('/auth/oauth/poll', { headers: { ...browser, cookie },
      body: { flowId: flow.id, beatgalerUserId: install } });
  }
  return { effects, start, callback, poll, request: server.request, failAt: name => { phase = name; },
    clear: () => oauthFlows.clear(), changeEpoch: () => { liveEpoch = foreignEpoch; },
    changeGeneration: () => { g = '2'; }, expireAtCommit: () => { expiredAtCommit = true; },
    delayAck: () => { lostAck = true; }, pauseDelivery: wait => { gate = wait; } };
}

test('H3: disconnect without recent reauth has no command or revocation effect', async t => {
  const effects = [];
  const server = await listen(createAccountOAuthRoutes({
    ...testGuards({ resolveActor: async () => ({ userId: 'owner', sessionHash: 'live-session' }) }),
    webOrigin: origin,
    accounts: { disconnectProvider: async input => { effects.push(input); return { ok: true, connected: true }; } },
    notifyRevoked: userId => effects.push(userId),
  }));
  t.after(server.close);
  const call = body => server.request('/auth/oauth/disconnect', { body });
  const refusal = await call({ provider: 'x' });
  assert.equal(refusal.status, 401);
  assert.deepEqual(refusal.body, { code: 'REAUTH_REQUIRED',
    error: 'Recent reauthentication is required before disconnecting a sign-in provider.' });
  assert.deepEqual(effects, []);
  const done = await call({ provider: 'x', reauthToken: 'test-permit' });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { ok: true }, 'main contract: connected from the port stays internal');
  assert.deepEqual(effects, [{ actor: { userId: 'owner', sessionHash: 'live-session',
    permitHash: sha256String('test-permit') }, provider: 'x' }, 'owner']);
});

test('H4: same host and per-flow cookie are required for callback and poll', async t => {
  const app = await oauthApp(t);
  const first = await app.start();
  const second = await app.start();
  assert.notEqual(first.cookie, second.cookie);
  assert.equal((await app.callback(first, '')).status, 400);
  assert.equal((await app.callback(first, second.cookie)).status, 400);
  assert.equal((await app.callback(first, first.cookie, 'api.beatgaler.test')).status, 400);
  assert.deepEqual(app.effects, [], 'a foreign browser or host never exchanges credentials');
  for (const extra of [{ type: 'desktop' }, { type: 'web', loopback: { port: 4321 } }]) {
    assert.equal((await app.request('/auth/oauth/start', { headers: browser,
      body: { provider: 'google', beatgalerUserId: installationId, ...extra } })).status, 400);
  }
  const callback = await app.callback(first);
  assert.equal(callback.status, 200);
  assert.equal(callback.headers['referrer-policy'], 'no-referrer');
  assert.deepEqual((await app.poll(first, second.cookie)).body, { ok: true, pending: true });
  assert.deepEqual((await app.poll(first, first.cookie.split('=')[0] + '=' + second.cookie.split('=')[1])).body,
    { ok: true, pending: true }, 'a valid cookie for another flow cannot reserve delivery under this name');
  assert.deepEqual((await app.poll(first, first.cookie, 'other-install')).body, { ok: true, pending: true });
  assert.equal((await app.poll(first)).body.ok, true);
  assert.deepEqual((await app.poll(first)).body, { ok: true, pending: true });
  assert.deepEqual(app.effects, ['exchange', 'candidate', 'reserve', 'vault', 'complete', 'commit', 'confirm']);
});

test('H3: a callback refusal becomes final without completing an account', async t => {
  const app = await oauthApp(t);
  for (const [phase, status] of [['exchange', 400], ['identity', 400], ['candidate', 503], ['reserve', 400], ['prepare', 503], ['vault', 503]]) {
    app.failAt(phase);
    const flow = await app.start();
    const callback = await app.callback(flow);
    assert.equal(callback.status, status);
    assert.doesNotMatch(callback.body, /secret from provider/);
    const result = await app.poll(flow);
    assert.equal(result.status, 400, `${phase} must be final`);
    assert.deepEqual(result.cookies, []);
  }
  assert.equal(app.effects.includes('commit'), false);
});

test('the sign-in page can sign in again over a session the browser still holds', async t => {
  const app = await oauthApp(t);
  const owner = { ...browser, authorization: 'owner' };
  const body = { provider: 'google', beatgalerUserId: installationId };
  // Without a purpose a live session means "connect", which refuses a provider the account already has.
  const connect = await app.request('/auth/oauth/start', { headers: owner, body });
  assert.equal(connect.body.code, 'PROVIDER_REPLACEMENT_REAUTH_REQUIRED');
  const started = await app.request('/auth/oauth/start', { headers: owner, body: { ...body, purpose: 'login' } });
  assert.equal(started.status, 200);
  const flow = { id: started.body.flow_id, state: new URL(started.body.authorization_url).searchParams.get('state'),
    cookie: started.cookies[0].split(';')[0] };
  assert.equal((await app.callback(flow)).status, 200);
  const delivered = await app.request('/auth/oauth/poll', { headers: { ...owner, cookie: flow.cookie },
    body: { flowId: flow.id, beatgalerUserId: installationId } });
  assert.equal(delivered.body.linked, false, 'a new session is delivered, nothing is connected');
});

test('a temporary poll failure releases the ticket for the original browser', async t => {
  const app = await oauthApp(t);
  const flow = await app.start();
  assert.equal((await app.callback(flow)).status, 200);
  app.failAt('delivery');
  const failed = await app.poll(flow);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.cookies, []);
  app.failAt(null);
  assert.equal((await app.poll(flow)).body.linked, false);
});

test('D8 Web can start and poll without supplying an installation and only its session receives the permit', async t => {
  const app = await oauthApp(t);
  const owner = { ...browser, authorization: 'owner' };
  const started = await app.request('/auth/oauth/start', { headers: owner, body: { purpose: 'reauth', provider: 'google' } });
  assert.equal(started.status, 200);
  const flow = { id: started.body.flow_id, state: new URL(started.body.authorization_url).searchParams.get('state'),
    cookie: started.cookies[0].split(';')[0] };
  assert.equal((await app.callback(flow)).status, 200);
  const poll = authorization => app.request('/auth/oauth/poll', {
    headers: { ...browser, authorization, cookie: flow.cookie }, body: { flowId: flow.id },
  });
  assert.deepEqual((await poll('foreign')).body, { ok: true, pending: true });
  assert.deepEqual(app.effects, ['exchange'], 'the callback and the other session do not create a permit');
  assert.deepEqual((await poll('owner')).body, { ok: true, purpose: 'reauth', provider: 'google',
    reauth_token: 'test-reauth', expires_in_ms: 300_000 });
  assert.deepEqual((await poll('owner')).body, { ok: true, pending: true });
  assert.deepEqual(app.effects, ['exchange', 'permit-commit', 'confirm']);
});

test('H4: delivery checks fresh G and epoch and RAM disappears at restart', async t => {
  const app = await oauthApp(t);
  const first = await app.start();
  assert.equal((await app.callback(first)).status, 200);
  app.changeGeneration();
  assert.equal((await app.poll(first)).status, 400);
  const second = await app.start();
  assert.equal((await app.callback(second)).status, 200);
  app.changeEpoch();
  assert.equal((await app.poll(second)).status, 400);
  const third = await app.start();
  assert.equal((await app.callback(third)).status, 200);
  app.clear();
  assert.equal((await app.callback(third)).status, 400);
  assert.deepEqual((await app.poll(third)).body, { ok: true, pending: true });
});

test('H4: concurrent tabs reserve only one delivery and independent flows still work', async t => {
  const app = await oauthApp(t);
  const first = await app.start();
  const second = await app.start();
  assert.equal((await app.callback(first)).status, 200);
  assert.equal((await app.callback(second)).status, 200);
  let resume;
  app.pauseDelivery(new Promise(resolve => { resume = resolve; }));
  const initial = app.poll(first);
  try {
    for (let attempt = 0; attempt < 100 && !app.effects.includes('confirm'); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok(app.effects.includes('confirm'));
    assert.deepEqual((await app.poll(first)).body, { ok: true, pending: true });
    assert.equal(app.effects.filter(effect => effect === 'confirm').length, 1);
  } finally {
    resume();
    await initial;
  }
  assert.equal((await initial).status, 200);
  assert.equal((await app.poll(second)).body.ok, true);
  assert.equal(app.effects.filter(effect => effect === 'confirm').length, 2);
});

test('expiration immediately before COMMIT blocks the effect', async t => {
  const app = await oauthApp(t);
  const flow = await app.start();
  app.expireAtCommit();
  assert.equal((await app.callback(flow)).status, 400);
  assert.equal(app.effects.includes('commit'), false);
});

test('expiration after admission and during COMMIT ACK preserves the final result', async t => {
  const app = await oauthApp(t);
  const flow = await app.start();
  app.delayAck();
  assert.equal((await app.callback(flow)).status, 200);
  assert.equal((await app.poll(flow)).body.linked, false);
  assert.equal(app.effects.includes('commit'), true);
});

test('H5: an active factor returns 409 and malformed credentials precede objective quota', async t => {
  const steps = [];
  let denied;
  let signedIn = true;
  const actor = { userId: 'memory-user', sessionHash: 'session' };
  const server = await listen(createAccountMfaRoutes({
    ...testGuards({ resolveActor: async () => signedIn ? actor : null,
      onStep(name) { steps.push(name); return name !== denied; } }),
    accounts: {
      async setupMfa() { steps.push('setup'); throw failure('MFA_ALREADY_ENABLED'); },
      async enableMfa() { steps.push('enable'); throw failure('MFA_ALREADY_ENABLED'); },
    },
  }));
  t.after(server.close);
  const call = (path, options) => server.request(`/auth/mfa/${path}`, options);
  assert.equal((await call('setup', { body: {} })).status, 409);
  assert.deepEqual(steps.splice(0), ['ip', 'session', 'csrf', 'parser', 'objective', 'setup']);
  assert.equal((await call('enable', { body: { code: '123456' } })).status, 409);
  assert.deepEqual(steps.splice(0), ['ip', 'session', 'csrf', 'parser', 'objective', 'enable']);
  assert.equal((await call('enable', { body: { code: '12\u0000' } })).status, 400);
  assert.deepEqual(steps.splice(0), ['ip', 'session', 'csrf', 'parser']);
  assert.equal((await call('enable', { body: ['123456'] })).status, 400);
  assert.deepEqual(steps.splice(0), ['ip', 'session', 'csrf', 'parser']);
  denied = 'csrf';
  assert.equal((await call('enable', { raw: '{' })).status, 403);
  assert.deepEqual(steps.splice(0), ['ip', 'session', 'csrf']);
  signedIn = false;
  assert.equal((await call('enable', { raw: '{' })).status, 401);
  assert.deepEqual(steps.splice(0), ['ip', 'session']);
  denied = 'ip';
  assert.equal((await call('enable', { raw: '{' })).status, 429);
  assert.deepEqual(steps, ['ip']);
});

test('H5: a setup from another session cannot replace the TOTP factor or its recovery codes', async t => {
  const f = mfaFixture();
  const server = await listen(createAccountMfaRoutes({
    ...testGuards({ resolveActor: async req => req.get('authorization') === 'other' ? otherMfaActor : mfaActor }),
    accounts: {
      setupMfa: f.setup, inspectMfa: f.inspect,
      enableMfa: input => f.run(tx => f.mfa.enableMfa(tx, { ...input, noticeId: f.notice() })),
      issueReauth: ({ actor, proof }) => f.issue(proof, actor),
      regenerateRecovery: ({ actor }) => f.run(tx => f.mfa.regenerateRecovery(tx, { actor, noticeId: f.notice() })),
    },
    provePassword: f.mfa.provePassword, factorProof: f.mfa.factorProof,
  }));
  t.after(server.close);
  const post = (path, body, authorization) => server.request('/auth/' + path, { body, headers: { authorization } });
  const first = await post('mfa/setup', {}, 'first');
  const second = await post('mfa/setup', {}, 'other');
  const success = await post('mfa/enable', { code: f.code(second.body.secret) }, 'other');
  assert.equal(success.status, 200);
  assert.equal(success.body.recovery_codes.length, 8);
  const winner = { ...f.state.factor };
  assert.equal((await post('mfa/enable', { code: f.code(first.body.secret) }, 'first')).status, 409);
  assert.deepEqual(f.state.factor, winner);
  assert.deepEqual([...f.state.codes].sort(), success.body.recovery_codes.map(sha256String).sort());
  const body = { password: 'fixture password', recoveryCode: success.body.recovery_codes[0] };
  const permit = (await post('reauth', body, 'other')).body;
  assert.ok(permit.reauth_token);
  assert.deepEqual((await post('reauth', body, 'other')).body, permit);
  assert.equal(f.state.codes.has(sha256String(body.recoveryCode)), false, 'the recovery code was spent');
  const replay = await post('reauth', body, 'first');
  assert.equal(replay.status, 401, 'another session cannot recover the receipt or spend the same code');
  assert.equal(replay.body.code, 'REAUTH_FAILED');
  const regenerate = { reauthToken: permit.reauth_token };
  const codes = (await post('mfa/recovery/regenerate', regenerate, 'other')).body;
  assert.equal(codes.recovery_codes.length, 8);
  assert.deepEqual((await post('mfa/recovery/regenerate', regenerate, 'other')).body, codes);
});

test('public verification returns the same 202 after its window, with a 1200 ms command budget', async t => {
  const alerts = [];
  const waits = [];
  const inputs = [];
  const publicDelivery = createPublicDeliveryWindow({
    now: () => 0, delay: async ms => { waits.push(ms); }, deliveryConfigured: true, alert: code => alerts.push(code),
  });
  const server = await listen(createAccountEmailRoutes({
    ...testGuards(), publicDelivery, deliveryConfigured: true,
    requestVerificationWithinBudget({ email, remainingMs }) {
      inputs.push([email, remainingMs()]);
      if (email === 'matching@example.test') throw failure('IDENTITY_TX_TIMEOUT');
    },
  }));
  t.after(server.close);
  const post = email => server.request('/auth/email/verification/request', { body: { email } });
  const found = await post('matching@example.test');
  const absent = await post('absent@example.test');
  assert.equal(found.status, 202);
  assert.equal(absent.status, 202);
  assert.deepEqual(found.body, absent.body);
  assert.deepEqual(waits, [1500, 1500]);
  assert.deepEqual(inputs, [['matching@example.test', 1200], ['absent@example.test', 1200]]);
  assert.deepEqual(alerts, ['PUBLIC_DELIVERY_FAILED']);
  assert.equal((await server.request('/auth/email/change', { raw: '{' })).status, 409);
});

test('the app link goes only to the confirmed email of the session, and says when it cannot be sent', async t => {
  const sent = [];
  let profile = { user: { email: 'owner@example.test' }, status: { email_verified: true } };
  let signedIn = true;
  let sendMail = async message => { sent.push(message); };
  const server = await listen(createAccountEmailRoutes({
    ...testGuards({ resolveActor: async () => signedIn ? { userId: 'u', sessionHash: 'h' } : null }),
    accounts: { profile: async actor => { assert.equal(actor.userId, 'u'); return profile; } }, sendMail: message => sendMail(message),
  }));
  t.after(server.close);
  const post = body => server.request('/auth/email/app-link', { body });
  assert.deepEqual((await post({ email: 'other@example.test', to: 'other@example.test' })).body, { ok: true });
  assert.deepEqual(sent, [{ kind: 'app_link', to: 'owner@example.test' }]);
  profile = { user: { email: 'owner@example.test' }, status: { email_verified: false } };
  assert.equal((await post({})).body.code, 'APP_LINK_EMAIL_REQUIRED');
  profile = { user: { email: null }, status: { email_verified: false } };
  assert.equal((await post({})).status, 409);
  signedIn = false;
  assert.equal((await post({})).status, 401);
  assert.equal(sent.length, 1);
  signedIn = true;
  profile = { user: { email: 'owner@example.test' }, status: { email_verified: true } };
  sendMail = async () => { throw new Error('provider said no to owner@example.test'); };
  const failed = await post({});
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, 'APP_LINK_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(failed.body), /example/);
});

test('the app link has its own limit: three a day per account', async () => {
  const { createDurableAuthAbuseControls } = require('../auth-durable-abuse-controls');
  const asked = [];
  const controls = createDurableAuthAbuseControls({ pool: { query: async () => ({}) }, env: {},
    store: { consume: async (scope, key, limit, windowMs) => { asked.push([scope, key, limit, windowMs]); return { allowed: true }; } } });
  const req = { ip: '127.0.0.1', headers: {}, body: {}, beatgalerSessionSecurity: { userId: 'u' } };
  await controls.target('/auth/email/app-link', req, {}, () => {});
  assert.deepEqual(asked[0], ['/auth/email/app-link:target', 'user:u', 3, 24 * 60 * 60_000]);
  assert.equal(asked[1][0], 'auth-email-send:global', 'it also counts for the limit of all account email');
});
