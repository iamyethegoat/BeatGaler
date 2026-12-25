'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  createDeliveryPreparer, writeDeliveryIntent, createDeliveryProcessor, createPublicDeliveryWindow,
} = require('../identity-account-delivery');
const { digest } = require('../pending-signup-runtime');
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope');
const { createDeliveryDouble } = require('./helpers/identity-delivery-double.cjs');

const deliveryKinds = [
  ['signup_verification', { signupId: 'signup-1' }, 'challenge-1', {
    email: 'signup@example.test',
    link_token: 'sv_private-link',
    manual_code: '123-456',
    expires_at: '2026-12-02T10:10:00.000Z',
  }],
  ['email_verification', { userId: 'user-1' }, 'a'.repeat(64), { email: 'verify@example.test', token: 'private-verify' }],
  ['password_reset', { userId: 'user-1' }, 'b'.repeat(64), { email: 'reset@example.test', token: 'private-reset' }],
  ['email_change_confirmation', { userId: 'user-1' }, 'request-1', { email: 'new@example.test', token: 'private-change' }],
  ['email_changed_notice', { userId: 'user-1' }, 'request-1', { email: 'old@example.test' }],
];

for (const [kind, owner, subjectRef, secretPayload] of deliveryKinds) {
  test(`prepareDelivery projects the delivery for ${kind}`, () => {
    const id = `out_${kind}`;
    const expiry = new Date('2026-12-09T10:00:00.000Z');
    const publicPayload = Object.freeze({ template: Object.freeze({ locale: 'es' }) });
    const input = Object.freeze({
      kind, ...owner, subjectRef, destinationHash: 'd'.repeat(64), publicPayload,
      secretPayload: Object.freeze(secretPayload),
      ...(owner.userId ? { expiresAt: expiry } : {}),
    });
    const original = structuredClone(input);
    let ids = 0;
    const calls = [];
    const prepareDelivery = createDeliveryPreparer({
      createId: () => { ids += 1; return id; },
      encrypt(plaintext, options) {
        calls.push([plaintext, options]);
        return { ciphertext: Buffer.from(options.aad), nonce: Buffer.from('fixed-nonce'), keyVersion: 3 };
      },
    });

    const delivery = prepareDelivery(input);
    const aad = `auth-delivery:${id}`;
    assert.equal(ids, 1);
    assert.deepEqual(calls, [[JSON.stringify(secretPayload), { aad }]], 'AAD binds the generated ID');
    assert.deepEqual(input, original, 'preparation preserves the input');
    const { secret, ...publicFields } = delivery;
    for (const value of Object.values(secretPayload)) {
      assert.equal(JSON.stringify(publicFields).includes(value), false, 'public fields exclude plaintext secrets');
    }
    assert.deepEqual(delivery, {
      id,
      kind,
      userId: owner.userId ?? null,
      signupId: owner.signupId ?? null,
      subjectRef,
      destinationHash: 'd'.repeat(64),
      publicPayload: { template: { locale: 'es' } },
      secret: {
        ciphertext: Buffer.from(aad).toString('base64'),
        nonce: Buffer.from('fixed-nonce').toString('base64'),
        keyVersion: 3,
      },
      expiresAt: owner.userId ? expiry : null,
    }, 'delivery keys, values and types match §7');
    assert.notStrictEqual(delivery.publicPayload.template, input.publicPayload.template);
  });
}

test('prepareDelivery works with the existing storage envelope', () => {
  const key = Buffer.alloc(32, 7);
  const prepareDelivery = createDeliveryPreparer({
    createId: () => 'out_existing',
    encrypt: (plaintext, { aad }) => encryptSecretForStorage(plaintext, { aad, key, keyVersion: 3 }),
  });
  const input = {
    kind: 'email_changed_notice', userId: 'user-1', subjectRef: 'request-1',
    destinationHash: 'd'.repeat(64), secretPayload: { email: 'old@example.test' },
    expiresAt: new Date('2026-12-09T10:00:00.000Z'),
  };
  const { secret, publicPayload } = prepareDelivery(input);
  input.secretPayload.email = 'current@example.test';
  const stored = {
    ciphertext: Buffer.from(secret.ciphertext, 'base64'),
    nonce: Buffer.from(secret.nonce, 'base64'),
    keyVersion: secret.keyVersion,
  };
  assert.deepEqual(publicPayload, {});
  let plaintext;
  assert.doesNotThrow(() => {
    plaintext = decryptSecretFromStorage(stored, {
      aad: 'auth-delivery:out_existing', resolveKey: () => key,
    });
  }, 'the existing envelope accepts the stored delivery');
  assert.deepEqual(JSON.parse(plaintext), { email: 'old@example.test' });
});

function row(id, fields = {}) {
  return {
    id, kind: 'email_verification', userId: 'owner-1', signupId: null,
    subjectRef: 'a'.repeat(64), destinationHash: 'd'.repeat(64), publicPayload: {},
    secret: { ciphertext: 'Y2lwaGVy', nonce: 'bm9uY2U=', keyVersion: 3 },
    expiresAt: new Date('2026-12-09T10:00:00.000Z'),
    state: 'PENDING', claimId: null, claimUntil: null,
    ...fields,
  };
}

// This in-memory double models rollback for tests. It does not demonstrate atomicity or locking.
test('enqueue inserts exactly one row using the supplied transaction', async () => {
  const double = createDeliveryDouble([row('existing')]);
  const delivery = row('new', { subjectRef: 'b'.repeat(64) });
  await double.transact(tx => {
    assert.deepEqual(double.enqueue(tx, delivery), { id: delivery.id });
    assert.deepEqual(double.snapshot(), [row('existing')], 'enqueue must use the supplied transaction');
  });
  assert.deepEqual(double.snapshot(), [row('existing'), delivery]);
});

test('enqueue rejects a repeated ID and preserves the first insertion', async () => {
  const double = createDeliveryDouble();
  const first = row('same');
  await double.transact(tx => double.enqueue(tx, first));
  await assert.rejects(
    double.transact(tx => double.enqueue(tx, row('same', { destinationHash: 'e'.repeat(64) }))),
    /Duplicate delivery ID/,
    'a repeated ID must not replace the first row',
  );
  assert.deepEqual(double.snapshot(), [first]);
});

test('cancelDeliveries requires exactly one owner and supports either owner key', async () => {
  const initial = [
    row('user'),
    row('signup', { kind: 'signup_verification', userId: null, signupId: 'owner-1', expiresAt: null }),
  ];
  const double = createDeliveryDouble(initial);
  for (const filter of [{}, { userId: null, signupId: null }, { userId: 'owner-1', signupId: 'owner-1' }]) {
    await assert.rejects(double.transact(tx => double.cancelDeliveries(tx, filter)), /exactly one owner/);
  }
  assert.deepEqual(double.snapshot(), initial);
  assert.equal(await double.transact(tx => double.cancelDeliveries(tx, { signupId: 'owner-1' })), 1);
  assert.deepEqual(double.snapshot().map(({ state }) => state), ['PENDING', 'CANCELLED']);
  assert.equal(await double.transact(tx => double.cancelDeliveries(tx, { userId: 'owner-1', signupId: null })), 1);
  assert.deepEqual(double.snapshot().map(({ state }) => state), ['CANCELLED', 'CANCELLED']);
});

test('cancelDeliveries preserves other owners and final rows and clears claims', async () => {
  const sending = row('sending', { state: 'SENDING', claimId: 'claim-1', claimUntil: new Date('2026-12-02T10:01:00.000Z') });
  const retry = row('retry', { state: 'RETRYABLE' });
  const finalRows = ['SENT', 'FAILED', 'CANCELLED'].map(state => row(state, { state }));
  const otherOwner = row('other', { userId: 'owner-2' });
  const otherKind = row('other-kind', { kind: 'password_reset' });
  const otherSubject = row('other-subject', { subjectRef: 'b'.repeat(64) });
  const double = createDeliveryDouble([sending, retry, ...finalRows, otherOwner, otherKind, otherSubject]);

  const count = await double.transact(tx => double.cancelDeliveries(tx, {
    userId: sending.userId, kind: sending.kind, subjectRef: sending.subjectRef,
  }));
  const [afterSending, afterRetry, ...remaining] = double.snapshot();
  assert.deepEqual(remaining.slice(0, 3), finalRows, 'final rows stay unchanged');
  assert.deepEqual(remaining[3], otherOwner, 'another owner stays unchanged');
  assert.deepEqual(remaining.slice(4), [otherKind, otherSubject], 'kind and subjectRef restrict cancellation');
  assert.equal(count, 2);
  assert.deepEqual(afterSending, { ...sending, state: 'CANCELLED', claimId: null, claimUntil: null });
  assert.deepEqual(afterRetry, { ...retry, state: 'CANCELLED' });
});

test('transaction double discards changes when work fails before or after enqueue', async () => {
  const initial = [row('existing')];
  const double = createDeliveryDouble(initial);
  const failure = new Error('simulated transaction failure');
  for (const failureAfterEnqueue of [false, true]) {
    await assert.rejects(double.transact(async tx => {
      double.cancelDeliveries(tx, { userId: 'owner-1' });
      if (failureAfterEnqueue) double.enqueue(tx, row('new', { subjectRef: 'b'.repeat(64) }));
      await Promise.resolve();
      throw failure;
    }), error => error === failure);
    assert.deepEqual(double.snapshot(), initial, 'failed transaction leaves zero changes');
  }
});

test('the token and its delivery intent use the same transaction in both failure directions', async () => {
  const delivery = row('out');
  for (const failure of ['subject', 'enqueue', 'none']) {
    const double = createDeliveryDouble();
    const command = double.transact(tx => writeDeliveryIntent(tx, {
      delivery,
      writeSubject(currentTx) {
        assert.equal(currentTx, tx);
        currentTx.set('token', { id: 'token' });
        if (failure === 'subject') throw new Error('subject failed');
      },
      enqueue(currentTx, value) {
        assert.equal(currentTx, tx);
        const result = double.enqueue(currentTx, value);
        if (failure === 'enqueue') throw new Error('enqueue failed');
        return result;
      },
    }));
    if (failure === 'none') {
      assert.deepEqual(await command, { id: 'out' });
      assert.deepEqual(double.snapshot(), [{ id: 'token' }, delivery]);
    } else {
      await assert.rejects(command, new RegExp(failure));
      assert.deepEqual(double.snapshot(), []);
    }
  }
});

test('the intent key rejects another ID for the same kind and subject', async () => {
  const double = createDeliveryDouble([row('first')]);
  await assert.rejects(double.transact(tx => double.enqueue(tx, row('second'))), /Duplicate delivery intent/);
  await double.transact(tx => double.enqueue(tx, row('different-kind', { kind: 'password_reset' })));
  assert.deepEqual(double.snapshot().map(({ id }) => id), ['first', 'different-kind']);
});

const pepper = 'test-only-signup-pepper';
const future = new Date(1_000_000);

function workerFixture(index, { rowFields, currentFields, decrypt, send, timeoutSignal, extraRows = [] } = {}) {
  const [kind, owner, subjectRef, secret] = deliveryKinds[index];
  const signup = kind === 'signup_verification';
  let at = 0;
  let ids = 0;
  const sends = [];
  const alerts = [];
  const marks = [];
  const first = row('first', {
    userId: null, ...owner, kind, subjectRef, expiresAt: signup ? null : future, attempts: 0, ...rowFields,
  });
  const current = {
    ...owner, subjectRef, deleted: false, expiresAt: future, challengeExpiresAt: future,
    email: secret.email, accountEmail: secret.email, status: signup ? 'DELIVERY_PENDING' : 'PENDING',
    consumed: false, linkHash: digest(pepper, 'link', secret.link_token), codeHash: digest(pepper, 'code', '123456'),
    ...currentFields,
  };
  const double = createDeliveryDouble([first, ...extraRows], {
    now: () => at,
    readCurrent: () => current,
    markSignupSent(input) {
      assert.equal(double.clientHeld(), false);
      marks.push(input);
      if (input.signupId === current.signupId && current.status === 'DELIVERY_PENDING'
          && input.proof.linkHash === current.linkHash && input.proof.codeHash === current.codeHash) {
        current.status = 'CODE_SENT';
      }
    },
  });
  const processor = createDeliveryProcessor({
    store: double.store, signupPepper: pepper, createClaimId: () => `claim-${++ids}`, alert: code => alerts.push(code), timeoutSignal,
    decrypt: decrypt || ((_, { aad }) => {
      assert.match(aad, /^auth-delivery:(first|second)$/);
      return secret;
    }),
    send(message, options) {
      assert.equal(double.clientHeld(), false, 'the sender must run after COMMIT and client release');
      assert.equal(options.sesTimeoutMs, 10_000);
      assert.equal(options.signal.aborted, false);
      sends.push(message);
      return send?.();
    },
  });
  return { ...double, ...processor, secret, first, current, sends, alerts, marks, tick: value => { at = value; } };
}

for (const [index, [kind]] of deliveryKinds.entries()) {
  test(`claim and complete ${kind} only with live evidence and the exact claim`, async () => {
    const f = workerFixture(index);
    const claim = await f.claim();
    assert.equal(claim.kind, kind);
    assert.deepEqual(claim.secret, f.secret);
    assert.deepEqual(f.snapshot().map(({ state, attempts, claimId, claimUntil }) => [state, attempts, claimId, +claimUntil]),
      [['SENDING', 1, 'claim-1', 60_000]]);
    assert.equal(await f.complete({ ...claim, claimId: 'foreign' }, { ok: true }), false);
    assert.equal(await f.complete(claim, { ok: true }), true);
    assert.equal(await f.complete(claim, { ok: true }), false);
    assert.deepEqual(f.snapshot().map(({ state, claimId, claimUntil }) => [state, claimId, claimUntil]), [['SENT', null, null]]);
    assert.equal(f.marks.length, index === 0 ? 1 : 0);
    if (index === 0) assert.equal(f.current.status, 'CODE_SENT');
  });

  test(`claim cancels ${kind} on a tombstone`, async () => {
    const f = workerFixture(index, { currentFields: { deleted: true } });
    assert.equal(await f.runOnce(), false);
    assert.equal(f.snapshot()[0].state, 'CANCELLED');
    assert.deepEqual(f.sends, []);
  });
}

test('fresh evidence rejects mismatched or expired subjects, including both legacy signup HMACs', async () => {
  const past = new Date(0);
  for (const [index, options] of [
    [0, { currentFields: { linkHash: 'b'.repeat(64) } }],
    [0, { currentFields: { linkHash: digest(pepper, 'link', deliveryKinds[0][3].link_token) + 'z' } }],
    [0, { currentFields: { codeHash: 'b'.repeat(64) } }],
    [0, { currentFields: { challengeExpiresAt: past } }],
    [0, { currentFields: { expiresAt: past } }],
    [0, { currentFields: { signupId: 'other' } }],
    [1, { currentFields: { subjectRef: 'other-token' } }],
    [1, { currentFields: { expiresAt: past } }],
    [1, { currentFields: { consumed: true } }],
    [2, { currentFields: { userId: 'other' } }],
    [2, { currentFields: { accountEmail: 'changed@example.test' } }],
    [3, { currentFields: { status: 'CONFIRMED' } }],
    [3, { currentFields: { subjectRef: 'new-request' } }],
    [4, { rowFields: { expiresAt: past } }],
  ]) {
    const f = workerFixture(index, options);
    assert.equal(await f.claim(), null, JSON.stringify(options));
    assert.equal(f.snapshot()[0].state, 'CANCELLED');
  }
  const legacy = workerFixture(0, { rowFields: { subjectRef: null } });
  assert.equal((await legacy.claim()).kind, 'signup_verification');
});

test('stale claims, decrypt failures and send failures use the bounded retry schedule', async () => {
  const f = workerFixture(2, { rowFields: { state: 'SENDING', attempts: 1 } });
  const first = await f.claim();
  assert.equal(await f.claim(), null);
  f.tick(60_000);
  const next = await f.claim();
  assert.notEqual(first.claimId, next.claimId);
  assert.equal(await f.complete(first, { ok: true }), false);
  assert.equal(await f.complete(next, { ok: false }), true);
  assert.equal(f.snapshot()[0].state, 'RETRYABLE');
  assert.equal(+f.snapshot()[0].availableAt, 300_000);
  assert.equal(await f.claim(), null);
  const decrypt = () => { throw new Error('sensitive'); };
  for (const [attempts, outcome] of [[0, 'RETRYABLE'], [9, 'FAILED'], [10, 'FAILED']]) {
    const failure = workerFixture(2, { rowFields: { attempts }, decrypt });
    assert.equal(await failure.runOnce(), false);
    assert.equal(failure.snapshot()[0].state, outcome);
    assert.equal(failure.snapshot()[0].attempts, Math.min(10, attempts + 1));
    assert.deepEqual(failure.alerts, attempts === 10 ? [] : ['DELIVERY_DECRYPT_FAILED']);
    assert.deepEqual(failure.sends, []);
  }
  const last = workerFixture(2, { rowFields: { attempts: 9 }, send: () => { throw new Error('SES'); } });
  assert.equal(await last.runOnce(), true);
  assert.equal(last.snapshot()[0].state, 'FAILED');
});

test('the worker stops waiting after the total delivery budget and retains a retry', async () => {
  const controller = new AbortController();
  const f = workerFixture(2, {
    timeoutSignal(ms) {
      assert.equal(ms, 20_000);
      return controller.signal;
    },
    send() {
      setImmediate(() => controller.abort());
      return new Promise(() => {});
    },
  });
  assert.equal(await f.runOnce(), true);
  assert.equal(f.sends.length, 1);
  assert.equal(f.snapshot()[0].state, 'RETRYABLE');
});

test('uncertain claim sends nothing; uncertain completion is never reclassified as a send failure', async () => {
  for (const applied of [false, true]) {
    const claim = workerFixture(2);
    claim.doubtNextCommit(applied);
    await assert.rejects(claim.runOnce(), /Uncertain COMMIT/);
    assert.deepEqual(claim.sends, []);
    assert.equal(claim.snapshot()[0].state, applied ? 'SENDING' : 'PENDING');
    const finish = workerFixture(2, { send: () => finish.doubtNextCommit(applied) });
    await assert.rejects(finish.runOnce(), /Uncertain COMMIT/);
    assert.equal(finish.sends.length, 1);
    assert.equal(finish.snapshot()[0].state, applied ? 'SENT' : 'SENDING');
  }
});

test('a delayed notice completes only its own ID, and a tombstone cancels an in-flight notice', async () => {
  let release;
  let entered;
  const enteredSend = new Promise(resolve => { entered = resolve; });
  const firstSend = new Promise(resolve => { release = resolve; });
  const f = workerFixture(4, {
    extraRows: [row('second', {
      kind: 'email_changed_notice', userId: 'user-1', subjectRef: 'new-request', attempts: 0,
    })],
    send: () => { entered(); return firstSend; },
  });
  const doing = f.runOnce();
  await enteredSend;
  f.current.subjectRef = 'new-request';
  f.current.accountEmail = 'latest@example.test';
  const second = await f.claim();
  assert.equal(second.id, 'second');
  assert.equal(await f.complete(second, { ok: true }), true);
  assert.deepEqual(f.snapshot().map(({ state }) => state), ['SENDING', 'SENT']);
  f.current.deleted = true;
  await f.transact(tx => f.cancelDeliveries(tx, { userId: 'user-1' }));
  release();
  await doing;
  assert.deepEqual(f.snapshot().map(({ state }) => state), ['CANCELLED', 'SENT']);
});

test('signup confirmation cannot advance a newer challenge while the old message is in flight', async () => {
  const f = workerFixture(0, { send: () => { f.current.codeHash = 'f'.repeat(64); } });
  assert.equal(await f.runOnce(), true);
  assert.equal(f.snapshot()[0].state, 'SENT');
  assert.equal(f.current.status, 'DELIVERY_PENDING');
  assert.equal(f.marks.length, 1);
});

test('one public window starts work separately and caps both kinds before account lookup', async () => {
  let at = 0;
  let lookups = 0;
  let writes = 0;
  const timers = [];
  const alerts = [];
  const blockers = [];
  let releasePool;
  const pool = new Promise(resolve => { releasePool = resolve; });
  const request = createPublicDeliveryWindow({
    now: () => at, delay: ms => new Promise(resolve => timers.push({ ms, resolve })),
    alert: code => alerts.push(code), deliveryConfigured: true,
    async transact({ remainingMs }, command) {
      assert.equal(remainingMs(), 1200);
      await pool;
      assert.equal(remainingMs(), 0);
      return command({});
    },
  });
  const replies = [];
  let accepted = 0;
  for (let i = 0; i < 22; i += 1) {
    const kind = i % 2 ? 'email_verification' : 'password_reset';
    replies.push(request(kind, async budget => {
      lookups += 1;
      if (i === 0) return budget.transact(() => { writes += 1; });
      if (i === 1) throw new Error('pool details withheld');
      await new Promise(resolve => blockers.push(resolve));
      await budget.transact(() => { writes += 1; });
    }).then(response => {
      accepted += 1;
      return response;
    }));
  }
  assert.equal(lookups, 0);
  await new Promise(setImmediate);
  assert.equal(lookups, 20);
  assert.deepEqual(alerts, ['PUBLIC_DELIVERY_SATURATED', 'PUBLIC_DELIVERY_SATURATED', 'PUBLIC_DELIVERY_FAILED']);
  assert.deepEqual(timers.map(({ ms }) => ms), Array(22).fill(1500));
  at = 1500;
  for (const timer of timers) timer.resolve();
  await new Promise(setImmediate);
  assert.equal(accepted, 22, 'the response must not wait for outstanding work');
  const responses = await Promise.all(replies);
  assert.deepEqual(responses[0], { status: 202, body: {
    ok: true, message: 'If an account matches, password reset instructions will be sent.', delivery_configured: true,
  } });
  assert.deepEqual(responses[1], { status: 202, body: {
    ok: true, message: 'If the address can be verified, verification instructions will be sent.', delivery_configured: true,
  } });
  for (const [i, response] of responses.entries()) assert.deepEqual(response, responses[i % 2]);
  releasePool();
  for (const resolve of blockers) resolve();
  await new Promise(setImmediate);
  assert.equal(writes, 0);
});

test('no notifier returns the same delayed acceptance without any lookup or issuance', async () => {
  const request = createPublicDeliveryWindow({
    now: () => 0, delay: async ms => assert.equal(ms, 1500), deliveryConfigured: false,
  });
  for (const kind of ['email_verification', 'password_reset']) {
    assert.equal((await request(kind, () => assert.fail('unexpected lookup'))).body.delivery_configured, false);
  }
});

test('200 virtual samples per account group keep the same 202 under each load condition', async () => {
  for (const kind of ['email_verification', 'password_reset']) {
    let baseline;
    for (const load of ['idle', 'pool-full', 'queue-full', 'slow-db', 'db-down', 'kdf-full']) {
      for (const group of ['existing', 'missing', 'deleted', 'provisional']) {
        const times = [];
        for (let sample = 0; sample < 200; sample += 1) {
          let at = 0;
          let lookups = 0;
          let writes = 0;
          let accepted = false;
          const timers = [];
          const waits = [];
          const request = createPublicDeliveryWindow({
            now: () => at, delay: ms => new Promise(resolve => timers.push({ at: at + ms, resolve })),
            alert() {}, deliveryConfigured: true,
            async transact({ remainingMs }, command) {
              if (load === 'pool-full') await new Promise(resolve => waits.push(resolve));
              if (remainingMs()) await command({});
            },
          });
          const competing = load === 'queue-full' ? Array.from({ length: 20 }, () =>
            request(kind, () => new Promise(resolve => waits.push(resolve)))) : [];
          const reply = request(kind, async budget => {
            lookups += 1;
            if (load === 'db-down') throw new Error('DB unavailable');
            if (load === 'slow-db' || load === 'kdf-full') await new Promise(resolve => waits.push(resolve));
            if (group === 'existing') await budget.transact(() => { writes += 1; });
          }).then(response => {
            accepted = true;
            return { at, response };
          });
          await new Promise(setImmediate);
          at = Math.min(...timers.map(timer => timer.at));
          for (const timer of timers) timer.resolve();
          await new Promise(setImmediate);
          assert.equal(accepted, true);
          const observed = await reply;
          times.push(observed.at);
          baseline ??= observed.response;
          assert.deepEqual(observed.response, baseline);
          assert.equal(lookups, load === 'queue-full' ? 0 : 1);
          for (const resolve of waits) resolve();
          await Promise.all(competing);
          await new Promise(setImmediate);
          assert.equal(writes, group === 'existing' && load === 'idle' ? 1 : 0);
        }
        times.sort((a, b) => a - b);
        assert.deepEqual([times[99], times[189], times[199]], [1500, 1500, 1500], `${kind} ${load} ${group}`);
      }
    }
  }
});
