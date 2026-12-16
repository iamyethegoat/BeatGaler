'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createSignupActivationCoordinator } = require('../signup-activation-coordinator');
const { sha256String } = require('../auth-helpers');

const input = { signupId: 'signup-fixture', continuationSecret: 'continuation-fixture' };
const claim = { signupId: input.signupId, activationId: 'activation-fixture', userId: 'provisional-user' };
const admission = { kind: 'signup', signupId: claim.signupId, activationId: claim.activationId };
const fault = code => Object.assign(new Error(code), { code });

test('signup claims its concession, awaits its vault and emits only the session confirmed by finish', async () => {
  const events = [];
  const finished = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let storedHash;
  const activate = createSignupActivationCoordinator({
    sessions: { accounts: {
      async claimSignup(got) { events.push(['claim', got]); return claim; },
      async finishSignup(got) {
        events.push(['finish', got]);
        storedHash = got.sessionHash;
        entered.resolve();
        await finished.promise;
        return { status: 'ACTIVE', user_id: claim.userId, sessionHash: storedHash };
      },
    } },
    now: () => 1000,
    async ensureVault(got) { events.push(['vault', got]); return { telegram_chat_id: '-100456' }; },
  });
  let delivered = false;
  const pending = activate(input).then(result => { delivered = true; return result; });
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('finished without calling the authority'))]);
    assert.equal(delivered, false);
    assert.deepEqual(events.slice(0, 2), [['claim', input], ['vault', { userId: claim.userId, admission }]]);
    assert.deepEqual(events[2], ['finish', { signupId: claim.signupId, activationId: claim.activationId,
      sessionHash: storedHash, sessionExpiresAt: 1000 + 30 * 86_400_000 }]);
  } finally {
    finished.resolve();
  }
  const result = await pending;
  assert.equal(result.status, 'ACTIVE');
  assert.equal(result.user_id, claim.userId);
  assert.equal(sha256String(result.session.token), storedHash);
});

test('a failed or uncertain vault keeps its concession: still provisioning, nothing released or finished', async () => {
  for (const code of ['VAULT_OUTCOME_UNKNOWN', 'STORAGE_UNAVAILABLE', undefined]) {
    const activate = createSignupActivationCoordinator({
      sessions: { accounts: {
        async claimSignup() { return claim; },
        async finishSignup() { assert.fail('cannot finish without a confirmed vault'); },
        async failSignup() { assert.fail('a vault failure never releases the concession'); },
      } },
      async ensureVault() { throw fault(code); },
    });
    assert.deepEqual(await activate(input), { status: 'PROVISIONING', verified: true }, String(code));
  }
});

test('an already-active, contested, or unconfirmed concession delivers no new credential', async () => {
  for (const phase of ['already-active', 'contested', 'prior-attempt', 'unknown-commit']) {
    let vaults = 0;
    const active = { status: 'ACTIVE', user_id: claim.userId };
    const activate = createSignupActivationCoordinator({
      sessions: { accounts: {
        async claimSignup() {
          if (phase === 'contested') throw fault('SIGNUP_ACTIVATION_PENDING');
          return phase === 'already-active' ? active : claim;
        },
        async finishSignup() {
          if (phase === 'unknown-commit') throw fault('IDENTITY_COMMIT_INDETERMINATE');
          return active;
        },
        async signupStatus(got) { assert.equal(got, input); return active; },
      } },
      async ensureVault() { vaults += 1; return { telegram_chat_id: '-100456' }; },
    });
    const result = await activate(input);
    assert.deepEqual(result, phase === 'contested' ? { status: 'PROVISIONING', verified: true } : active);
    assert.equal(vaults, ['already-active', 'contested'].includes(phase) ? 0 : 1);
  }
});
