'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sha256String } = require('../auth-helpers');
const {
  createIdentityAccountAuth, loginCandidate, emailCandidate, tokenCandidate, requireProof, requireSession,
  permitSensitive, spendRecoveryCode, oauthSnapshot, requireOAuthEpoch, requirePublicOAuthProof, listNotices,
} = require('../identity-account-auth');
const { EXPORTED_ACCOUNT_FIELDS } = require('../account-projection');
const { createDeliveryPreparer, createDeliveryProcessor } = require('../identity-account-delivery');
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope');
const { createDeliveryDouble } = require('./helpers/identity-delivery-double.cjs');

const email = 'a@example.test';
const nextEmail = 'b@example.test';
const userId = 'user-a';
const sessionHash = '1'.repeat(64);
const permitHash = '2'.repeat(64);
const tokenHash = '3'.repeat(64);
const replacementHash = '4'.repeat(64);
const actor = { userId, sessionHash, permitHash };
const proof = { kind: 'password', userId, generation: '9007199254740995' };
const password = { hash: 'derived', salt: 'salt', algorithm: 'scrypt' };
const date = '2030-01-01T00:00:00.000Z';
const epoch = 'a'.repeat(32);
const requestId = 'emc_1';
const live = { session_key_hash: sessionHash, expires_at: date, installation_id: 'install-1' };
const pending = {
  request_id: requestId, session_key_hash: sessionHash, old_email: email, new_email: nextEmail, token_hash: tokenHash,
  state: 'PENDING', expired: false, expires_at: date, attempt_count: 0, delivery_count: 1, retry_ms: 0,
};

const lockUser = [/^SELECT id FROM users .* FOR NO KEY UPDATE$/, [{ id: userId }], [userId]];
const readSession = [/FROM auth_sessions s JOIN users.*s.session_key_hash = \$2/, [live], [userId, sessionHash]];
const currentEmail = [/SELECT u.password_hash IS NOT NULL.*lower\(btrim\(u.email\)\) = \$2/,
  [{ has_password: true, email_hash: sha256String(email) }], [userId, email]];
const permit = [/^DELETE FROM account_tokens .*consumed_at IS NULL .* RETURNING method/,
  [{ method: 'password' }], [userId, sessionHash, permitHash]];
const expiry = [/^UPDATE auth_email_changes SET state = 'EXPIRED'/, []];
const clearPermits = [/^DELETE FROM account_tokens .*kind = 'reauth'/, []];
const bump = [/auth_generation = auth_generation \+ 1, auth_bump_xid = pg_current_xact_id\(\)/,
  [{ generation: '9007199254740996' }], [userId]];
const writePassword = [/^UPDATE users SET password_hash/, 1, [userId, 'derived', 'salt', 'scrypt']];
const notices = [[/^INSERT INTO account_notices/, 1], [/^DELETE FROM account_notices .*OFFSET 100/, 1, [userId]]];
const revoke = [/^UPDATE direct_capabilities.*status IN \('ACTIVE', 'AUTHORIZED'\)/, 2];
const deleteSessions = [/^DELETE FROM auth_sessions WHERE user_id = \$1$/, 2, [userId]];

// This double receives executed SQL and models its result. No test loads implementation text.
function scripted(steps) {
  let index = 0;
  const query = async (sql, values) => {
    const [pattern, response, expected] = steps[index++] ?? [];
    assert.ok(pattern, 'unexpected query');
    assert.match(sql.replace(/\s+/g, ' ').trim(), pattern);
    if (expected) assert.deepEqual(values, expected);
    if (response instanceof Error) throw response;
    if (typeof response === 'number') return { rowCount: response, rows: [] };
    return { rowCount: response.length, rows: response };
  };
  return { query, done: () => assert.equal(index, steps.length, 'all expected queries executed') };
}

function fixture() {
  const mail = createDeliveryDouble();
  let id = 0;
  const prepareDelivery = createDeliveryPreparer({
    createId: () => `delivery-${++id}`,
    encrypt: () => ({ ciphertext: Buffer.from('encrypted'), nonce: Buffer.from('nonce'), keyVersion: 1 }),
  });
  const auth = createIdentityAccountAuth({
    prepareDelivery, enqueue: (tx, delivery) => mail.enqueue(tx.mail, delivery),
    cancelDeliveries: (tx, filter) => mail.cancelDeliveries(tx.mail, filter),
    lockEmail: (tx, address) => tx.query('SELECT lock_email($1)', [address]),
  });
  const prepare = (kind, subjectRef, address = email) =>
    auth.prepareMail({ kind, userId, subjectRef, email: address, token: 'raw', expiresAt: date, now: Date.parse(date) });
  async function run(steps, work) {
    const tx = scripted(steps);
    const result = await mail.transact(rows => work({ query: tx.query, mail: rows }));
    tx.done();
    return result;
  }
  return { auth, mail, prepare, run };
}

test('login captures generation with credentials and factor and excludes inactive accounts', async () => {
  const candidate = { userId, generation: proof.generation, ...password, factor_id: 'factor' };
  const tx = scripted([[/auth_generation::text .*m.secret_ciphertext, .*provisional_id IS NULL .*account_tombstones/,
    [candidate], [email]]]);
  assert.deepEqual(await loginCandidate(tx.query, ' A@EXAMPLE.TEST '), candidate);
  tx.done();
});

test('G rejects an old password proof after an A to B to A change', async () => {
  const tx = {
    async query(sql, values) {
      const current = '9007199254740996';
      const stale = /u.auth_generation::text = \$2/.test(sql) && values[1] !== current;
      return { rowCount: stale ? 0 : 1 };
    },
  };
  await requireProof(tx, { ...proof, generation: '9007199254740996' });
  await assert.rejects(requireProof(tx, proof), { code: 'IDENTITY_PROOF_INVALID' });
});

test('S rejects another user, a revoked session, or expiry after locking', async () => {
  const f = fixture();
  const invalid = [/s.user_id = \$1 AND s.session_key_hash = \$2 AND s.expires_at > statement_timestamp\(\).*account_tombstones/,
    [], [userId, sessionHash]];
  await assert.rejects(f.run([lockUser, invalid], tx =>
    f.auth.changePassword(tx, { actor, proof, email, password, replacementHash, noticeId: 'notice' })),
  { code: 'SESSION_INVALID' });
  const valid = scripted([readSession]);
  assert.deepEqual(await requireSession(valid, actor), live);
  valid.done();
});

test('password rotation bumps exactly once, keeps expiry and revokes only the old session capabilities', async () => {
  const f = fixture();
  const result = await f.run([
    lockUser, readSession, currentEmail, [/u.auth_generation::text = \$2/, 1], expiry, clearPermits, bump, writePassword,
    expiry, clearPermits, [/^UPDATE auth_sessions SET session_key_hash = \$3, last_seen_at = statement_timestamp\(\) WHERE/,
      [live], [userId, sessionHash, replacementHash]],
    [revoke[0], 1, [userId, sessionHash, 'password_change']], ...notices,
  ], tx => f.auth.changePassword(tx, { actor, proof, email, password, replacementHash, noticeId: 'notice' }));
  assert.deepEqual(result, { sessionHash: replacementHash, expiresAt: date });
});

test('setting a first password consumes a permission before invalidating all other permissions', async () => {
  const f = fixture();
  await f.run([
    lockUser, readSession, [currentEmail[0], [{ has_password: false, email_hash: sha256String(email) }], currentEmail[2]],
    expiry, permit, clearPermits, bump, writePassword, expiry, clearPermits,
    [/^UPDATE auth_sessions SET session_key_hash/, [live]], revoke, ...notices,
  ], tx => f.auth.changePassword(tx, { actor, email, password, replacementHash, noticeId: 'notice' }));
});

test('endSession cancels the initiated challenge, clears only that session permissions, and is idempotent', async () => {
  const f = fixture();
  const delivery = f.prepare('email_change_confirmation', requestId, nextEmail);
  await f.mail.transact(tx => f.mail.enqueue(tx, delivery));
  const args = { userId, sessionHash, reason: 'session_revoke_one' };
  const scoped = [clearPermits[0], 1, [userId, sessionHash]];
  const remove = [/^DELETE FROM auth_sessions WHERE user_id = \$1 AND session_key_hash = \$2/, [live], [userId, sessionHash]];
  assert.equal(await f.run([[expiry[0], [pending]], scoped, remove, revoke], tx => f.auth.endSession(tx, args))
    .then(row => row.installation_id), 'install-1');
  assert.equal(await f.run([expiry, scoped, [remove[0], []], revoke], tx => f.auth.endSession(tx, args)), null);
  assert.equal(f.mail.snapshot()[0].state, 'CANCELLED');
});

test('only a live unspent permission or one exact recovery row can be spent', async () => {
  const recovery = [/^DELETE FROM mfa_recovery_codes WHERE user_id = \$1 AND code_hash = \$2/, 1, [userId, tokenHash]];
  const tx = scripted([permit, [permit[0], [], permit[2]], recovery, [recovery[0], 0, recovery[2]]]);
  assert.equal(await permitSensitive(tx, actor), 'password');
  await assert.rejects(permitSensitive(tx, actor), { code: 'REAUTH_REQUIRED' });
  await spendRecoveryCode(tx, userId, tokenHash);
  await assert.rejects(spendRecoveryCode(tx, userId, tokenHash), { code: 'IDENTITY_PROOF_INVALID' });
  tx.done();
});

test('reset and verification request recheck the current email and leave no outbox on failure', async () => {
  const f = fixture();
  const candidate = scripted([[/SELECT u.id AS "userId".*provisional_id IS NULL.*account_tombstones/,
    [{ userId, email }], [email]]]);
  assert.deepEqual(await emailCandidate(candidate.query, email.toUpperCase()), { userId, email });
  candidate.done();
  for (const kind of ['password_reset', 'email_verification']) {
    const args = { userId, email, kind, tokenHash, noticeId: 'notice', delivery: f.prepare(kind, tokenHash) };
    const insert = [/^INSERT INTO account_tokens/, 1, [tokenHash, userId, kind, date]];
    // E2: a new reset code replaces the account's previous one (one live short code per account).
    const replace = kind === 'password_reset'
      ? [[/^DELETE FROM account_tokens WHERE user_id = \$1 AND kind = 'password_reset'$/, 1, [userId]]] : [];
    const before = f.mail.snapshot();
    const stale = {
      async query(sql) {
        if (sql.includes('FROM users WHERE')) return { rowCount: 1 };
        if (sql.includes('SELECT u.password_hash')) {
          return { rows: /lower\(btrim\(u.email\)\) = \$2/.test(sql) ? [] : [{}] };
        }
        assert.fail('stale email must not write');
      },
    };
    await f.mail.transact(async mail => assert.equal(await f.auth.requestToken({ ...stale, mail }, args), null));
    await assert.rejects(f.run([lockUser, [currentEmail[0], [{}]], ...replace, [insert[0], new Error('write failed')]],
      tx => f.auth.requestToken(tx, args)), /write failed/);
    assert.deepEqual(f.mail.snapshot(), before);
    assert.deepEqual(await f.run([lockUser, [currentEmail[0], [{}]], ...replace, insert, ...notices],
      tx => f.auth.requestToken(tx, args)), { tokenHash });
  }
  assert.deepEqual(f.mail.snapshot().map(row => row.state), ['PENDING', 'PENDING']);
});

test('reset requires exactly one unexpired token and does not issue a session', async () => {
  const f = fixture();
  const read = scripted([[/account_tokens t JOIN users.*account_tombstones/, [{ userId, email }], ['password_reset', tokenHash]]]);
  assert.deepEqual(await tokenCandidate(read.query, 'password_reset', tokenHash), { userId, email });
  read.done();
  const consume = [/^DELETE FROM account_tokens .*kind = \$2 AND token_hash = \$3 AND expires_at > statement_timestamp/,
    1, [userId, 'password_reset', tokenHash]];
  const args = { userId, email, tokenHash, password, noticeId: 'notice' };
  for (const count of [0, 2]) {
    await assert.rejects(f.run([lockUser, currentEmail, expiry, [consume[0], count, consume[2]]],
      tx => f.auth.resetPassword(tx, args)), { code: 'ACCOUNT_TOKEN_INVALID' });
  }
  assert.deepEqual(await f.run([lockUser, currentEmail, expiry, consume, clearPermits, bump, writePassword,
    [/^DELETE FROM account_tokens .*kind = 'password_reset'/, 1], clearPermits, deleteSessions, revoke, ...notices],
  tx => f.auth.resetPassword(tx, args)), { hash: 'derived', salt: 'salt' });
});

test('verification consumes only the matching token and keeps other tokens and sessions', async () => {
  const f = fixture();
  await f.run([lockUser, currentEmail,
    [/^DELETE FROM account_tokens .*kind = \$2 AND token_hash = \$3/, 1, [userId, 'email_verification', tokenHash]],
    [/^INSERT INTO user_email_verifications/, 1, [userId, sha256String(email)]], ...notices],
  tx => f.auth.verifyEmail(tx, { userId, email, tokenHash, noticeId: 'notice' }));
});

test('OAuth snapshot is exact text from the primary with the epoch, bounded to 8 KB', async () => {
  const prefix = '9007199254740993:9007199254740999:';
  const snapshot = prefix + '9007199254740994';
  const params = [`beatgaler-single-cloud-guard:${epoch}`];
  const sql = /pg_current_snapshot\(\)::text AS snapshot WHERE NOT pg_is_in_recovery\(\).*JOIN pg_locks l ON l.pid = a.pid.*l.granted/;
  for (const value of [snapshot, prefix + '1'.repeat(8192 - prefix.length)]) {
    const tx = scripted([[sql, [{ snapshot: value }], params]]);
    assert.equal(await oauthSnapshot(tx.query, epoch), value);
    tx.done();
  }
  for (const value of [123, snapshot + '\n', prefix + '1'.repeat(8193 - prefix.length)]) {
    const tx = scripted([[sql, [{ snapshot: value }], params]]);
    await assert.rejects(oauthSnapshot(tx.query, epoch), { code: 'OAUTH_SNAPSHOT_UNAVAILABLE' });
  }
});

test('each epoch check clears PG stats and requires the exact granted primary lock', async () => {
  const sql = /NOT pg_is_in_recovery\(\).*l.pid = a.pid.*a.application_name = \$1.*l.locktype = 'advisory'.*l.database = .*l.classid = .*42475343.*l.objid = .*4c4f5544.*l.objsubid = 1.*l.mode = 'ExclusiveLock' AND l.granted/;
  const clear = [/^SELECT pg_stat_clear_snapshot\(\)$/, []];
  const tx = scripted([clear, [sql, [{ valid: true }]], clear, [sql, [{ valid: false }]]]);
  await requireOAuthEpoch(tx.query, epoch);
  await assert.rejects(requireOAuthEpoch(tx.query, epoch), { code: 'OAUTH_EPOCH_INVALID' });
  tx.done();
});

test('provider proof delegates xid visibility to PostgreSQL in addition to G', async () => {
  const snapshot = '9007199254740993:9007199254740999:9007199254740994';
  const provider = { ...proof, kind: 'provider' };
  const predicate = /auth_generation::text = \$2.*u.auth_bump_xid IS NULL OR pg_visible_in_snapshot\(u.auth_bump_xid, \$3::pg_snapshot\)/;
  const tx = scripted([[predicate, 1, [userId, proof.generation, snapshot]], [predicate, 0]]);
  assert.throws(() => requirePublicOAuthProof(tx, provider), { code: 'IDENTITY_PROOF_INVALID' });
  await requirePublicOAuthProof(tx, provider, snapshot);
  await assert.rejects(requirePublicOAuthProof(tx, provider, snapshot), { code: 'IDENTITY_PROOF_INVALID' });
  tx.done();
});

test('email challenge starts atomically and cannot be confirmed from a legacy row without an initiator', async () => {
  const f = fixture();
  const delivery = f.prepare('email_change_confirmation', requestId, nextEmail);
  const user = [/^SELECT email FROM users/, [{ email }], [userId]];
  const change = [/FROM auth_email_changes WHERE user_id = \$1 FOR UPDATE/, []];
  const exists = [/^SELECT 1 FROM users WHERE id <>/, []];
  const challenge = [/^INSERT INTO auth_email_changes .*session_key_hash/, 1,
    [userId, sessionHash, email, nextEmail, requestId, tokenHash, date, 1]];
  await assert.rejects(f.run([lockUser, readSession, user, exists, change, expiry, challenge, [permit[0], []]],
    tx => f.auth.startEmailChange(tx, { actor, oldEmail: email, newEmail: nextEmail, requestId, tokenHash, delivery })),
  { code: 'REAUTH_REQUIRED' });
  assert.deepEqual(f.mail.snapshot(), []);
  assert.equal((await f.run([lockUser, readSession, user, exists, change, expiry, challenge, permit], tx =>
    f.auth.startEmailChange(tx, { actor, oldEmail: email, newEmail: nextEmail, requestId, tokenHash, delivery }))).request_id, requestId);
  await assert.rejects(f.run([[/lock_email/, []], [/^SELECT id FROM users .* FOR UPDATE$/, 1], readSession,
    [change[0], [{ ...pending, session_key_hash: null }]]],
  tx => f.auth.confirmEmailChange(tx, { actor, prior: pending, tokenHash })), { code: 'EMAIL_CHANGE_INVALID' });
});

test('email confirmation keeps the pending request confirmed and queues an immutable notice for the old email', async () => {
  const f = fixture();
  const confirmation = f.prepare('email_change_confirmation', requestId, nextEmail);
  const oldEmailNotice = f.prepare('email_changed_notice', requestId);
  assert.equal(oldEmailNotice.expiresAt.toISOString(), '2030-01-08T00:00:00.000Z');
  await f.mail.transact(tx => f.mail.enqueue(tx, confirmation));
  const read = [/FROM auth_email_changes WHERE user_id = \$1 FOR UPDATE/, [pending]];
  const base = [[/lock_email/, [], [nextEmail]], [/^SELECT id FROM users .* FOR UPDATE$/, 1], readSession, read, readSession];
  const invalid = await f.run([...base, [/SET state = \$2, attempt_count = \$3/, 1, [userId, 'PENDING', 1, tokenHash]]],
    tx => f.auth.confirmEmailChange(tx, { actor, prior: pending, tokenHash: 'f'.repeat(64), oldEmailNotice }));
  assert.equal(invalid.code, 'EMAIL_CHANGE_INVALID');
  assert.equal(invalid.evidence.attempts, 1);
  const result = await f.run([...base, [/^SELECT email FROM users/, [{ email }]], [/^SELECT 1 FROM users WHERE id <>/, []],
    [/^SELECT password_hash IS NOT NULL AS has_password/, [{ has_password: true }], [userId]], [/SET state = 'CONFIRMED'/, 1], expiry, clearPermits, bump, [/^UPDATE users SET email/, 1, [userId, nextEmail]],
    [/^INSERT INTO user_email_verifications/, 1, [userId, sha256String(nextEmail)]],
    [/^DELETE FROM account_tokens .*kind IN/, 2], clearPermits, deleteSessions, revoke],
  tx => f.auth.confirmEmailChange(tx, { actor, prior: pending, tokenHash, oldEmailNotice }));
  assert.equal(result.email, nextEmail);
  assert.equal(result.old_email_notified, false);
  assert.deepEqual(f.mail.snapshot().map(row => [row.kind, row.state, row.destinationHash]), [
    ['email_change_confirmation', 'CANCELLED', sha256String(nextEmail)],
    ['email_changed_notice', 'PENDING', sha256String(email)],
  ]);
});

test('resend keeps the initiating session, cancels only the old challenge, and preserves earlier notices', async () => {
  const f = fixture();
  const previousNotice = f.prepare('email_changed_notice', 'emc_previous');
  const oldChallenge = f.prepare('email_change_confirmation', requestId, nextEmail);
  const delivery = f.prepare('email_change_confirmation', 'emc_2', nextEmail);
  const secondSession = '9'.repeat(64);
  await f.mail.transact(tx => {
    f.mail.enqueue(tx, previousNotice);
    f.mail.enqueue(tx, oldChallenge);
  });
  const result = await f.run([lockUser, [readSession[0], [{ ...live, session_key_hash: secondSession }], [userId, secondSession]],
    [/FROM auth_email_changes WHERE user_id = \$1 FOR UPDATE/, [pending]], readSession, [expiry[0], [pending]],
    [/^INSERT INTO auth_email_changes/, 1, [userId, sessionHash, email, nextEmail, 'emc_2', replacementHash, date, 2]]],
  tx => f.auth.resendEmailChange(tx, { actor: { ...actor, sessionHash: secondSession }, prior: pending,
    requestId: 'emc_2', tokenHash: replacementHash, delivery }));
  assert.equal(result.request_id, 'emc_2');
  assert.deepEqual(f.mail.snapshot().map(row => row.state), ['PENDING', 'CANCELLED', 'PENDING']);
});

test('a Web link spends the permission only after S and the current epoch pass', async () => {
  const f = fixture();
  const clear = [/^SELECT pg_stat_clear_snapshot/, []];
  const epochQuery = [/a.application_name = \$1/, [{ valid: true }], [`beatgaler-single-cloud-guard:${epoch}`]];
  await assert.rejects(f.run([lockUser, readSession, clear, [epochQuery[0], [{ valid: false }]]],
    tx => f.auth.permitProviderLink(tx, actor, epoch)), { code: 'OAUTH_EPOCH_INVALID' });
  assert.deepEqual(await f.run([lockUser, readSession, clear, epochQuery,
    [/SELECT auth_generation::text/, [{ generation: proof.generation }]], permit],
  tx => f.auth.permitProviderLink(tx, actor, epoch)), { userId, sessionHash, generation: proof.generation });
});

test('export gives exactly the user-facing fields: no internal id, token date, installation or storage chat', async () => {
  const f = fixture();
  // What the database could hand back beyond the asked columns must not reach the export either.
  const user = { id: userId, email, username: 'a', created_at: new Date(date), exported_at: new Date(date),
    unique_email: true, email_hash: sha256String(email), mfa_enabled: true };
  const result = await f.run([lockUser, readSession, [/^SELECT u\.username, u\.email, u\.created_at/, [user]],
    [/^SELECT provider, profile->>'username' AS username,\s+profile->>'name' AS name, profile->>'email' AS email\s+FROM provider_identities/, [
      { provider: 'google', username: null, name: 'Public Name', email: 'public@gmail.test', provider_subject: 'g-123' },
      { provider: 'x', username: 'public', name: null, email: null, provider_subject: '123', token_expires_at: date,
        profile: { accessToken: 'private', profileSyncedAt: 1 } },
    ]], permit, ...notices], tx => f.auth.exportAccount(tx, { actor, receiptId: 'export_1' }));
  // The scripted transaction refuses any further statement: installations and vaults are no longer read.
  assert.deepEqual(result, { ok: true, receipt_id: 'export_1', exported_at: date, export: {
    account: { username: 'a', email, created_at: date, email_verified: true, mfa_enabled: true },
    providers: [{ provider: 'google', name: 'Public Name', email: 'public@gmail.test' }, { provider: 'x', username: 'public' }],
  } });
  assert.deepEqual(Object.keys(result.export.account), [...EXPORTED_ACCOUNT_FIELDS]);
  assert.doesNotMatch(JSON.stringify(result.export), new RegExp(`${userId}|export_1|123|private|Synced|expires`, 'i'));
});

test('deletion removes all auth tables, cancels mail and retains signup and vault evidence', async () => {
  const f = fixture();
  const targetTables = ['auth_sessions', 'provider_identities', 'mfa_factors', 'mfa_recovery_codes',
    'account_tokens', 'account_notices', 'user_email_verifications'];
  const remaining = new Set(targetTables);
  const signup = { id: 'signup-1' };
  const delivery = f.prepare('password_reset', tokenHash);
  await f.mail.transact(tx => {
    f.mail.enqueue(tx, delivery);
    f.mail.enqueue(tx, { id: 'signup-delivery', signupId: signup.id });
    f.mail.enqueue(tx, { id: 'other-delivery', userId: 'other-user' });
  });
  const before = scripted([lockUser, readSession, [/FROM account_installations.*FOR NO KEY UPDATE/, []],
    [/FROM pending_signups .*FOR UPDATE/, [signup]], [/^DELETE FROM account_installations/, 1],
    [/^UPDATE pending_signups .*'ACTIVE'.*'CANCELLED'.*continuation_hash = NULL.*activation_until = NULL/, 1],
    [expiry[0], [pending]], [permit[0], [{ method: 'oauth:x' }], permit[2]],
    [/^UPDATE users SET password_hash = NULL.*password_salt = NULL.*password_hash_algorithm = NULL/, 1, [userId]]]);
  const after = scripted([[/^INSERT INTO account_tombstones/, [{ deleted_at: date }]], revoke,
    [/^SELECT account_close\(\$1\)$/, 1, [userId]]]); // 0117: after the tombstone, in the same transaction
  const result = await f.mail.transact(mail => f.auth.deleteAccount({
    mail,
    async query(sql, values) {
      const deleted = /^DELETE FROM ([a-z_]+) WHERE user_id = \$1$/.exec(sql)?.[1];
      if (targetTables.includes(deleted)) {
        assert.deepEqual(values, [userId]);
        assert.equal(remaining.delete(deleted), true);
        return { rowCount: 1 };
      }
      if (sql.includes('INSERT INTO account_tombstones')) {
        assert.deepEqual([...remaining], [], 'the tombstone is written after the seven deletions');
      }
      if (sql.includes('INSERT INTO account_tombstones') || sql.includes('UPDATE direct_capabilities') || sql.includes('account_close')) {
        return after.query(sql, values);
      }
      return before.query(sql, values);
    },
  }, { actor, receiptId: 'delete_1', retentionDays: 30 }));
  assert.deepEqual([...remaining], [], 'all seven auth tables cleaned');
  assert.equal(result.receipt.retention_days, 0);
  assert.deepEqual(f.mail.snapshot().map(row => row.state), ['CANCELLED', 'CANCELLED', 'PENDING']);
  before.done();
  after.done();
});

test('notices are read with S alone, without locking U', async () => {
  const f = fixture();
  const rows = [{ id: 'n1', type: 'email_verified', details: {}, created_at: date }];
  const result = await f.run([readSession,
    [/^SELECT id, type, details, created_at FROM account_notices WHERE user_id = \$1/, rows, [userId]]],
  tx => listNotices(tx, actor));
  assert.deepEqual(result, [{ ...rows[0], created_at: date }]);
});

// Crosses P2-A and P2-C: the payload auth encrypts must be the one the worker claims.
test('every account mail prepared by auth is claimed by the delivery worker after real decryption', async () => {
  const key = Buffer.alloc(32, 5);
  const expiresAt = new Date(date);
  const at = Date.parse('2029-12-31T00:00:00.000Z');
  let ids = 0;
  const prepareDelivery = createDeliveryPreparer({
    createId: () => `mail-${++ids}`,
    encrypt: (plaintext, { aad }) => encryptSecretForStorage(plaintext, { aad, key, keyVersion: 2 }),
  });
  const decrypt = ({ ciphertext, nonce, keyVersion }, { aad }) => JSON.parse(decryptSecretFromStorage({
    ciphertext: Buffer.from(ciphertext, 'base64'), nonce: Buffer.from(nonce, 'base64'), keyVersion,
  }, { aad, resolveKey: version => (version === 2 ? key : undefined) }));
  for (const [kind, subjectRef, address] of [['password_reset', tokenHash, email], ['email_verification', tokenHash, email],
    ['email_change_confirmation', requestId, nextEmail], ['email_changed_notice', requestId, email]]) {
    const auth = createIdentityAccountAuth({ prepareDelivery });
    const delivery = auth.prepareMail({ kind, userId, subjectRef, email: address, token: 'raw-token', expiresAt, now: at });
    const current = { userId, subjectRef, deleted: false, expiresAt, email: address, accountEmail: address,
      status: 'PENDING', consumed: false };
    const mail = createDeliveryDouble([], { now: () => at, readCurrent: () => current });
    await mail.transact(tx => mail.enqueue(tx, delivery));
    const alerts = [];
    const processor = createDeliveryProcessor({ store: mail.store, decrypt, signupPepper: 'unused',
      createClaimId: () => 'claim-1', alert: code => alerts.push(code), send: () => assert.fail('no send in claim') });
    const claim = await processor.claim();
    assert.equal(claim?.kind, kind, `${kind} is claimed, not cancelled`);
    assert.deepEqual(claim.secret, kind === 'email_changed_notice' ? { email: address } : { email: address, token: 'raw-token' });
    assert.deepEqual([mail.snapshot()[0].state, alerts], ['SENDING', []]);
  }
});

test('an account without an email (provider sign-in) can start adding its first one', async () => {
  const exists = [/^SELECT 1 FROM users WHERE id <>/, []];
  const change = [/FROM auth_email_changes WHERE user_id = \$1 FOR UPDATE/, []];
  const challenge = [/^INSERT INTO auth_email_changes .*session_key_hash/, 1,
    [userId, sessionHash, null, nextEmail, requestId, tokenHash, date, 1]];
  // No email on the account and none in the request is the same state: it is not "the email changed meanwhile".
  for (const stored of [null, '']) {
    const f = fixture();
    const delivery = f.prepare('email_change_confirmation', requestId, nextEmail);
    const user = [/^SELECT email FROM users/, [{ email: stored }], [userId]];
    // It is proven with the provider the account signs in with, not with a password it does not have.
    await assert.rejects(f.run([lockUser, readSession, user, exists, change, expiry, challenge, permit], tx =>
      f.auth.startEmailChange(tx, { actor, oldEmail: null, newEmail: nextEmail, requestId, tokenHash, delivery })),
    { code: 'EMAIL_CHANGE_PROVIDER_REAUTH_REQUIRED' });
    const byProvider = [permit[0], [{ method: 'oauth:x' }], permit[2]];
    assert.equal((await f.run([lockUser, readSession, user, exists, change, expiry, challenge, byProvider], tx =>
      f.auth.startEmailChange(tx, { actor, oldEmail: null, newEmail: nextEmail, requestId, tokenHash, delivery }))).request_id, requestId);
  }
  // Another email on the account than the one the request saw is still stale.
  const f = fixture();
  const delivery = f.prepare('email_change_confirmation', requestId, nextEmail);
  await assert.rejects(f.run([lockUser, readSession, [/^SELECT email FROM users/, [{ email }], [userId]]], tx =>
    f.auth.startEmailChange(tx, { actor, oldEmail: null, newEmail: nextEmail, requestId, tokenHash, delivery })),
  { code: 'EMAIL_CHANGE_STALE' });
});

test('the first email of an account without a password is confirmed together with its first password', async () => {
  const first = { ...pending, old_email: null };
  const password = { hash: 'a'.repeat(64), salt: 'b'.repeat(32), algorithm: 'test-kdf' };
  const read = [/FROM auth_email_changes WHERE user_id = \$1 FOR UPDATE/, [first]];
  const base = [[/lock_email/, [], [nextEmail]], [/^SELECT id FROM users .* FOR UPDATE$/, 1], readSession, read, readSession,
    [/^SELECT email FROM users/, [{ email: null }]], [/^SELECT 1 FROM users WHERE id <>/, []],
    [/^SELECT password_hash IS NOT NULL AS has_password/, [{ has_password: false }], [userId]]];
  // An email alone could not sign in: without the password nothing is confirmed.
  const bare = fixture();
  await assert.rejects(bare.run(base, tx => bare.auth.confirmEmailChange(tx, { actor, prior: first, tokenHash, oldEmailNotice: null })),
    { code: 'EMAIL_CHANGE_PASSWORD_REQUIRED' });
  const f = fixture();
  await f.mail.transact(tx => f.mail.enqueue(tx, f.prepare('email_change_confirmation', requestId, nextEmail)));
  const result = await f.run([...base, [/SET state = 'CONFIRMED'/, 1], expiry, clearPermits, bump,
    [/^UPDATE users SET email/, 1, [userId, nextEmail]],
    [/^INSERT INTO user_email_verifications/, 1, [userId, sha256String(nextEmail)]],
    [/^UPDATE users SET password_hash = \$2, password_salt = \$3/, 1, [userId, password.hash, password.salt, password.algorithm]],
    [/^DELETE FROM account_tokens .*kind IN/, 2], clearPermits, deleteSessions, revoke],
  tx => f.auth.confirmEmailChange(tx, { actor, prior: first, tokenHash, oldEmailNotice: null, password }));
  assert.equal(result.email, nextEmail);
  assert.deepEqual(f.mail.snapshot().map(row => [row.kind, row.state]), [['email_change_confirmation', 'CANCELLED']]);
});
