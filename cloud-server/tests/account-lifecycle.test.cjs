'use strict';

// X80-C U2 · exportación y borrado HTTP sobre el puerto P8-A en memoria (mismas reglas observables que P2-A/P9-B).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');
const { listen, testGuards } = require('./helpers/account-b-http.cjs');
const { createAccountLifecycleRoutes } = require('../account-lifecycle');
const { failure } = require('../identity-command');
const { sha256String } = require('../auth-helpers');

const password = label => ({ hash: sha256String(`hash:${label}`).repeat(2), salt: sha256String(`salt:${label}`).slice(0, 32),
  algorithm: 'scrypt-v1' });

async function signIn(port, userId) {
  const token = await port.sessions.issue({ userId, proof: { kind: 'password', userId, generation: '1' } });
  return { token, actor: { userId, sessionHash: sha256String(token) } };
}

async function permit(port, { actor }) {
  const proof = { kind: 'password', userId: actor.userId, sessionHash: actor.sessionHash, generation: '1' };
  return (await port.accounts.issueReauth({ actor, proof })).reauth_token;
}

async function app(t, { retentionDays = 0, accounts = null } = {}) {
  const fixture = createMemoryFixture();
  const userId = fixture.seed.user({ username: 'owner', email: 'owner@example.test', password: password('owner') });
  fixture.seed.installation(userId, 'install-owner');
  fixture.seed.vault(userId, { title: 'Vault owner' });
  const revoked = [];
  const guards = testGuards({ resolveActor: async req => {
    const token = String(req.get('authorization') ?? '').replace(/^Bearer /, '');
    const record = token ? await fixture.port.sessions.resolve(sha256String(token)) : null;
    return record ? { userId: record.user_id, sessionHash: sha256String(token) } : null;
  } });
  const server = await listen(createAccountLifecycleRoutes({ ...guards, accounts: accounts ?? fixture.port.accounts,
    retentionDays, notifyRevoked: id => revoked.push(id) }));
  t.after(() => server.close());
  const call = (path, session, { reauth, header } = {}) => server.request(path, {
    headers: { authorization: `Bearer ${session.token}`, ...(header ? { 'x-beatgaler-reauth': header } : {}) },
    body: reauth === undefined ? {} : { reauthToken: reauth } });
  return { fixture, userId, revoked, call };
}

test('export spends one permit of its own session and returns no secret', async t => {
  const { fixture, userId, call } = await app(t);
  const mine = await signIn(fixture.port, userId);
  const other = await signIn(fixture.port, userId);
  const missing = await call('/auth/account/export', mine);
  assert.deepEqual([missing.status, missing.body], [401, { error: 'Recent reauthentication is required.', code: 'REAUTH_REQUIRED' }]);
  const granted = await permit(fixture.port, mine);
  const foreign = await call('/auth/account/export', other, { reauth: granted });
  assert.deepEqual([foreign.status, foreign.body.code], [401, 'REAUTH_SCOPE_DENIED']);
  const exported = await call('/auth/account/export', mine, { header: granted });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers['cache-control'], 'no-store');
  assert.match(exported.body.receipt_id, /^export_[0-9a-f]{24}$/);
  // Only the user's own data: no account id, installation or storage chat (the receipt stays in the envelope).
  const { created_at: createdAt, ...account } = exported.body.export.account;
  assert.deepEqual(Object.keys(exported.body.export), ['account', 'providers']);
  assert.deepEqual(exported.body.export.providers, []);
  assert.deepEqual(account, { username: 'owner', email: 'owner@example.test', email_verified: true, mfa_enabled: false });
  assert.equal(new Date(createdAt).toISOString(), createdAt);
  assert.deepEqual(Object.keys(exported.body).sort(), ['export', 'exported_at', 'ok', 'receipt_id']);
  const userData = JSON.stringify(exported.body.export);
  for (const internal of [userId, exported.body.receipt_id, 'install-owner', '100555', 'Vault owner']) {
    assert.equal(userData.includes(internal), false, `${internal} is not part of the exported data`);
  }
  const text = JSON.stringify(exported.body);
  for (const secret of [password('owner').hash, password('owner').salt, granted, sha256String(granted), mine.token,
    mine.actor.sessionHash]) assert.equal(text.includes(secret), false, 'no secret in the export');
  const again = await call('/auth/account/export', mine, { reauth: granted });
  assert.deepEqual([again.status, again.body.code], [401, 'REAUTH_REQUIRED']);
  assert.deepEqual((await fixture.port.accounts.notices(mine.actor)).map(item => [item.type, item.details.receipt_id]),
    [['account_exported', exported.body.receipt_id]]);
});

test('delete leaves a tombstone: sessions, capabilities and login end, cookies clear and SSE is told', async t => {
  const { fixture, userId, revoked, call } = await app(t);
  const mine = await signIn(fixture.port, userId);
  const other = await signIn(fixture.port, userId);
  const capability = fixture.seed.capability(userId, other.actor.sessionHash);
  const survivorId = fixture.seed.user({ username: 'survivor', email: 'survivor@example.test', password: password('s') });
  const survivor = await signIn(fixture.port, survivorId);
  const deleted = await call('/auth/account/delete', mine, { reauth: await permit(fixture.port, mine) });
  assert.equal(deleted.status, 200);
  assert.match(deleted.body.receipt.id, /^delete_[0-9a-f]{24}$/);
  assert.deepEqual([deleted.body.deleted, deleted.body.receipt.retention_days, deleted.body.receipt.recoverable_tombstone,
    deleted.body.receipt.purge_at], [true, 0, false, deleted.body.receipt.deleted_at]);
  assert.deepEqual(deleted.cookies, ['cleared=; Max-Age=0']);
  assert.deepEqual(revoked, [userId]);
  for (const session of [mine, other]) assert.equal(await fixture.port.sessions.resolve(session.actor.sessionHash), null);
  assert.equal(fixture.capabilityStatus(capability), 'REVOKED');
  assert.equal(await fixture.port.accounts.loginCandidate('owner@example.test'), null);
  const repeat = await call('/auth/account/delete', other, { reauth: 'reauth_anything' });
  assert.deepEqual([repeat.status, repeat.body.code], [401, 'SESSION_INVALID']);
  assert.ok(await fixture.port.sessions.resolve(survivor.actor.sessionHash), 'another account keeps its session');
});

test('without a retention policy a password permit cannot delete and is not spent', async t => {
  const closed = await app(t, { retentionDays: null });
  const mine = await signIn(closed.fixture.port, closed.userId);
  const granted = await permit(closed.fixture.port, mine);
  const refused = await closed.call('/auth/account/delete', mine, { reauth: granted });
  assert.deepEqual([refused.status, refused.body], [503, { code: 'ACCOUNT_RETENTION_POLICY_REQUIRED',
    error: 'Account deletion retention policy requires an explicit owner/legal decision.' }]);
  assert.deepEqual(refused.cookies, []);
  assert.ok(await closed.fixture.port.sessions.resolve(mine.actor.sessionHash), 'nothing changed');
  // The same permit still works for an export: the refused command rolled back.
  assert.equal((await closed.call('/auth/account/export', mine, { reauth: granted })).status, 200);
});

test('a configured retention keeps the normal receipt; an authority failure is 503 without clearing cookies', async t => {
  const normal = await app(t, { retentionDays: 30 });
  const mine = await signIn(normal.fixture.port, normal.userId);
  const deleted = await normal.call('/auth/account/delete', mine, { reauth: await permit(normal.fixture.port, mine) });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.receipt.retention_days, 30);
  assert.equal(Object.hasOwn(deleted.body.receipt, 'recoverable_tombstone'), false);

  const fixture = createMemoryFixture();
  const accounts = { ...fixture.port.accounts, deleteAccount: async () => { throw failure('SESSION_AUTHORITY_UNAVAILABLE'); } };
  const failing = await app(t, { accounts });
  const session = await signIn(failing.fixture.port, failing.userId);
  const answer = await failing.call('/auth/account/delete', session, { reauth: 'reauth_x' });
  assert.deepEqual([answer.status, answer.body.code, answer.cookies], [503, 'SESSION_AUTHORITY_UNAVAILABLE', []]);
  assert.deepEqual(failing.revoked, [failing.userId], 'an uncertain COMMIT still makes SSE recheck');
});

test('the router refuses an invalid retention or a port without the commands', () => {
  const guards = testGuards();
  const { accounts } = createMemoryFixture().port;
  for (const retentionDays of [-1, 1.5, 3651, '30']) {
    assert.throws(() => createAccountLifecycleRoutes({ ...guards, accounts, retentionDays }), TypeError);
  }
  assert.throws(() => createAccountLifecycleRoutes({ ...guards, accounts: {} }), TypeError);
});
