'use strict';

// Corte R1 (revisión eb345af, H1/H2/H3/H6/H7). The OAuth routes as composed for server.js (cloud-account-composition)
// over the P8-A memory authority, mounted with mountAccountModules and called over real HTTP with the hosts of production:
// the Web starts and collects on its own host, the provider returns to the public callback host.

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');
const { createAccountComposition } = require('../cloud-account-composition');
const { mountAccountModules } = require('../account-modules-mount');
const { failure } = require('../identity-command');
const { sha256String } = require('../auth-helpers');
const { EPOCH, createMemoryAuthority } = require('./helpers/identity-memory-authority.cjs');

const WEB = 'beatgaler.test';
const API = 'api.beatgaler.test';
const installationId = 'web-host-installation';
const csrf = 'csrf-web-host';

// The durable quotas of auth-durable-abuse-controls, counted in memory (same consume contract as PostgreSQL).
function countingStore() {
  const buckets = new Map();
  return {
    async consume(scope, key, max) {
      const id = `${scope}|${key}`;
      const count = (buckets.get(id) ?? 0) + 1;
      buckets.set(id, count);
      return { allowed: count <= Number(max), retryAfterMs: 1000 };
    },
    async cleanupExpired() {},
  };
}

async function cloud(t, { store = countingStore() } = {}) {
  const memory = createMemoryAuthority();
  const { port, oauthFlows } = memory.authority;
  const userId = memory.seed.user({ username: 'listener', email: 'listener@example.test' });
  memory.seed.installation(userId, installationId);
  const token = await port.issue({ userId, installationId, proof: { kind: 'password', userId, generation: '1' } });
  const sessionHash = sha256String(token);
  const effects = [];
  const permits = [];
  const released = [];
  const state = { sessionGone: false, conflict: false, releaseFails: false };
  const evidence = claim => ({ epoch: EPOCH, userId, g: '1', sessionHash, providerSubject: 'google-subject',
    snapshotVisible: true, installationId: claim.installationId, associated: true, sessionLive: true });
  const accounts = Object.freeze({
    ...port.accounts,
    async profile(actor) {
      if (state.sessionGone) throw failure('SESSION_INVALID');
      return port.accounts.profile(actor);
    },
    async inspectMfa() { return { generation: '1' }; },
    async permitProviderLink({ actor }) {
      if (actor.permitHash !== sha256String('good-permit')) throw failure('REAUTH_REQUIRED');
      permits.push(actor.permitHash);
      return { userId, sessionHash: actor.sessionHash, generation: '1' };
    },
    async providerCandidate({ claim }) {
      effects.push('candidate');
      assert.ok(oauthFlows.verified(claim, { userId, g: '1', providerSubject: 'google-subject' }, evidence(claim)));
      return { userId: state.conflict ? null : userId };
    },
    async prepareProvider() {
      effects.push('prepare');
      throw failure('PROVIDER_REGISTRATION_CONFLICT');
    },
    async completeProvider({ claim }) {
      effects.push('complete');
      assert.ok(oauthFlows.claimCompletion(claim, evidence(claim)));
      assert.ok(oauthFlows.assertActive(claim, evidence(claim), { admit: true }));
      assert.ok(oauthFlows.finish(claim, { ok: true, g: '1', sessionHash, sessionToken: token }));
      return { generation: '1', sessionHash };
    },
    async confirmProviderDelivery({ ticket }) {
      effects.push('confirm');
      return oauthFlows.consume(ticket, evidence(ticket));
    },
  });
  const identity = {
    ...memory.authority,
    port: Object.freeze({
      ...port, accounts,
      installations: Object.freeze({ ...port.installations,
        reserve: async () => 'reserved',
        release: async reservation => {
          released.push(reservation);
          if (state.releaseFails) throw failure('INSTALLATION_AUTHORITY_UNAVAILABLE');
          return true;
        } }),
    }),
  };
  const account = createAccountComposition({
    identity, express, durableStore: store,
    env: { NODE_ENV: 'test', BEATGALER_OAUTH_PUBLIC_BASE: `https://${API}`, BEATGALER_ALLOWED_ORIGINS: `https://${WEB}`,
      GOOGLE_CLIENT_ID: 'web-host-client', GOOGLE_CLIENT_SECRET: 'web-host-secret' },
    storage: { ensureAssigned: async () => ({}) }, resolveUserPlan: () => ({ plan: 'free' }), registrationOpen: () => true,
    fetchImpl: async url => (String(url).endsWith('/token')
      ? Response.json({ access_token: 'web-host-access', expires_in: 300 })
      : Response.json({ sub: 'google-subject', email: 'listener@example.test', email_verified: true, name: 'Listener' })),
  });
  const app = express();
  mountAccountModules(app, { identity, modules: account.modules });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  function request(method, path, { host = WEB, headers = {}, body } = {}) {
    const content = body === undefined ? '' : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, agent: false,
        headers: { host, ...(content && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(content) }),
          ...headers } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, cookies: res.headers['set-cookie'] ?? [],
          text, body: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : text }));
      });
      req.on('error', reject);
      req.end(content);
    });
  }
  const web = { 'x-beatgaler-client': 'web' };
  const session = { cookie: `__Host-beatgaler_session=${token}; __Host-beatgaler_csrf=${csrf}`, 'x-beatgaler-csrf': csrf };
  async function start({ host = WEB, headers = {}, body = {} } = {}) {
    const response = await request('POST', '/auth/oauth/start', { host, headers: { ...web, ...headers },
      body: { provider: 'google', beatgalerUserId: installationId, ...body } });
    if (response.status !== 200) return { response };
    const state = new URL(response.body.authorization_url).searchParams.get('state');
    return { response, id: response.body.flow_id, state, cookie: response.cookies[0].split(';')[0] };
  }
  const callback = (flow, { host = API, cookie = '', query = `state=${flow.state}&code=web-host-code` } = {}) =>
    request('GET', `/auth/oauth/google/callback?${query}`, { host, headers: cookie ? { cookie } : {} });
  const poll = (flow, { cookie = flow.cookie, flowId = flow.id } = {}) => request('POST', '/auth/oauth/poll',
    { headers: { ...web, ...(cookie ? { cookie } : {}) }, body: { flowId, beatgalerUserId: installationId } });
  return { request, start, callback, poll, effects, permits, released, state, web, session, oauthFlows };
}

// Follows the 303 of the public host the way the browser and nginx do: same path under /beatgaler-api on the Web host.
async function returnToWeb(app, flow, first) {
  assert.equal(first.status, 303, first.text);
  const location = new URL(first.headers.location);
  assert.equal(location.origin, `https://${WEB}`);
  assert.ok(location.pathname.startsWith('/beatgaler-api/auth/oauth/google/callback'));
  assert.equal(location.searchParams.get('state'), flow.state);
  return app.callback(flow, { host: WEB, cookie: flow.cookie,
    query: location.search.slice(1) });
}

// The page a person sees at the end: its own style is the only thing its policy lets in, and it asks for nothing else.
function assertResultPage(response, flow) {
  const style = /<style>([\s\S]*?)<\/style>/.exec(response.text)?.[1];
  assert.ok(style, response.text);
  const hash = createHash('sha256').update(style).digest('base64');
  assert.equal(response.headers['content-security-policy'],
    `default-src 'none'; style-src 'sha256-${hash}'; frame-ancestors 'none'; base-uri 'none'`);
  assert.doesNotMatch(response.text, /<script|<img|<link|url\(|https?:|state=|code=/);
  assert.ok(!response.text.includes(flow.state.slice(43)), 'the secret half of the state stays out of the page');
}

test('H1: a Web host that differs from the callback host completes start → callback → poll', async t => {
  const app = await cloud(t);
  const flow = await app.start();
  assert.equal(flow.response.status, 200, flow.response.text);
  assert.match(flow.response.cookies[0], /^__Host-beatgaler_oauth_[^;]+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
  assert.equal(new URL(new URL(flow.response.body.authorization_url).searchParams.get('redirect_uri')).host, API,
    'the registered callback URI is unchanged');
  // The provider comes back to the public host, where the Web's cookie never exists: nothing is exchanged there.
  const first = await app.callback(flow);
  assert.deepEqual(app.effects, []);
  const finished = await returnToWeb(app, flow, first);
  assert.equal(finished.status, 200, finished.text);
  assert.match(finished.text, /Connected to BeatGaler/);
  // A sign-in done in the Web's own tab goes on from here; the way back carries nothing of the flow.
  assert.ok(finished.text.includes(`<a rel="noreferrer" href="/login#signin=${flow.id}">Continue to BeatGaler</a>`), finished.text);
  assertResultPage(finished, flow);
  const delivered = await app.poll(flow);
  assert.equal(delivered.status, 200, delivered.text);
  assert.equal(delivered.body.linked, false);
  assert.ok(delivered.cookies.some(line => line.startsWith('__Host-beatgaler_session=')), 'the Web host receives the session');
  assert.deepEqual(app.effects, ['candidate', 'complete', 'confirm']);
  // The return happens once, and only to the configured Web host.
  const late = await app.callback(flow);
  assert.equal(late.status, 400);
  assertResultPage(late, flow);
  assert.doesNotMatch(late.text, /<a /, 'the callback host has no /login to send to');
  // Reloading the last page on the Web host still leads somewhere.
  const reloaded = await app.callback(flow, { host: WEB, cookie: flow.cookie });
  assert.equal(reloaded.status, 400);
  assertResultPage(reloaded, flow);
  assert.ok(reloaded.text.includes(`<a rel="noreferrer" href="/login#signin=${flow.id}">`), reloaded.text);
  const forged = await app.callback(flow, { host: WEB, query: 'state=%22%3E%3Cscript%3E&code=x' });
  assert.equal(forged.status, 400);
  assert.match(forged.text, /<a rel="noreferrer" href="\/login">/, 'only a well-formed id goes into the link');
});

test('H1: the Host header decides; X-Forwarded-Host and unknown hosts are refused', async t => {
  const app = await cloud(t);
  const forged = await app.start({ host: 'evil.test', headers: { 'x-forwarded-host': WEB } });
  assert.equal(forged.response.status, 403);
  assert.equal(forged.response.body.code, 'OAUTH_BROWSER_REQUIRED');
  const flow = await app.start();
  // A callback that arrives on another host with the cookie is not claimed.
  assert.equal((await app.callback(flow, { host: 'evil.test', cookie: flow.cookie })).status, 400);
  assert.equal((await app.callback(flow, { host: 'evil.test', cookie: flow.cookie })).status, 400);
  assert.deepEqual(app.effects, []);
  // Started on the callback host itself: there is no return; its own cookie completes it there.
  const local = await app.start({ host: API });
  assert.equal(local.response.status, 200);
  assert.equal((await app.callback(local)).status, 400);
});

test('H2: an owned poll never spends the durable quota; a poll without its flow cookie does', async t => {
  const app = await cloud(t);
  const flow = await app.start();
  for (let i = 0; i < 40; i += 1) {
    const owned = await app.poll(flow);
    assert.equal(owned.status, 200, `owned poll ${i + 1}: ${owned.text}`);
    assert.deepEqual(owned.body, { ok: true, pending: true });
  }
  const statuses = [];
  for (let i = 0; i < 25; i += 1) statuses.push((await app.poll(flow, { cookie: '' })).status);
  assert.ok(statuses.includes(429), `polls without a valid flow keep the strict quota: ${statuses.join(',')}`);
  // A valid cookie for this flow does not buy free polls for another flow ID.
  const other = await app.start();
  const foreign = [];
  for (let i = 0; i < 25; i += 1) foreign.push((await app.poll(other, { flowId: flow.id })).status);
  assert.ok(foreign.includes(429), `a mismatched flow pays the strict quota: ${foreign.join(',')}`);
});

test('H3: a failed callback releases the reservation this flow made', async t => {
  const app = await cloud(t);
  app.state.conflict = true;
  const flow = await app.start();
  const finished = await returnToWeb(app, flow, await app.callback(flow));
  assert.equal(finished.status, 400);
  assert.deepEqual(app.effects, ['candidate', 'prepare']);
  assert.deepEqual(app.released, [{ installationId, token: `oauth:${flow.id}` }]);
  // A release that fails does not change the answer.
  app.state.releaseFails = true;
  const again = await app.start();
  assert.equal((await returnToWeb(app, again, await app.callback(again))).status, 400);
  assert.equal(app.released.length, 2);
});

test('H6: the link permit is spent only after its flow is reserved; a failed permit ends that flow', async t => {
  const app = await cloud(t, { store: { async consume() { return { allowed: true }; }, async cleanupExpired() {} } });
  const link = body => app.start({ headers: app.session, body: { reauthToken: 'good-permit', ...body } });
  // Fill the installation's flows: the next start fails for capacity and must leave the permit unspent.
  for (let i = 0; i < 20; i += 1) assert.equal((await app.start()).response.status, 200);
  const full = await link();
  assert.equal(full.response.status, 503, full.response.text);
  assert.deepEqual(app.permits, [], 'a failed start does not spend the recent permit');
  // Another installation with one free slot: a refused permit must not keep the flow it reserved.
  const other = { beatgalerUserId: 'web-host-second' };
  for (let i = 0; i < 19; i += 1) assert.equal((await app.start({ body: other })).response.status, 200);
  const refused = await link({ ...other, reauthToken: 'wrong-permit' });
  assert.equal(refused.response.status, 401, refused.response.text);
  assert.equal(refused.response.body.code, 'REAUTH_REQUIRED');
  assert.equal((await app.start({ body: other })).response.status, 200, 'the refused link left its slot free');
  const linked = await link({ beatgalerUserId: 'web-host-third' });
  assert.equal(linked.response.status, 200, linked.response.text);
  assert.equal(app.permits.length, 1, 'a reserved link flow spends its permit once');
});

test('H7: without a session to deliver to, the poll answers 401 and keeps the flow', async t => {
  const app = await cloud(t);
  const flow = await app.start();
  assert.equal((await returnToWeb(app, flow, await app.callback(flow))).status, 200);
  app.state.sessionGone = true;
  const refused = await app.poll(flow);
  assert.equal(refused.status, 401, refused.text);
  assert.equal(refused.body.code, 'SESSION_INVALID');
  assert.deepEqual(app.effects, ['candidate', 'complete'], 'the delivery is not confirmed');
  app.state.sessionGone = false;
  const delivered = await app.poll(flow);
  assert.equal(delivered.status, 200, 'the flow was not consumed');
  assert.deepEqual(app.effects, ['candidate', 'complete', 'confirm']);
});
