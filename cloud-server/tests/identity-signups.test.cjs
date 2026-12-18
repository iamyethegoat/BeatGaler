'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIdentitySignups } = require('../identity-signups');
const { createDeliveryPreparer } = require('../identity-account-delivery');
const { createDeliveryDouble } = require('./helpers/identity-delivery-double.cjs');
const { stableUserId } = require('../signup-activation-coordinator');
const { digest } = require('../pending-signup-runtime');
const { sha256String } = require('../auth-helpers');
const { hashPassword } = require('../password-kdf');

const email = 'person@example.test';
const password = 'original-password';
const pepper = 'synthetic pepper';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sessionHash = 'a'.repeat(64);

function setup({ derivePassword = async (value, salt) => sha256String(value + salt).repeat(2) } = {}) { // 128 hex, como scrypt
  let seq = 0;
  let nextId = 0;
  let deliveryId = 0;
  let commands = 0;
  const controls = { now: 1_000, failSession: false, failInsert: false };
  const state = { rows: new Map(), users: new Map(), tombstones: new Set(), vaults: new Map(),
    ledger: new Map(), installs: new Map(), deliveries: new Map(),
    failures: new Map(), sessions: new Map(), verification: new Map(), stamps: new Set() };
  const events = [];
  const from = tx => tx?.data ?? state;
  const read = (tx, id) => structuredClone(from(tx).rows.get(id) ?? null);
  const byEmail = (tx, address) => [...from(tx).rows.values()].find(row => row.email_normalized === address && row.archived_at == null);
  const result = rows => ({ rows, rowCount: rows.length });
  const secretDelivery = createDeliveryDouble();
  const prepareDelivery = createDeliveryPreparer({
    createId: () => `delivery-${++deliveryId}`,
    encrypt: text => ({ ciphertext: Buffer.from(text), nonce: Buffer.alloc(12), keyVersion: 1 }),
  });
  const store = {
    // controls.uncertain: the acknowledgement of the COMMIT is lost ('applied' or 'lost'); the
    // witness then decides with a fresh transaction, as identity-transaction.js does.
    async run(work, { witness } = {}) {
      const previous = structuredClone(state);
      const value = await store.attempt(work);
      if (!controls.uncertain) return value;
      if (controls.uncertain === 'lost') Object.assign(state, previous);
      controls.uncertain = false;
      let confirmed = false;
      if (witness) {
        await store.attempt(async tx => {
          confirmed = await witness.lock(tx) === true && await witness.read(tx) === tx.commandId;
          throw Object.assign(new Error('witness rollback'), { witnessRollback: true });
        }).catch(error => { if (!error.witnessRollback) throw error; });
      }
      if (confirmed) return value;
      throw Object.assign(new Error('IDENTITY_COMMIT_INDETERMINATE'), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
    },
    async attempt(work) {
      const data = structuredClone(state);
      const tx = { data, commandId: `command-${++commands}`, async query(sql, values) {
        if (sql.includes('hashtext')) return result(values[0].map((_, hash) => ({ hash })));
        if (sql.includes('pg_advisory_xact_lock')) { events.push('key'); return result([{}]); }
        if (sql.includes('FOR NO KEY UPDATE') || sql.includes('FOR UPDATE')) {
          events.push('user');
          return result(data.users.has(values[0]) ? [{}] : []);
        }
        assert.fail('Unexpected signup test query');
      } };
      events.push('begin');
      try {
        const value = await work(tx);
        Object.assign(state, data);
        events.push('commit');
        return value;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    },
    readSignup: read,
    readSignupByEmail: (tx, address) => structuredClone(byEmail(tx, address) ?? null),
    lockSignup(tx, id) {
      events.push('signup');
      controls.beforeLock?.(tx.data);
      return read(tx, id);
    },
    lockInstallation(tx, id) {
      events.push('installation');
      return structuredClone(tx.data.installs.get(id) ?? null);
    },
    now: () => controls.now,
    emailOwner: (tx, value) => [...tx.data.users.values()].find(user => user.email === value),
    nameOwner: (tx, value) => [...tx.data.users.values()].find(user => user.username === value),
    readEvidence(tx, { signupId, userId, installationId }) {
      events.push('evidence');
      return {
        user: tx.data.users.get(userId), tombstone: tx.data.tombstones.has(userId),
        vault: tx.data.vaults.get(userId),
        installation: tx.data.installs.get(installationId), ledger: tx.data.ledger.get(signupId) ?? [],
        otherEffects: false,
      };
    },
    updateSignup: (tx, id, patch) => Object.assign(tx.data.rows.get(id), patch),
    deleteSignup: (tx, id) => tx.data.rows.delete(id),
    insertSignup(tx, row) {
      if (controls.failInsert || tx.data.rows.has(row.id) || byEmail(tx, row.email_normalized)) {
        throw Object.assign(new Error('insert rejected'), { code: '23505' });
      }
      tx.data.rows.set(row.id, { ...row, archived_at: null, activated_user_id: null });
    },
    insertProvisional(tx, user) {
      events.push('provisional');
      tx.data.users.set(user.id, user);
    },
    reserveInstallation: (tx, { installationId, token, until }) =>
      tx.data.installs.set(installationId, { installation_id: installationId, token, until, user_id: null }),
    releaseReservation(tx, installationId, token) {
      if (tx.data.installs.get(installationId)?.token === token) tx.data.installs.delete(installationId);
    },
    bindInstallation: (tx, { installationId, userId }) =>
      tx.data.installs.set(installationId, { installation_id: installationId, user_id: userId }),
    finishUser: (tx, { userId, username, email, hash, salt }) => {
      tx.data.verification.delete(userId);
      Object.assign(tx.data.users.get(userId), { username, email, password_hash: hash, password_salt: salt, provisional_id: null });
    },
    writeVerification: (tx, verification) => tx.data.verification.set(verification.userId, verification),
    hasSession: (tx, { userId, sessionHash: hash }) => tx.data.sessions.get(hash)?.userId === userId,
    insertSession(tx, session) {
      if (controls.failSession) throw new Error('session rejected');
      tx.data.sessions.set(session.sessionHash, session);
    },
    codeFailures: (tx, quota) => tx.data.failures.get(quota.email)?.count ?? 0,
    consumeCodeFailure(tx, quota) {
      const count = store.codeFailures(tx, quota) + 1;
      tx.data.failures.set(quota.email, { ...quota, count });
      return { allowed: count <= quota.limit };
    },
    stampFailure: (tx, id) => tx.data.stamps.add(id),
  };
  const service = createIdentitySignups({
    store, prepareDelivery, pepper, createSignupId: () => controls.forcedId ?? `signup_${++nextId}`,
    derivePassword,
    random: size => Buffer.alloc(size, ++seq),
    enqueue: (tx, delivery) => secretDelivery.enqueue(tx.data.deliveries, delivery),
    cancelDeliveries: (tx, filter) => secretDelivery.cancelDeliveries(tx.data.deliveries, filter),
    bump: (tx, userId) => { tx.data.users.get(userId).generation = 2; },
  });
  const register = (input = {}) => service.register({ email, password, usernameBase: 'person', installationId: 'install', mailAllowed: true, ...input });
  const credentials = signup => ({ signupId: signup.signup_id, continuation: signup.continuation });
  const challenge = signup => {
    const outbox = [...state.deliveries.values()].findLast(delivery => delivery.signupId === signup.signup_id && delivery.state === 'PENDING');
    return JSON.parse(Buffer.from(outbox.secret.ciphertext, 'base64').toString()).link_token;
  };
  const verify = signup => service.verify({ ...credentials(signup), challenge: challenge(signup) });
  async function claim(signup, n = 1) { return service.claimSignup({ ...credentials(signup), activationId: uuid(n) }); }
  const finish = (signup, n = 1) => service.finishSignup({ signupId: signup.signup_id, activationId: uuid(n),
    sessionHash, sessionExpiresAt: controls.now + 100_000 });
  function vault(signup) {
    const userId = stableUserId(signup.signup_id);
    state.vaults.set(userId, { user_id: userId, telegram_chat_id: '10', used: false });
    return userId;
  }
  async function granted() {
    const signup = await register();
    await verify(signup);
    const proof = await claim(signup);
    vault(signup);
    return { signup, proof, row: () => state.rows.get(signup.signup_id) };
  }
  return { state, store, events, controls, service, register, credentials, challenge, verify, claim, finish, granted };
}

test('live registration recovery requires the current password and preserves N5 quotas', async () => {
  const h = setup();
  assert.deepEqual(await h.register({ mailAllowed: false }), { accepted: true, created: false });
  const signup = await h.register();
  assert.deepEqual(await h.register({ password: 'another-password' }), { accepted: true, created: false });
  assert.equal(h.state.deliveries.size, 1);
  const recovered = await h.register({ email: ' PERSON@EXAMPLE.TEST ', mailAllowed: false });
  assert.equal(recovered.signup_id, signup.signup_id);
  assert.notEqual(recovered.continuation, signup.continuation);
  await assert.rejects(h.service.status(h.credentials(signup)), { code: 'SIGNUP_CONTINUATION_INVALID' });
  h.state.failures.set(email, { count: 24 });
  await assert.rejects(h.service.verify({ ...h.credentials(recovered), challenge: '000000' }), { code: 'SIGNUP_CHALLENGE_INVALID' });
  assert.deepEqual(h.state.failures.get(email), { count: 25, limit: 25, email,
    scope: 'signup-code-failures:email', windowMs: 3_600_000 });
  await assert.rejects(h.verify(recovered), { code: 'SIGNUP_CHALLENGE_LOCKED' });
  assert.equal(h.state.rows.get(signup.signup_id).challenge_failures, 1);
});

test('recovery works with the real password KDF (scrypt, 128 hex digits): the same password resumes the signup', async () => {
  const h = setup({ derivePassword: hashPassword });
  const signup = await h.register();
  assert.match(h.state.rows.get(signup.signup_id).password_hash, /^[a-f0-9]{128}$/);
  assert.deepEqual(await h.register({ password: 'another-password' }), { accepted: true, created: false });
  const recovered = await h.register({ mailAllowed: false });
  assert.equal(recovered.signup_id, signup.signup_id);
  assert.notEqual(recovered.continuation, signup.continuation);
});

test('archival retains ACTIVE ID, revokes secrets, and commits with the replacement', async () => {
  const h = setup();
  const { signup, proof, row } = await h.granted();
  await h.finish(signup);
  h.state.users.get(proof.userId).email = 'new@example.test';
  h.controls.failInsert = true;
  await assert.rejects(h.register(), { code: '23505' }, 'P4 ACTIVE registers a new row and archives in its TX');
  assert.equal(row().archived_at, null, 'P4 archive rolls back with the failed insert');
  h.controls.failInsert = false;
  const replacement = await h.register();
  assert.equal(h.state.rows.size, 2, 'P4 archive retains row');
  assert.notEqual(replacement.signup_id, signup.signup_id, 'P4 ACTIVE ID cannot be reused');
  assert.equal(row().status, 'ACTIVE');
  assert.equal(row().verified_at, h.controls.now);
  assert.equal(row().archived_at, h.controls.now);
  assert.equal(row().continuation_hash, null);
  assert.equal(h.state.deliveries.get('delivery-1').state, 'CANCELLED');
  await assert.rejects(h.service.status(h.credentials(signup)), { code: 'SIGNUP_CONTINUATION_INVALID' });
});

test('ACTIVE never reuses its ID even when the allocator repeats it', async () => {
  const h = setup();
  const { signup, proof, row } = await h.granted();
  await h.finish(signup);
  h.state.users.get(proof.userId).email = 'moved@example.test';
  h.controls.forcedId = signup.signup_id;
  await assert.rejects(h.register(), { code: 'SIGNUP_ID_CONFLICT' }, 'P4 repeated ID rejected before archival');
  assert.equal(row().archived_at, null);
});

test('reopening denies unrelated evidence and retains the whole ledger', async () => {
  for (const seed of [
    (h, id, userId) => h.state.tombstones.add(userId),
    (h, id, userId) => h.state.vaults.set(userId, { user_id: userId, telegram_chat_id: '10' }),
    (h, id, userId) => { h.state.rows.get(id).activated_user_id = userId; },
    (h, id, userId) => {
      h.state.users.set(userId, { id: userId, provisional_id: `signup:${id}` });
      h.state.ledger.set(id, [{ step: 'user', state: 'DONE', idempotency_key: `signup:${id}:user`,
        external_ref: { user_id: userId, username: 'impossible while provisional' } }]);
    },
  ]) {
    const h = setup();
    const signup = await h.register();
    h.state.rows.get(signup.signup_id).status = 'CANCELLED';
    seed(h, signup.signup_id, stableUserId(signup.signup_id));
    const before = structuredClone(h.state);
    assert.deepEqual(await h.register(), { accepted: true, created: false }, 'P4 prohibited reopen');
    assert.deepEqual(h.state, before);
  }
});

test('reopen keeps row ID but rejects previous continuation, challenge and activation', async () => {
  const h = setup();
  const { signup, proof, row } = await h.granted();
  const oldChallenge = h.challenge(signup);
  await h.service.failSignup({ signupId: signup.signup_id, activationId: uuid(1), kind: 'permanent', code: 'EMAIL_TAKEN' });
  row().challenge_failures = 4;
  row().resend_count = 3;
  h.state.ledger.set(signup.signup_id, [{ step: 'user', state: 'DONE', idempotency_key: `signup:${signup.signup_id}:user`,
    external_ref: { user_id: proof.userId } }]);
  const reopened = await h.register({ password: 'second-password' });
  assert.equal(reopened.signup_id, signup.signup_id);
  assert.equal(row().verified_at, null, 'P4 verification reset');
  assert.equal(row().challenge_failures, 0);
  assert.equal(row().resend_count, 0);
  await assert.rejects(h.claim(signup, 2), { code: 'SIGNUP_CONTINUATION_INVALID' }, 'P4 claim needs current continuation');
  await assert.rejects(h.service.verify({ ...h.credentials(signup), challenge: oldChallenge }),
    { code: 'SIGNUP_CONTINUATION_INVALID' }, 'P4 verify needs current continuation');
  await assert.rejects(h.claim(reopened, 2), { code: 'SIGNUP_NOT_VERIFIED' }, 'P4 claim requires verification');
  await assert.rejects(h.service.verify({ ...h.credentials(reopened), challenge: oldChallenge }), { code: 'SIGNUP_CHALLENGE_INVALID' });
  await h.verify(reopened);
  await h.claim(reopened, 2);
  await assert.rejects(h.finish(reopened, 1), { code: 'SIGNUP_ACTIVATION_INVALID' }, 'P4 stale UUID with reused signup ID');
  assert.equal((await h.finish(reopened, 2)).user_id, proof.userId);
});

test('expired claim rolls back tentative user before committing only expiry', async () => {
  const h = setup();
  const signup = await h.register();
  await h.verify(signup);
  const row = h.state.rows.get(signup.signup_id);
  h.controls.now = row.expires_at;
  h.events.length = 0;
  await assert.rejects(h.claim(signup), { code: 'SIGNUP_EXPIRED' });
  assert.equal(h.state.users.size, 0);
  assert.equal(h.state.rows.get(signup.signup_id).status, 'EXPIRED');
  assert.deepEqual(h.events, ['begin', 'key', 'user', 'provisional', 'installation', 'signup', 'rollback',
    'begin', 'installation', 'signup', 'evidence', 'commit'], 'P4 rollback before expiry');
});

test('expiry preserves the replacement installation reservation', async () => {
  const h = setup();
  const { signup, row } = await h.granted();
  h.controls.now = row().expires_at;
  const other = { token: `signup:${signup.signup_id}:${uuid(2)}`, until: h.controls.now + 180_000 };
  h.state.installs.set('install', other);
  await assert.rejects(h.verify(signup), { code: 'SIGNUP_EXPIRED' });
  assert.deepEqual(h.state.installs.get('install'), other, 'P4 expiry only releases exact reservation');
  assert.equal(row().activation_id, null);
  assert.equal(row().activation_until, null);
});

test('finish and fail require live authorization beyond ID and UUID', async () => {
  for (const [message, alter, code] of [
    ['P4 activation verification', (h, p, row) => { row.verified_at = null; }, 'SIGNUP_ACTIVATION_INVALID'],
    ['P4 activation lease deadline', (h, p, row) => {
      // Without an installation, only the grant deadline stands between the old UUID and activation.
      row.installation_id = null;
      h.state.installs.delete('install');
      h.controls.now = p.until;
    }, 'SIGNUP_ACTIVATION_INVALID'],
    ['P4 expiry independent of lease', (h, p, row) => { row.expires_at = h.controls.now; }, 'SIGNUP_EXPIRED'],
    ['P4 activation reservation', h => { h.state.installs.get('install').token = 'other'; }, 'SIGNUP_ACTIVATION_INVALID'],
    ['P4 exact provisional', (h, p) => { h.state.users.get(p.userId).provisional_id = 'signup:different'; }, 'SIGNUP_ACTIVATION_INVALID'],
    ['P4 exclusive unused vault', (h, p) => { h.state.vaults.get(p.userId).used = true; }, 'SIGNUP_VAULT_UNAVAILABLE'],
  ]) {
    const h = setup();
    const { signup, proof, row } = await h.granted();
    alter(h, proof, row());
    const before = structuredClone(h.state);
    await assert.rejects(h.finish(signup), { code }, message);
    if (code === 'SIGNUP_ACTIVATION_INVALID') {
      await assert.rejects(h.service.failSignup({ signupId: signup.signup_id, activationId: uuid(1), kind: 'retry' }), { code }, message);
    }
    assert.deepEqual(h.state, before);
  }
});

test('finish commits identity, email verification, installation and session together', async () => {
  const h = setup();
  const { signup, proof, row } = await h.granted();
  h.controls.failSession = true;
  const before = structuredClone(h.state);
  await assert.rejects(h.finish(signup), /session rejected/);
  assert.deepEqual(h.state, before, 'P4 session failure rolls back activation');
  h.controls.failSession = false;
  await h.finish(signup);
  assert.equal(row().status, 'ACTIVE');
  assert.equal(row().password_hash, null);
  assert.equal(h.state.users.get(proof.userId).provisional_id, null);
  assert.equal(h.state.verification.get(proof.userId).emailHash, sha256String(email));
  assert.equal(h.state.installs.get('install').user_id, proof.userId);
  assert.equal(h.state.sessions.get(sessionHash).installationId, null);
  assert.deepEqual(await h.finish(signup), { status: 'ACTIVE', user_id: proof.userId, session_required: true });
  assert.equal(h.state.sessions.size, 1);
});

test('occupied email cancels activation while retaining evidence and leaving other account alone', async () => {
  const h = setup();
  const { signup, proof, row } = await h.granted();
  h.state.users.set('other', { id: 'other', email });
  await assert.rejects(h.finish(signup), { code: 'EMAIL_TAKEN' });
  assert.equal(row().status, 'CANCELLED');
  assert.equal(row().activation_error, 'EMAIL_TAKEN');
  assert.equal(h.state.users.get(proof.userId).provisional_id, `signup:${signup.signup_id}`);
  assert.equal(h.state.sessions.size, 0);
  assert.equal(h.state.installs.size, 0);
});

test('resend rotates challenge only with quota, retaining the email failure budget', async () => {
  const h = setup();
  const signup = await h.register();
  const challenge = h.challenge(signup);
  const row = h.state.rows.get(signup.signup_id);
  row.last_sent_at = h.controls.now;
  row.challenge_failures = 2;
  h.state.failures.set(email, { count: 8 });
  await assert.rejects(h.service.resend({ ...h.credentials(signup), mailAllowed: false }), { code: 'SIGNUP_RESEND_LIMIT' });
  await assert.rejects(h.service.resend({ ...h.credentials(signup), mailAllowed: true }), { code: 'SIGNUP_RESEND_COOLDOWN' });
  h.controls.now += 60_000;
  await h.service.resend({ ...h.credentials(signup), mailAllowed: true });
  assert.notEqual(h.challenge(signup), challenge);
  assert.equal(h.state.rows.get(signup.signup_id).challenge_failures, 0);
  assert.equal(h.state.failures.get(email).count, 8);
  assert.equal(h.state.deliveries.get('delivery-1').state, 'CANCELLED');
  assert.equal(h.state.rows.get(signup.signup_id).continuation_hash, digest(pepper, 'continuation', signup.continuation));
});

test('lost COMMIT acknowledgements are decided by the witness, never by rerunning the writer', async () => {
  for (const [mode, expected] of [['applied', true], ['lost', false]]) {
    const h = setup();
    const { signup, row } = await h.granted();
    h.controls.uncertain = mode;
    if (expected) {
      assert.equal((await h.finish(signup)).sessionHash, sessionHash, 'P4 finish witness accepts its session');
      assert.equal(row().status, 'ACTIVE');
    } else {
      await assert.rejects(h.finish(signup), { code: 'IDENTITY_COMMIT_INDETERMINATE' }, 'P4 finish witness without effect');
      assert.equal(row().status, 'PROVISIONING');
      assert.equal(h.state.sessions.size, 0);
    }
    const counted = setup();
    const pending = await counted.register();
    counted.controls.uncertain = mode;
    const verify = counted.verify(pending);
    if (expected) assert.equal((await verify).verified, true, 'P4 verify witness');
    else await assert.rejects(verify, { code: 'IDENTITY_COMMIT_INDETERMINATE' }, 'P4 verify witness without effect');
    assert.equal(counted.state.rows.get(pending.signup_id).verified_at != null, expected);
  }
});

test('a new signup interrupted at each step reopens without review unless an effect is uncertain', async () => {
  const steps = [
    ['claim', () => {}],
    ['vault', (h, id, userId) => h.state.ledger.set(id, [
      { step: 'user', state: 'DONE', idempotency_key: `signup:${id}:user`, external_ref: { user_id: userId } },
      { step: 'vault', state: 'DONE', idempotency_key: `signup:${id}:vault`, external_ref: { user_id: userId, telegram_chat_id: '10' } }])],
    ['pending ledger', (h, id) => h.state.ledger.set(id, [{ step: 'installation', state: 'PENDING', attempt_count: 0,
      idempotency_key: `signup:${id}:installation`, external_ref: {} }])],
  ];
  for (const [name, seed] of steps) {
    const h = setup();
    const { signup, proof, row } = await h.granted();
    seed(h, signup.signup_id, proof.userId);
    h.controls.now = row().expires_at;
    const reopened = await h.register();
    assert.equal(reopened.signup_id, signup.signup_id, `P4 reopen after ${name}`);
    assert.equal(row().status, 'DELIVERY_PENDING');
    assert.equal(row().activation_id, null);
    assert.equal(h.state.users.get(proof.userId).provisional_id, `signup:${signup.signup_id}`);
    assert.equal(h.state.installs.has('install'), false, 'P4 expiry released only its own reservation');
  }
  const h = setup();
  const { signup, proof, row } = await h.granted();
  h.state.ledger.set(signup.signup_id, [{ step: 'vault', state: 'RUNNING', attempt_count: 1, started_at: 1,
    idempotency_key: `signup:${signup.signup_id}:vault`, external_ref: { user_id: proof.userId, telegram_chat_id: '99' } }]);
  h.controls.now = row().expires_at;
  const before = structuredClone(h.state);
  assert.deepEqual(await h.register(), { accepted: true, created: false }, 'P4 uncertain effect goes to review');
  assert.deepEqual(h.state, before);
});

// §4.5 row 1 and §1.5: expiry is the release. §4.2 governs only a live reservation.
// A rejection becomes its code, so each case fails by its own assertion.
const claimStatus = promise => promise.then(result => result.status, error => error.code);
const foreignToken = (index, id) => ['oauth:other-flow', `signup:${id}:${uuid(9)}`][index];

async function verifiedWith(index, offset) {
  const h = setup();
  const pending = await h.register();
  await h.verify(pending);
  h.state.installs.set('install', { installation_id: 'install', token: foreignToken(index, pending.signup_id),
    until: h.controls.now + offset, user_id: null });
  return { h, pending };
}

test('claim replaces a live reservation only when it holds the previous UUID token (§4.2)', async () => {
  const h = setup();
  const { signup, proof } = await h.granted();
  h.controls.now = proof.until;
  h.state.installs.get('install').until = h.controls.now + 1_000;
  assert.equal(await claimStatus(h.claim(signup, 2)), 'PROVISIONING', 'P4 own live reservation replaced');
  assert.equal(h.state.installs.get('install').token, `signup:${signup.signup_id}:${uuid(2)}`);
});

test('claim takes a foreign expired reservation (§4.5 row 1)', async () => {
  for (const index of [0, 1]) {
    const { h, pending } = await verifiedWith(index, -1);
    assert.equal(await claimStatus(h.claim(pending, 3)), 'PROVISIONING', 'P4 foreign expired reservation taken');
    assert.equal(h.state.installs.get('install').token, `signup:${pending.signup_id}:${uuid(3)}`);
  }
});

test('claim leaves a foreign live reservation untouched: INSTALLATION_CLAIM_BUSY', async () => {
  for (const index of [0, 1]) {
    const { h, pending } = await verifiedWith(index, 1);
    const before = structuredClone(h.state);
    assert.equal(await claimStatus(h.claim(pending, 3)), 'INSTALLATION_CLAIM_BUSY', 'P4 foreign live reservation kept');
    assert.deepEqual(h.state, before);
  }
});

test('resend rereads the detached row on each retry after a concurrent CODE_SENT', async () => {
  const h = setup();
  const signup = await h.register();
  const challenge = h.challenge(signup);
  let changes = 0;
  h.controls.beforeLock = data => {
    if (changes++ > 0) return;
    // The worker commits CODE_SENT between the detached read and the lock.
    h.state.rows.get(signup.signup_id).status = 'CODE_SENT';
    data.rows.get(signup.signup_id).status = 'CODE_SENT';
  };
  const outcome = await h.service.resend({ ...h.credentials(signup), mailAllowed: true })
    .then(() => 'resent', error => error.code);
  assert.equal(outcome, 'resent', 'P4 resend completes within the retries');
  assert.notEqual(h.challenge(signup), challenge);
  assert.equal(h.state.rows.get(signup.signup_id).resend_count, 1);
});
