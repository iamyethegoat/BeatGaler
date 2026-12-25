'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { startAccountMailWorker } = require('../account-mail-worker');
const { createDeliveryProcessor } = require('../identity-account-delivery');
const { digest } = require('../pending-signup-runtime');
const { createDeliveryDouble } = require('./helpers/identity-delivery-double.cjs');

function fixture() {
  let at = 0;
  const secret = { email: 'previous@example.test' };
  const db = createDeliveryDouble([{
    id: 'out-test', userId: 'test-user', kind: 'email_changed_notice', expiresAt: new Date(700_000),
    state: 'PENDING', attempts: 0, secret,
  }], { now: () => at, readCurrent: () => ({ deleted: false, userId: 'test-user' }) });
  const processor = createDeliveryProcessor({ store: db.store, decrypt: async input => input,
    createClaimId: randomUUID, alert: assert.fail });
  const completions = [];
  let sweeps = 0;
  let setups = 0;
  const accounts = {
    claimDelivery: processor.claim,
    completeDelivery(claim, outcome) {
      completions.push({ claim, outcome });
      return processor.complete(claim, outcome);
    },
    async cleanup() { sweeps += 1; },
  };
  return {
    db, accounts, completions, secret, count: () => [sweeps, setups],
    run: deps => startAccountMailWorker({ accounts, intervalMs: 2, now: () => at,
      clearExpiredSetups() { setups += 1; }, ...deps }),
    advance: ms => { at += ms; }, time: () => at, row: () => db.snapshot()[0],
  };
}

async function until(check) {
  for (let spin = 0; spin < 200; spin += 1) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('El worker no llegó al estado esperado');
}

test('H10: an unacknowledged claim sends nothing and is retried after its lease', async t => {
  const f = fixture();
  const alerts = [];
  const sent = [];
  f.db.doubtNextCommit(true);
  const worker = f.run({
    alert: code => alerts.push(code),
    send(message, options) {
      assert.equal(f.db.clientHeld(), false);
      assert.equal(options.sesTimeoutMs, 10_000);
      sent.push(message);
    },
  });
  t.after(worker.stop);
  await until(() => alerts.length === 1);
  assert.deepEqual(alerts, ['ACCOUNT_MAIL_PORT_FAILED']);
  assert.equal(f.row().state, 'SENDING');
  assert.deepEqual(sent, [], 'an uncertain claim yields zero SES requests');
  const firstClaim = f.row().claimId;
  f.advance(60_000);
  await until(() => f.row().state === 'SENT');
  assert.deepEqual(sent, [{ id: 'out-test', kind: 'email_changed_notice', secret: f.secret }]);
  assert.equal(f.completions.length, 1);
  assert.notEqual(f.completions[0].claim.claimId, firstClaim);
  assert.deepEqual(f.count(), [1, 1]);
});

for (const applied of [true, false]) {
  test(`H10: completion ACK lost after SES acceptance (applied=${applied})`, async t => {
    const f = fixture();
    const alerts = [];
    const sent = [];
    const worker = f.run({
      alert: code => alerts.push(code),
      async send(message) {
        assert.equal(f.db.clientHeld(), false, 'SES must run after the claim commits');
        sent.push(message);
        if (sent.length === 1) f.db.doubtNextCommit(applied);
      },
    });
    t.after(worker.stop);
    await until(() => alerts.length === 1);
    assert.deepEqual(f.completions.map(({ outcome }) => outcome), [{ ok: true }],
      'a lost completion ACK must not be recorded as a SES failure');
    assert.equal(f.row().state, applied ? 'SENT' : 'SENDING');
    if (!applied) {
      f.advance(60_000);
      await until(() => f.row().state === 'SENT');
      assert.deepEqual(sent, Array(2).fill({ id: 'out-test', kind: 'email_changed_notice', secret: f.secret }));
    }
  });
}

test('H10: a late worker cannot complete a newer worker claim', async t => {
  const f = fixture();
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const worker = f.run({ send: () => paused });
  t.after(async () => { release(); await worker.stop(); });
  await until(() => f.row().state === 'SENDING');
  const first = f.row().claimId;
  f.advance(60_000);
  const current = await f.accounts.claimDelivery();
  assert.notEqual(current.claimId, first);
  release();
  await until(() => f.completions.length === 1);
  assert.equal(f.row().claimId, current.claimId);
  assert.equal(f.row().state, 'SENDING');
  assert.equal(await f.accounts.completeDelivery(current, { ok: true }), true);
  assert.equal(f.row().state, 'SENT');
});

test('H10: an ACTIVE signup never sends a stale verification or returns to CODE_SENT', async t => {
  const signupPepper = 'fixture-pepper';
  const secret = { email: 'signup@example.test', manual_code: '123456', link_token: 'fixture-link' };
  const current = { signupId: 'test-signup', status: 'ACTIVE', email: secret.email,
    expiresAt: new Date(60_000), challengeExpiresAt: new Date(60_000), deleted: false,
    linkHash: digest(signupPepper, 'link', secret.link_token), codeHash: digest(signupPepper, 'code', secret.manual_code) };
  const db = createDeliveryDouble([{ id: 'stale-mail', signupId: current.signupId, kind: 'signup_verification',
    state: 'PENDING', attempts: 0, secret }], {
    readCurrent: () => current,
    markSignupSent: () => { current.status = 'CODE_SENT'; },
  });
  const processor = createDeliveryProcessor({ store: db.store, decrypt: async input => input,
    signupPepper, createClaimId: randomUUID, alert: assert.fail });
  const sent = [];
  const worker = startAccountMailWorker({
    accounts: { claimDelivery: processor.claim, completeDelivery: processor.complete, cleanup() {} },
    send: message => sent.push(message), clearExpiredSetups() {}, intervalMs: 2,
  });
  t.after(worker.stop);
  await until(() => ['CANCELLED', 'SENT'].includes(db.snapshot()[0].state));
  await worker.stop();
  assert.deepEqual(sent, [], 'a signup already activated cannot send its old challenge');
  assert.equal(db.snapshot()[0].state, 'CANCELLED');
  assert.equal(current.status, 'ACTIVE');
});

test('worker sweeps its setup cache and token port every 60000 ms, never at boot, even without SES', async t => {
  const f = fixture();
  let ticks = 0;
  const worker = f.run({ send: null, now: () => { ticks += 1; return f.time(); } });
  t.after(worker.stop);
  await until(() => ticks >= 4);
  for (const sweeps of [0, 1]) {
    f.advance(59_999);
    const prior = ticks;
    await until(() => ticks > prior + 1);
    assert.deepEqual(f.count(), [sweeps, sweeps]);
    f.advance(1);
    await until(() => f.count()[0] === sweeps + 1);
  }
  await worker.stop();
  assert.deepEqual(f.count(), [2, 2]);
});

test('the SES sender mails the signup code as main did (NNN-NNN) and never sends one that is not six digits', async () => {
  const { createMailSender } = require('../account-mail-worker');
  const sent = [];
  const send = createMailSender(async message => { sent.push(message); });
  const signal = new AbortController().signal;
  await send({ id: 'o1', kind: 'signup_verification', secret: { email: 'new@example.test', manual_code: '244478', link_token: 'l' } }, { signal });
  await send({ id: 'o2', kind: 'password_reset', secret: { email: 'old@example.test', token: 'prt_x' } }, { signal });
  assert.deepEqual(sent, [{ kind: 'email_verification', to: 'new@example.test', token: '244-478', idempotency_key: 'o1' },
    { kind: 'password_reset', to: 'old@example.test', token: 'prt_x', idempotency_key: 'o2' }]);
  await assert.rejects(send({ kind: 'signup_verification', secret: { email: 'new@example.test', manual_code: '24447' } }, { signal }));
  assert.equal(sent.length, 2);
});

test('H5 (corte R1): a refused SES send reaches the composed alert limiter with its own code', async t => {
  const { createPortAlerts } = require('../identity-port-alerts');
  const f = fixture();
  const logged = [];
  const { alert } = createPortAlerts({ sink: event => logged.push(event), now: () => 0 });
  const worker = f.run({ alert, async send() { throw Object.assign(new Error('ses refused'), { code: 'MessageRejected' }); } });
  t.after(worker.stop);
  await until(() => logged.length === 1);
  assert.deepEqual(logged, [{ event: 'ACCOUNT_MAIL_SEND_FAILED', sqlState: null, constraint: null, suppressed: 0 }]);
  alert('DELIVERY_DECRYPT_FAILED');
  assert.deepEqual(logged[1], { event: 'DELIVERY_DECRYPT_FAILED', sqlState: null, constraint: null, suppressed: 0 },
    'a bare code is not grouped with the unexpected SQL alerts of the port');
});
