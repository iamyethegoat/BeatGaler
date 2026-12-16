'use strict';

const assert = require('assert');
const { test: nodeTest } = require('node:test');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    return true;
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
}

let passed = 0;

const plans = require('../plans.js');
passed += test('unknown plan id cannot become an entitlement escalation', () => {
  const user = { planState: { basePlanId: 'admin_ultra', grants: [] } };
  const state = plans.publicPlanState(user, 1_000_000);
  assert.equal(state.effective_plan_id, 'free');
  assert.equal(state.entitlements.upload_project, false);
}) ? 1 : 0;

passed += test('new account starts Free without an automatic welcome grant', () => {
  const user = {};
  plans.ensurePlanState(user, { newAccount: true, now: 1_000_000 });
  const state = plans.publicPlanState(user, 1_000_001);
  assert.equal(state.base_plan_id, 'free');
  assert.equal(state.effective_plan_id, 'free');
  assert.equal(state.access_source, 'base_plan');
  assert.deepEqual(user.planState.grants, []);
}) ? 1 : 0;

passed += test('expired temporary grant cannot override base plan', () => {
  const user = { planState: { basePlanId: 'free', grants: [{ planId: 'highest_paid', source: 'test', startsAt: 1, expiresAt: 100 }] } };
  assert.equal(plans.publicPlanState(user, 101).effective_plan_id, 'free');
}) ? 1 : 0;

passed += test('lower temporary grant cannot downgrade a higher base plan', () => {
  const user = { planState: { basePlanId: 'highest_paid', grants: [{ planId: 'paid_entry', source: 'test', startsAt: 1, expiresAt: 9999 }] } };
  assert.equal(plans.publicPlanState(user, 100).effective_plan_id, 'highest_paid');
}) ? 1 : 0;

const { createGuardContext } = require('../account-route-guards');
const { installProductiveTempAuthBoundary, stripPermanentSecrets, transformSession } = require('../productive-temp-auth-boundary.js');

passed += test('productive transport boundary strips permanent credentials before client response', () => {
  const safe = stripPermanentSecrets({
    ok: true,
    mode: 'telegram-direct-botapi-local',
    session_id: 'session-1',
    transport_id: 'Bot01',
    chat_id: '-100123',
    generation: 7,
    credential_version: 3,
    bot_token: '123456:must-never-reach-client',
    telegram_api_id: 12345,
    telegram_api_hash: 'REDACTED_TELEGRAM_API_HASH',
    credential_envelope: { ciphertext: 'legacy-secret-wrapper' },
  });

  assert.equal(safe.bot_token, undefined);
  assert.equal(safe.telegram_api_id, undefined);
  assert.equal(safe.telegram_api_hash, undefined);
  assert.equal(safe.credential_envelope, undefined);
  assert.equal(safe.session_id, 'session-1');
  assert.equal(safe.transport_id, 'Bot01');
  assert.equal(safe.chat_id, '-100123');
  assert.equal(safe.generation, 7);
  assert.equal(safe.credential_version, 3);
}) ? 1 : 0;

passed += test('temporary-auth boot entry is installed once per guard context', () => {
  const ctx = createGuardContext();
  installProductiveTempAuthBoundary(ctx);
  const entry = ctx.entries.tempAuthBoundary;
  assert.deepEqual(entry, { installed: true });
  installProductiveTempAuthBoundary(ctx);
  assert.equal(ctx.entries.tempAuthBoundary, entry);
}) ? 1 : 0;

nodeTest('temporary-auth boundary declares its mode and never returns permanent secrets', async () => {
  const permanent = {
    ok: true,
    session_id: 'session-1',
    bot_token: 'fixture-bot-token',
    telegram_api_id: 123,
    telegram_api_hash: 'fixture-api-hash',
    credential_envelope: { ciphertext: 'fixture-envelope' },
    permanent_auth_key: 'fixture-permanent-key',
  };
  const state = { dcId: 2, apiId: 123, authorizedBotId: 'bot-1' };
  const seen = [];
  const deps = {
    authorizePermanent: async session => { seen.push(session); return state; },
    buildBindingEnvelope: async () => ({ encrypted_message: 'fixture-binding' }),
  };
  const withoutKey = await transformSession(permanent, null, deps);
  const withKey = await transformSession(permanent, { expiresAt: 99 }, deps);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], permanent);
  assert.equal(withoutKey.mode, 'galer-direct-temp-mtproto');
  assert.equal(withoutKey.temp_auth_required, true);
  assert.equal(withKey.mode, 'galer-direct-temp-mtproto');
  assert.equal(withKey.temp_auth_required, false);
  assert.deepEqual(withKey.temp_auth.binding, { encrypted_message: 'fixture-binding' });
  for (const out of [withoutKey, withKey]) {
    const wire = JSON.stringify(out);
    for (const secret of ['fixture-bot-token', 'fixture-api-hash', 'fixture-envelope', 'fixture-permanent-key']) {
      assert(!wire.includes(secret), secret);
    }
    assert.equal(out.bot_token, undefined);
    assert.equal(out.telegram_api_hash, undefined);
    assert.equal(out.session_id, 'session-1');
  }
  const failed = await transformSession({ ...permanent, ok: false }, null, deps);
  assert.equal(failed.mode, undefined);
  assert.equal(failed.bot_token, undefined);
});

console.log(`PASS cloud/direct synchronous checks: ${passed}/6`);
