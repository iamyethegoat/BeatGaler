'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { createOAuthFlows } = require('../oauth-flows');
const { secretHash, sameHash } = require('../oauth-flow-primitives');
const { epoch, otherEpoch, snapshot, owner, installationId, sessionHash, rejectedDelivery, foreignPoll } =
  require('./fixtures/oauth-continuity-cases.cjs');

const boot = { provider: 'google', purpose: 'login', installationId };
const evidence = { epoch, ...owner, snapshotVisible: true, sessionHash };
const result = { ok: true, g: '9007199254740994', sessionHash, sessionToken: 'session-secret' };
const delivery = { ...evidence, g: result.g, installationId, sessionLive: true, associated: true };
const pending = { status: 'pending' };
const restart = { status: 'final', ok: false };

function sameCookie({ proof, expectedHash }) {
  return sameHash(secretHash(proof), expectedHash);
}

function fixture(options = {}) {
  let at = 0;
  let randomCalls = 0;
  const reads = [];
  const engine = createOAuthFlows({
    now: () => at,
    randomBytes: size => {
      const bytes = Buffer.alloc(size);
      bytes.writeUInt32BE(++randomCalls);
      return bytes;
    },
    readStart: async input => {
      reads.push(input);
      return { epoch, snapshot };
    },
    proveCookie: sameCookie,
    ...options,
  });
  return { ...engine, reads, randomCalls: () => randomCalls, advance: value => { at = value; } };
}

function callback(f, start, extra = {}) {
  return f.claimCallback({ state: start.state, provider: boot.provider, proof: start.cookie, ...extra });
}

function poll(f, start, extra = {}) {
  return f.reservePoll({ flowId: start.flowId, installationId, proof: start.cookie, ...extra });
}

function admit(f, claim, candidate = owner, current = evidence) {
  assert.equal(f.verified(claim, candidate, current), true);
  assert.equal(f.claimCompletion(claim, current).claim, claim);
  assert.equal(f.assertActive(claim, current, { admit: true }), true);
}

async function finished(f) {
  const start = await f.start(boot);
  const claim = callback(f, start);
  admit(f, claim);
  assert.equal(f.finish(claim, result), true);
  return start;
}

test('The cookie proof is an obligatory injected synchronous proof and only Web starts are accepted', async () => {
  assert.throws(() => createOAuthFlows({ readStart() {} }), TypeError);
  const f = fixture();
  for (const input of [
    { type: 'desktop' }, { type: ['web', 'desktop'] }, { loopback: { port: 1024 } }, { desktop: false },
  ]) {
    await assert.rejects(f.start({ ...boot, ...input }), { status: 400, code: 'OAUTH_START_INVALID' });
  }
  assert.deepEqual(f.reads, []);
  assert.equal(f.randomCalls(), 0);
  for (const proveCookie of [async () => true, async () => { throw new Error('async failure'); }, () => { throw new Error('proof failed'); }]) {
    const invalid = fixture({ proveCookie });
    assert.equal(callback(invalid, await invalid.start(boot)), null);
  }
});

test('start verifies authority before allocating state and preserves the exact snapshot internally', async () => {
  let release;
  const f = fixture({ readStart: () => new Promise(resolve => { release = resolve; }) });
  const waiting = f.start(boot);
  assert.equal(f.randomCalls(), 0);
  release({ epoch, snapshot });
  const start = await waiting;
  assert.deepEqual(Object.keys(start).sort(), ['cookie', 'flowId', 'pkceChallenge', 'state']);
  const claim = callback(f, start);
  assert.equal(claim.snapshot, snapshot);
  assert.equal(claim.epoch, epoch);
  assert.equal(start.pkceChallenge, createHash('sha256').update(claim.pkceVerifier).digest('base64url'));
  assert.equal(Object.values(claim).includes(start.cookie), false);
  for (const readStart of [
    () => { throw new Error('database failed'); },
    () => ({ snapshot }),
    () => ({ epoch, snapshot: '1:2:' + '9'.repeat(8192) }),
    () => ({ epoch, snapshot: 9007199254740993 }),
  ]) {
    const unavailable = fixture({ readStart });
    await assert.rejects(unavailable.start(boot), { status: 503, code: 'OAUTH_AUTHORITY' });
    assert.equal(unavailable.randomCalls(), 0);
  }
});

test('another browser or tab cannot claim the callback, and the owner claims synchronously once', async () => {
  const proofs = [];
  const f = fixture({ proveCookie: input => {
    proofs.push(input);
    return sameCookie(input);
  } });
  const first = await f.start(boot);
  const second = await f.start(boot);
  assert.notEqual(first.cookie, second.cookie);
  assert.equal(callback(f, first, { proof: undefined }), null);
  assert.equal(callback(f, first, { proof: second.cookie }), null);
  assert.equal(callback(f, first, { provider: 'x' }), null);
  assert.equal(callback(f, first, { state: first.state.slice(0, -1) + '!' }), null);
  const claimed = callback(f, first);
  assert.equal(claimed.flowId, first.flowId, 'claim must return the capability synchronously');
  assert.equal(callback(f, first), null);
  assert.equal(callback(f, second).flowId, second.flowId);
  assert.deepEqual(proofs[0], { flowId: first.flowId, expectedHash: secretHash(first.cookie), proof: second.cookie });
});

test('public completion requires the candidate generation, subject, snapshot visibility and live epoch', async () => {
  const f = fixture();
  const claim = callback(f, await f.start(boot));
  assert.equal(f.claimCompletion(claim, evidence), null);
  assert.equal(f.verified(claim, owner, evidence), true);
  assert.equal(f.verified(claim, owner, evidence), false);
  assert.equal(f.claimCompletion(claim, { ...evidence, g: result.g }), null);
  assert.equal(f.claimCompletion(claim, { ...evidence, userId: 'foreign' }), null);
  assert.equal(f.claimCompletion(claim, { ...evidence, snapshotVisible: false }), null);
  assert.equal(f.claimCompletion(claim, evidence).claim, claim);
  assert.equal(f.claimCompletion(claim, evidence), null);
  assert.equal(f.assertActive(claim, { ...evidence, g: result.g }), false);
  assert.equal(f.finish(claim, result), false);
  assert.equal(f.assertActive(claim, { ...evidence, epoch: otherEpoch }), false);
  assert.equal(f.assertActive(claim, evidence), false, 'epoch change invalidates the flow');
  assert.equal(f.finish(claim, result), false);
});

test('a provisional uses its exact subject and generation without a visibility test', async () => {
  const f = fixture();
  const claim = callback(f, await f.start(boot));
  const provisional = { ...evidence, snapshotVisible: undefined };
  admit(f, claim, { ...owner, provisional: true }, provisional);
  assert.equal(f.finish(claim, result), true);
});

test('hard, active and FINAL deadlines are monotonic and exclude their boundary', async () => {
  const pendingFlow = fixture();
  const start = await pendingFlow.start(boot);
  pendingFlow.advance(600_000);
  assert.equal(callback(pendingFlow, start), null);
  const late = fixture();
  const lateStart = await late.start(boot);
  late.advance(599_999);
  const lateClaim = callback(late, lateStart);
  assert.equal(late.assertActive(lateClaim, evidence), true);
  late.advance(600_000);
  assert.equal(late.assertActive(lateClaim, evidence), false);
  const active = fixture();
  const claim = callback(active, await active.start(boot));
  active.advance(179_999);
  assert.equal(active.verified(claim, owner, evidence), true);
  assert.equal(active.claimCompletion(claim, evidence).claim, claim);
  active.advance(180_000);
  assert.equal(active.assertActive(claim, evidence, { admit: true }), false);
  assert.equal(active.finish(claim, result), false);
  const final = fixture();
  const finalStart = await finished(final);
  final.advance(599_999);
  const { ticket } = poll(final, finalStart);
  assert.ok(ticket);
  final.advance(600_000);
  assert.equal(final.releasePoll(ticket), false);
  assert.deepEqual(final.consume(ticket, delivery), pending);
  assert.deepEqual(poll(final, finalStart), pending);
});

test('a COMMIT admitted before the active deadline can publish its acknowledged result', async () => {
  const f = fixture();
  const start = await f.start(boot);
  const claim = callback(f, start);
  f.advance(179_999);
  admit(f, claim);
  assert.equal(f.assertActive(claim, evidence, { admit: true }), false);
  f.advance(180_000);
  assert.equal(f.cleanup(), 0);
  assert.equal(f.assertActive(claim, evidence), false);
  assert.equal(f.finish(claim, result), true);
  const { ticket } = poll(f, start);
  assert.deepEqual(f.consume(ticket, delivery), { status: 'final', ok: true, installationId, sessionToken: result.sessionToken });
});

test('poll reserves once, releases on interruption and consumes only the current ticket', async () => {
  const f = fixture();
  const start = await finished(f);
  for (const [name, input] of foreignPoll) assert.deepEqual(poll(f, start, input), pending, name);
  const first = poll(f, start);
  assert.equal(first.status, 'reserved');
  assert.equal(JSON.stringify(first).includes(result.sessionToken), false);
  assert.deepEqual(poll(f, start), pending);
  assert.deepEqual(f.consume({ ...first.ticket }, delivery), pending);
  assert.equal(f.releasePoll({ ...first.ticket }), false);
  assert.equal(f.releasePoll(first.ticket), true);
  const second = poll(f, start);
  assert.equal(second.status, 'reserved');
  assert.deepEqual(f.consume(first.ticket, delivery), pending);
  assert.equal(f.releasePoll(first.ticket), false);
  assert.deepEqual(f.consume(second.ticket, delivery), { status: 'final', ok: true, installationId, sessionToken: result.sessionToken });
  assert.deepEqual(f.consume(second.ticket, delivery), pending);
  assert.deepEqual(poll(f, start), pending);
});

for (const [name, changed] of rejectedDelivery) {
  test(`FINAL fails closed on ${name} and discards the session secret`, async () => {
    const f = fixture();
    const start = await finished(f);
    const { ticket } = poll(f, start);
    assert.deepEqual(f.consume(ticket, { ...delivery, ...changed }), restart);
    assert.deepEqual(poll(f, start), pending);
  });
}

test('a failed or uncertain completion delivers a final restart to the owner', async () => {
  const f = fixture();
  const start = await f.start(boot);
  const claim = callback(f, start);
  admit(f, claim);
  assert.equal(f.finish(claim, { ok: false }), true);
  assert.deepEqual(poll(f, start, { proof: undefined }), pending);
  const { ticket } = poll(f, start);
  assert.deepEqual(f.consume(ticket, { epoch }), restart);
});

test('link requires the initiating session throughout and the final result carries no session token', async () => {
  const f = fixture({ readStart: () => ({ epoch }) });
  const start = await f.start({ ...boot, ...owner, purpose: 'link', sessionHash });
  const claim = callback(f, start);
  assert.equal(claim.snapshot, null);
  assert.equal(f.assertActive(claim, { ...evidence, sessionHash: 'foreign' }), false);
  admit(f, claim);
  assert.equal(f.finish(claim, { ...result, sessionHash: 'foreign' }), false);
  assert.equal(f.finish(claim, result), true);
  assert.deepEqual(poll(f, start), pending);
  assert.deepEqual(poll(f, start, { sessionHash: 'foreign' }), pending);
  const { ticket } = poll(f, start, { sessionHash });
  assert.deepEqual(f.consume(ticket, delivery), { status: 'final', ok: true, installationId });
});

test('completes inline through the initiating Web poll and requires its bound provider subject', async () => {
  const f = fixture();
  const start = await f.start({ ...boot, ...owner, purpose: 'reauth', sessionHash });
  const claim = callback(f, start);
  assert.equal(f.verified(claim, { ...owner, providerSubject: 'different-provider-owner' }, evidence), false);
  assert.equal(f.verified(claim, owner, evidence), true);
  assert.equal(f.claimCompletion(claim, evidence), null);
  assert.deepEqual(poll(f, start, { sessionHash: 'foreign' }), pending);
  const reserved = poll(f, start, { sessionHash });
  assert.equal(reserved.status, 'ready');
  assert.deepEqual(poll(f, start, { sessionHash }), pending);
  assert.equal(f.claimCompletion(reserved.ticket, { ...evidence, providerSubject: 'changed-subject' }), null);
  assert.equal(f.claimCompletion(reserved.ticket, evidence).claim, claim);
  assert.equal(f.claimCompletion(reserved.ticket, evidence), null);
  assert.equal(f.assertActive(claim, evidence, { admit: true }), true);
  assert.equal(f.finish(claim, { ...result, permission: 'reauth-secret', permissionTtlMs: 300_000 }), true);
  const { ticket } = poll(f, start, { sessionHash });
  assert.deepEqual(f.consume(ticket, delivery), { status: 'final', ok: true, installationId,
    permission: 'reauth-secret', expiresInMs: 300_000, provider: boot.provider });
});

test('the installation limit is shared, provider reauth limits each session and expiry releases capacity', async () => {
  const f = fixture();
  const input = { ...boot, ...owner, purpose: 'link', sessionHash };
  const first = await f.start(boot);
  await Promise.all(Array.from({ length: 19 }, () => f.start(input)));
  await assert.rejects(f.start(boot), { status: 503, code: 'OAUTH_CAPACITY' });
  assert.equal(callback(f, first).flowId, first.flowId, 'capacity never evicts a live flow');
  const d8 = { ...input, purpose: 'reauth' };
  const attempts = await Promise.allSettled(Array.from({ length: 21 }, (_, index) =>
    f.start({ ...d8, installationId: `d8-${index}` })));
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 20);
  assert.equal(attempts[20].reason.code, 'OAUTH_CAPACITY');
  await f.start({ ...d8, sessionHash: 'another-session' });
  f.advance(180_000);
  assert.equal(f.cleanup(), 1);
  assert.ok(await f.start(boot));
  f.advance(600_000);
  assert.equal(f.cleanup(), 40);
});

test('global capacity is 10000 and reclaims expired flows without evicting live flows', async () => {
  const f = fixture();
  const first = await f.start(boot);
  for (let index = 1; index < 10_000; index += 1) {
    await f.start({ ...boot, installationId: `installation-${index}` });
  }
  await assert.rejects(f.start({ ...boot, installationId: 'extra' }), { status: 503, code: 'OAUTH_CAPACITY' });
  assert.equal(callback(f, first).flowId, first.flowId);
  f.advance(600_000);
  assert.ok(await f.start(boot));
});

test('clear erases callbacks, results, reservations and starts that were awaiting authority', async () => {
  let release;
  const f = fixture({ readStart: input => input.installationId === 'wait'
    ? new Promise(resolve => { release = resolve; }) : { epoch, snapshot } });
  const start = await finished(f);
  const { ticket } = poll(f, start);
  const outstanding = await f.start(boot);
  const waiting = f.start({ ...boot, installationId: 'wait' });
  f.clear();
  release({ epoch, snapshot });
  await assert.rejects(waiting, { status: 503, code: 'OAUTH_AUTHORITY' });
  assert.equal(f.releasePoll(ticket), false);
  assert.deepEqual(f.consume(ticket, delivery), pending);
  assert.equal(callback(f, outstanding), null);
  assert.deepEqual(poll(f, start), pending);
  assert.equal(f.cleanup(), 0);
});
