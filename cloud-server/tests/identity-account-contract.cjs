'use strict';

// E5 · P8-A/P9-B. Common suite of the `sessions` + `sessions.accounts` port (contract §10). The same cases run against the
// memory adapter (identity-account-memory.test.cjs) and against PostgreSQL with the real modules
// (identity-account-contract-postgres.integration.cjs). Errors are the contract names of §10.
//
// A fixture from `await create()` gives: `port` ({ sessions, accounts }), `reopen()` (another port over the same stored
// data: restart or second writer), async `seed.{user,installation,vault,capability,provider,token}`, `capabilityStatus(id)`,
// `tokenExists(hash)`, `ageSession(hash, { startedMsAgo, expiresInMs })` (moves a session's sign-in and expiry relative to
// the store's clock), `alerts` (what the port's alert received, when the adapter has one), `epoch` (the live OAuth guard epoch), `vaults` (identity-vaults) and `locks`. Each adapter declares what it leaves PENDING.
// The memory adapter has no locks (`locks: false`): this suite proves results, isolation, revocation, tombstones, secrets
// and no loss, NOT lock order, waits or races. Those stay with the PostgreSQL probes and P9-B.

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { sha256String } = require('../auth-helpers');

const SESSION_PORT_METHODS = Object.freeze(['resolve', 'issue', 'revoke', 'revokeAll', 'list', 'link', 'unlink']);
const ACCOUNT_PORT_METHODS = Object.freeze([
  'loginCandidate', 'profile', 'providerCandidate', 'prepareProvider', 'permitProviderLink', 'completeProvider',
  'disconnectProvider', 'changePassword', 'requestReset', 'resetPassword', 'requestVerification', 'verifyEmail',
  'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'issueReauth', 'inspectMfa', 'enableMfa', 'disableMfa',
  'regenerateRecovery', 'notices', 'exportAccount', 'deleteAccount', 'register', 'signupGate', 'verifySignup',
  'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup', 'failSignup', 'claimDelivery', 'completeDelivery',
  'cleanup', 'setupMfa', 'confirmProviderDelivery',
]);
// What each adapter leaves without port cases, and why. Every other method must run its cases.
// The memory adapter reimplements only P2-A/P2-B results; anything more would test a copy of itself.
const MEMORY_PENDING = Object.freeze(['providerCandidate', 'prepareProvider', 'completeProvider', 'confirmProviderDelivery',
  'disconnectProvider', 'register', 'signupGate', 'verifySignup', 'resendSignup', 'signupStatus', 'claimSignup',
  'finishSignup', 'failSignup', 'permitProviderLink', 'requestReset', 'resetPassword', 'requestVerification', 'verifyEmail',
  'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'setupMfa', 'inspectMfa', 'enableMfa', 'disableMfa',
  'regenerateRecovery', 'claimDelivery', 'completeDelivery', 'cleanup']);
// PostgreSQL runs every method: OAuth with the real P5 engine (injected H4 and start authority) and the real modules.
const POSTGRES_PENDING = Object.freeze([]);
// What a fixture may lack: cases that need it are skipped with that reason.
// reservations: seed.reservation · oauth: `oauth` (the P5 engine of the port) · lostCommit: loseNextCommit(applied) and
// emailChangeAttempts(userId) · sql: signupFailures(signupId), installationOwner(id).
const FIXTURE_FEATURES = Object.freeze(['reservations', 'oauth', 'lostCommit', 'sql']);

const password = label => ({ hash: sha256String(`hash:${label}`).repeat(2), salt: sha256String(`salt:${label}`).slice(0, 32),
  algorithm: 'scrypt-v1' });
const hashOf = token => sha256String(token);
const freshHash = () => sha256String(randomBytes(16).toString('hex'));
const code = expected => error => error?.code === expected;
const id = prefix => `${prefix}-${randomBytes(6).toString('hex')}`;

async function signIn(port, email, sessionLabel = '') {
  const candidate = await port.accounts.loginCandidate(email);
  assert.ok(candidate, `candidate for ${email}${sessionLabel}`);
  const proof = { kind: 'password', userId: candidate.userId, generation: candidate.generation };
  const token = await port.sessions.issue({ userId: candidate.userId, proof });
  return { userId: candidate.userId, sessionHash: hashOf(token), proof };
}

async function account(f, label, options = {}) {
  const email = `${label}-${randomBytes(4).toString('hex')}@example.test`;
  const userId = await f.seed.user({ username: label, email, password: password(label), ...options });
  return { userId, email };
}

async function permit(port, actor) {
  const candidate = await port.accounts.loginCandidate((await port.accounts.profile(actor)).user.email);
  const proof = { kind: 'password', userId: actor.userId, sessionHash: actor.sessionHash, generation: candidate.generation,
    factorId: null, recoveryHash: null };
  const { reauth_token: token } = await port.accounts.issueReauth({ actor, proof });
  return { ...actor, permitHash: hashOf(token) };
}

// Each case lists the port methods it exercises; the surface case checks that every method is either covered or PENDING.
const CASES = [];
const covers = (methods, name, body, needs = []) => CASES.push({ methods, name, body, needs });

covers(['issue', 'resolve', 'list', 'loginCandidate', 'profile'], 'a password proof issues a live session with its installation and vault', async f => {
  const { userId, email } = await account(f, 'issuer');
  await f.seed.installation(userId, 'install-issuer');
  await f.seed.vault(userId, { chatId: -1001234, title: 'Vault issuer' });
  const actor = await signIn(f.port, email);
  const candidate = await f.port.accounts.loginCandidate(email);
  const token = await f.port.sessions.issue({ userId, proof: actor.proof, installationId: 'install-issuer' });
  const row = await f.port.sessions.resolve(hashOf(token));
  assert.equal(row.user_id, userId);
  assert.equal(row.installation_id, 'install-issuer');
  assert.ok(row.installation_linked_at);
  assert.equal(String(row.vault_chat_id), '-1001234');
  assert.equal(row.vault_title, 'Vault issuer');
  assert.equal((await f.port.sessions.resolve(actor.sessionHash)).installation_id, null);
  const listed = await f.port.sessions.list(userId);
  assert.deepEqual(listed.map(item => item.session_key_hash).sort(), [actor.sessionHash, hashOf(token)].sort());
  assert.ok(listed.every(item => item.last_seen_at && 'installation_id' in item));
  assert.equal(candidate.hash, password('issuer').hash);
  const profile = await f.port.accounts.profile(actor);
  assert.equal(profile.user.hasPassword, true);
  assert.equal(profile.vault.title, 'Vault issuer');
  assert.equal(JSON.stringify(profile).includes(password('issuer').hash), false, 'profile carries no secret');
  // §2.1/§2.5: the login links a free installation; another owner keeps its own (INSTALLATION_CONFLICT, nothing issued).
  const free = id('install-free');
  const linked = await f.port.sessions.issue({ userId, proof: actor.proof, installationId: free });
  assert.equal((await f.port.sessions.resolve(hashOf(linked))).installation_id, free);
  assert.ok((await f.port.sessions.resolve(hashOf(linked))).installation_linked_at);
  const stranger = await account(f, 'stranger');
  await f.seed.installation(stranger.userId, 'install-stranger');
  const before = (await f.port.sessions.list(userId)).length;
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof, installationId: 'install-stranger' }),
    code('INSTALLATION_CONFLICT'));
  assert.equal((await f.port.sessions.list(userId)).length, before);
});

covers(['revoke', 'resolve', 'issue'], 'an actor never ends or reads a session of another account', async f => {
  const a = await account(f, 'owner-a');
  const b = await account(f, 'owner-b');
  const actorA = await signIn(f.port, a.email);
  const actorB = await signIn(f.port, b.email);
  assert.equal(await f.port.sessions.revoke({ actor: actorB, target: actorA.sessionHash }), 0);
  assert.ok(await f.port.sessions.resolve(actorA.sessionHash));
  await assert.rejects(f.port.accounts.profile({ userId: b.userId, sessionHash: actorA.sessionHash }), code('SESSION_INVALID'));
  await assert.rejects(f.port.sessions.issue({ userId: b.userId, proof: actorA.proof }), code('ACCOUNT_PROOF_STALE'));
});

covers(['revoke'], 'revoking one session ends only it, its permits and its capabilities', async f => {
  const { userId, email } = await account(f, 'revoker');
  const actor = await signIn(f.port, email);
  const target = await signIn(f.port, email);
  const targetPermit = await permit(f.port, target);
  const mine = await f.seed.capability(userId, actor.sessionHash);
  const theirs = await f.seed.capability(userId, target.sessionHash);
  assert.equal(await f.port.sessions.revoke({ actor, target: target.sessionHash }), 1);
  assert.equal(await f.port.sessions.resolve(target.sessionHash), null);
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal(await f.capabilityStatus(theirs), 'REVOKED');
  assert.equal(await f.capabilityStatus(mine), 'ACTIVE');
  await assert.rejects(f.port.accounts.exportAccount({ actor: targetPermit, receiptId: id('receipt') }), code('SESSION_INVALID'));
  assert.equal(await f.port.sessions.revoke({ actor, target: target.sessionHash }), 0, 'repeat');
  assert.equal(await f.port.sessions.revoke({ actor, target: actor.sessionHash }), 1, 'logout');
  assert.equal(await f.port.sessions.revoke({ actor, target: actor.sessionHash }), 0, 'repeated logout');
});

covers(['revokeAll', 'issue'], 'closing every session bumps G: proofs taken before cannot issue (A→B→A)', async f => {
  const { userId, email } = await account(f, 'closer');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const stale = (await signIn(f.port, email)).proof;
  const cap = await f.seed.capability(userId, other.sessionHash);
  assert.equal(await f.port.sessions.revokeAll({ actor }), 3);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal(await f.capabilityStatus(cap), 'REVOKED');
  await assert.rejects(f.port.sessions.issue({ userId, proof: stale }), code('ACCOUNT_PROOF_STALE'));
  await assert.rejects(f.port.sessions.revokeAll({ actor }), code('SESSION_INVALID'));
});

covers(['changePassword', 'notices', 'loginCandidate'], 'a password change rotates only the actor session and keeps the others (D-F)', async f => {
  const { userId, email } = await account(f, 'changer');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const mine = await f.seed.capability(userId, actor.sessionHash);
  const theirs = await f.seed.capability(userId, other.sessionHash);
  const before = await f.port.sessions.resolve(actor.sessionHash);
  const replacementHash = freshHash();
  const result = await f.port.accounts.changePassword({ actor, proof: actor.proof, email, password: password('second'),
    replacementHash, noticeId: id('notice') });
  assert.equal(result.sessionHash, replacementHash);
  assert.equal(new Date(result.expiresAt).getTime(), new Date(before.expires_at).getTime());
  assert.equal(await f.port.sessions.resolve(actor.sessionHash), null);
  assert.ok(await f.port.sessions.resolve(replacementHash));
  assert.ok(await f.port.sessions.resolve(other.sessionHash));
  assert.equal(await f.capabilityStatus(mine), 'REVOKED');
  assert.equal(await f.capabilityStatus(theirs), 'ACTIVE');
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('second').hash);
  await assert.rejects(f.port.sessions.issue({ userId, proof: other.proof }), code('ACCOUNT_PROOF_STALE'));
  const notices = await f.port.accounts.notices({ userId, sessionHash: replacementHash });
  assert.deepEqual(notices.map(item => item.type), ['password_changed']);
});

covers(['changePassword'], 'a rejected command changes nothing', async f => {
  const { email } = await account(f, 'rejected');
  const actor = await signIn(f.port, email);
  const stale = { ...actor.proof, generation: String(Number(actor.proof.generation) + 7) };
  await assert.rejects(f.port.accounts.changePassword({ actor, proof: stale, email, password: password('never'),
    replacementHash: freshHash(), noticeId: id('notice') }), code('ACCOUNT_PROOF_STALE'));
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('rejected').hash);
  assert.deepEqual(await f.port.accounts.notices(actor), []);
  // Fails at its last write (the notice id is taken): the bump, the password and the rotation roll back with it.
  const peer = await account(f, 'peer');
  const peerActor = await signIn(f.port, peer.email);
  const taken = id('notice');
  await f.port.accounts.changePassword({ actor: peerActor, proof: peerActor.proof, email: peer.email,
    password: password('peer-2'), replacementHash: freshHash(), noticeId: taken });
  await assert.rejects(f.port.accounts.changePassword({ actor, proof: actor.proof, email, password: password('never'),
    replacementHash: freshHash(), noticeId: taken }), code('IDENTITY_CONFLICT'));
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('rejected').hash);
  assert.ok(await f.port.sessions.issue({ userId: actor.userId, proof: actor.proof }), 'G did not move');
  const unverified = await account(f, 'unverified', { verified: false });
  const other = await signIn(f.port, unverified.email);
  await assert.rejects(f.port.accounts.changePassword({ actor: other, proof: other.proof, email: unverified.email,
    password: password('never'), replacementHash: freshHash(), noticeId: id('notice') }), code('PASSWORD_VERIFIED_EMAIL_REQUIRED'));
});

covers(['issueReauth', 'exportAccount', 'notices'], 'export spends one permit of the same session and shows no secret', async f => {
  const { userId, email } = await account(f, 'exporter');
  await f.seed.installation(userId, 'install-exporter');
  await f.seed.vault(userId, { chatId: -100777, title: 'Vault exporter' });
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const granted = await permit(f.port, actor);
  await assert.rejects(f.port.accounts.exportAccount({ actor: { ...other, permitHash: granted.permitHash },
    receiptId: id('receipt') }), code('REAUTH_SCOPE_DENIED'));
  const receiptId = id('receipt');
  const exported = await f.port.accounts.exportAccount({ actor: granted, receiptId });
  assert.equal(exported.receipt_id, receiptId);
  // The user's data is exactly the allowed fields: the account id, the installation and the storage chat stay inside.
  assert.deepEqual(Object.keys(exported).sort(), ['export', 'exported_at', 'ok', 'receipt_id']);
  assert.deepEqual(Object.keys(exported.export), ['account', 'providers']);
  assert.deepEqual(Object.keys(exported.export.account), ['username', 'email', 'created_at', 'email_verified', 'mfa_enabled']);
  const { username, created_at: createdAt, ...known } = exported.export.account;
  assert.deepEqual(known, { email, email_verified: true, mfa_enabled: false });
  assert.equal(typeof username, 'string');
  assert.equal(new Date(createdAt).toISOString(), createdAt, 'created_at is an ISO date');
  assert.deepEqual(exported.export.providers, []);
  const userData = JSON.stringify(exported.export);
  for (const internal of [userId, receiptId, 'install-exporter', '100777', 'Vault exporter']) {
    assert.equal(userData.includes(internal), false, `${internal} is not part of the exported data`);
  }
  const text = JSON.stringify(exported);
  for (const secret of [password('exporter').hash, password('exporter').salt, granted.permitHash, actor.sessionHash]) {
    assert.equal(text.includes(secret), false, 'no secret in the export');
  }
  await assert.rejects(f.port.accounts.exportAccount({ actor: granted, receiptId: id('receipt') }), code('REAUTH_REQUIRED'));
  assert.deepEqual((await f.port.accounts.notices(actor)).map(item => item.type), ['account_exported']);
});

covers(['deleteAccount', 'issueReauth'], 'deleting the account leaves a tombstone that closes everything', async f => {
  const { userId, email } = await account(f, 'deleted');
  await f.seed.installation(userId, 'install-deleted');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const stale = (await signIn(f.port, email)).proof;
  const cap = await f.seed.capability(userId, other.sessionHash);
  const granted = await permit(f.port, actor);
  const receiptId = id('receipt');
  const deleted = await f.port.accounts.deleteAccount({ actor: granted, receiptId, retentionDays: 30 });
  assert.equal(deleted.receipt.id, receiptId);
  assert.equal(deleted.receipt.retention_days, 30);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.deepEqual(await f.port.sessions.list(userId), []);
  assert.equal(await f.port.accounts.loginCandidate(email), null);
  assert.equal(await f.capabilityStatus(cap), 'REVOKED');
  await assert.rejects(f.port.sessions.issue({ userId, proof: stale }), code('ACCOUNT_PROOF_STALE'));
  await assert.rejects(f.port.accounts.notices(actor), code('SESSION_INVALID'));
  await assert.rejects(f.port.accounts.deleteAccount({ actor: granted, receiptId: id('receipt'), retentionDays: 30 }),
    code('SESSION_INVALID'));
  const survivor = await account(f, 'survivor');
  assert.ok(await signIn(f.port, survivor.email), 'other accounts keep working');
});

covers(['issue', 'resolve', 'changePassword'], 'committed writes survive a restart and a second writer sees them', async f => {
  const { userId, email } = await account(f, 'durable');
  const actor = await signIn(f.port, email);
  const second = f.reopen();
  assert.equal((await second.sessions.resolve(actor.sessionHash)).user_id, userId);
  const replacementHash = freshHash();
  await second.accounts.changePassword({ actor, proof: actor.proof, email, password: password('durable-2'),
    replacementHash, noticeId: id('notice') });
  assert.ok(await f.port.sessions.resolve(replacementHash), 'the first writer sees it');
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof }), code('ACCOUNT_PROOF_STALE'));
  const restarted = f.reopen();
  assert.equal((await restarted.accounts.loginCandidate(email)).hash, password('durable-2').hash);
  assert.deepEqual((await restarted.accounts.notices({ userId, sessionHash: replacementHash })).map(n => n.type),
    ['password_changed']);
});

// ---- P9-B: these run the real P2-A/P2-B/P2-C/P3/P4 modules on the PostgreSQL adapter (PENDING in memory). ----

// RFC 6238 code for a base32 secret, as an authenticator app computes it.
function totp(secret, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.replace(/=+$/, '').toUpperCase()].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// Claims the next mail through the port, checks its kind, and marks it sent once.
async function mail(port, kind) {
  const claimed = await port.accounts.claimDelivery();
  assert.ok(claimed, `a ${kind} mail is waiting`);
  assert.equal(claimed.kind, kind);
  assert.equal(typeof claimed.secret.email, 'string', 'the worker reads `email`');
  assert.equal(await port.accounts.completeDelivery(claimed, { ok: true }), true);
  assert.equal(await port.accounts.completeDelivery(claimed, { ok: true }), false, 'one completion per claim');
  return claimed.secret;
}

covers(['requestReset', 'resetPassword', 'claimDelivery', 'completeDelivery'], 'a reset mail resets the password once and closes every session', async f => {
  const { userId, email } = await account(f, 'resetter');
  const a = await signIn(f.port, email);
  const b = await signIn(f.port, email);
  assert.deepEqual(await f.port.accounts.requestReset({ email: 'nobody@example.test' }), { queued: false });
  assert.deepEqual(await f.port.accounts.requestReset({ email: email.toUpperCase() }), { queued: true });
  const secret = await mail(f.port, 'password_reset');
  assert.equal(secret.email, email);
  assert.equal(await f.port.accounts.claimDelivery(), null, 'nothing else queued');
  assert.match(secret.token, /^[0-9]{3}-[0-9]{3}$/, 'E2: a short code like the signup one');
  await f.port.accounts.resetPassword({ email, token: secret.token, password: password('reset-2') });
  for (const hash of [a.sessionHash, b.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('reset-2').hash);
  await assert.rejects(f.port.accounts.resetPassword({ email, token: secret.token, password: password('reset-3') }),
    code('ACCOUNT_TOKEN_INVALID'), 'single use');
  await assert.rejects(f.port.sessions.issue({ userId, proof: a.proof }), code('ACCOUNT_PROOF_STALE'));
});

covers(['requestVerification', 'verifyEmail'], 'a verification mail verifies the current email of its own account', async f => {
  const { email } = await account(f, 'verifier', { verified: false });
  const actor = await signIn(f.port, email);
  assert.equal((await f.port.accounts.profile(actor)).status.email_verified, false);
  assert.deepEqual(await f.port.accounts.requestVerification({ actor, email }), { queued: true });
  const secret = await mail(f.port, 'email_verification');
  assert.deepEqual(await f.port.accounts.verifyEmail({ token: secret.token }), { ok: true });
  assert.equal((await f.port.accounts.profile(actor)).status.email_verified, true);
  await assert.rejects(f.port.accounts.verifyEmail({ token: secret.token }), code('ACCOUNT_TOKEN_INVALID'));
});

covers(['startEmailChange', 'resendEmailChange', 'confirmEmailChange'], 'an email change needs a permit, keeps its cooldown and confirms with its own token', async f => {
  const { email } = await account(f, 'mover');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const newEmail = `moved-${randomBytes(4).toString('hex')}@example.test`;
  await assert.rejects(f.port.accounts.startEmailChange({ actor, newEmail }), code('REAUTH_REQUIRED'));
  const granted = await permit(f.port, actor);
  const started = await f.port.accounts.startEmailChange({ actor: granted, newEmail });
  assert.equal(started.pending, true);
  await assert.rejects(f.port.accounts.resendEmailChange({ actor }),
    error => error?.code === 'EMAIL_CHANGE_RESEND_COOLDOWN' && error.retryAfterMs > 0);
  const secret = await mail(f.port, 'email_change_confirmation');
  assert.equal(secret.email, newEmail);
  await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: `${secret.token}x` }), code('EMAIL_CHANGE_INVALID'));
  const confirmed = await f.port.accounts.confirmEmailChange({ actor, token: secret.token });
  assert.equal(confirmed.email, newEmail);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal(await f.port.accounts.loginCandidate(email), null);
  assert.ok(await f.port.accounts.loginCandidate(newEmail));
  const notice = await mail(f.port, 'email_changed_notice');
  assert.equal(notice.email, email, 'the old address is told');
});

covers(['setupMfa', 'enableMfa', 'inspectMfa', 'regenerateRecovery', 'disableMfa'], 'MFA: setup in RAM, enable with a code, regenerate with a permit, disable with a bound proof', async f => {
  const { userId, email } = await account(f, 'factor');
  const actor = await signIn(f.port, email);
  const setup = await f.port.accounts.setupMfa(actor);
  const wrong = totp(setup.secret) === '000000' ? '111111' : '000000';
  await assert.rejects(f.port.accounts.enableMfa({ actor, code: wrong }), code('MFA_INVALID'));
  const enabled = await f.port.accounts.enableMfa({ actor, code: totp(setup.secret) });
  assert.ok(enabled.recovery_codes.length > 0);
  await assert.rejects(f.port.accounts.setupMfa(actor), code('MFA_ALREADY_ENABLED'));
  // Enabling bumps G: the actor session survives, the old password proof does not.
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof }), code('ACCOUNT_PROOF_STALE'));
  const factor = await f.port.accounts.inspectMfa(actor);
  assert.ok(factor.factor_id);
  assert.equal(JSON.stringify(factor).includes(setup.secret), false, 'the TOTP secret stays encrypted');
  await assert.rejects(f.port.accounts.regenerateRecovery({ actor }), code('REAUTH_REQUIRED'));
  const regenerated = await f.port.accounts.regenerateRecovery({ actor: await permit(f.port, actor) });
  assert.notDeepEqual(regenerated.recovery_codes, enabled.recovery_codes);
  assert.equal((await f.port.accounts.profile(actor)).user.mfaEnabled, true);
  const current = await f.port.accounts.inspectMfa(actor);
  const proof = { kind: 'password', userId, sessionHash: actor.sessionHash, generation: current.generation,
    factorId: current.factor_id, recoveryHash: null };
  assert.deepEqual(await f.port.accounts.disableMfa({ actor, proof }), { ok: true });
  assert.equal((await f.port.accounts.profile(actor)).user.mfaEnabled, false);
});

covers(['permitProviderLink', 'disconnectProvider'], 'linking spends a permit under the live epoch; disconnecting removes only that provider', async f => {
  const { userId, email } = await account(f, 'linker');
  const actor = await signIn(f.port, email);
  const granted = await permit(f.port, actor);
  await assert.rejects(f.port.accounts.permitProviderLink({ actor: granted, epoch: '0'.repeat(32) }),
    code('OAUTH_EPOCH_INVALID'));
  const link = await f.port.accounts.permitProviderLink({ actor: granted, epoch: f.epoch });
  assert.deepEqual({ userId: link.userId, sessionHash: link.sessionHash }, { userId, sessionHash: actor.sessionHash });
  await assert.rejects(f.port.accounts.permitProviderLink({ actor: granted, epoch: f.epoch }), code('REAUTH_REQUIRED'));
  await f.seed.provider(userId, 'google', `sub-${randomBytes(4).toString('hex')}`);
  assert.ok((await f.port.accounts.profile(actor)).user.providers.google);
  // Disconnecting is sensitive (§10): without a permit it is refused, with one it removes only that provider.
  await assert.rejects(f.port.accounts.disconnectProvider({ provider: 'google', actor }), code('REAUTH_REQUIRED'));
  await f.port.accounts.disconnectProvider({ provider: 'google', actor: await permit(f.port, actor) });
  assert.equal((await f.port.accounts.profile(actor)).user.providers.google, undefined);
  assert.ok(await f.port.sessions.resolve(actor.sessionHash), 'the password keeps the account reachable');
});

covers(['cleanup'], 'cleanup removes expired tokens and keeps live ones', async f => {
  const { userId } = await account(f, 'cleaner');
  const expired = await f.seed.token(userId, { expired: true });
  const live = await f.seed.token(userId, { expired: false });
  assert.ok(await f.port.accounts.cleanup() >= 1);
  assert.equal(await f.tokenExists(expired), false);
  assert.equal(await f.tokenExists(live), true);
});

covers(['register', 'signupGate', 'verifySignup', 'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup', 'failSignup'], 'a signup verifies by code, activates once and a late failure changes nothing', async f => {
  const email = `signup-${randomBytes(4).toString('hex')}@example.test`;
  const installationId = id('install-signup');
  const registered = await f.port.accounts.register({ email, usernameBase: 'newcomer', password: 'long-enough-1',
    installationId, mailAllowed: true });
  assert.equal(registered.created, true);
  const input = { signupId: registered.signup_id, continuation: registered.continuation };
  assert.equal((await f.port.accounts.signupGate(email)).blocked, true);
  const secret = await mail(f.port, 'signup_verification');
  assert.equal(secret.email, email);
  await assert.rejects(f.port.accounts.resendSignup({ ...input, mailAllowed: true }),
    error => error?.code === 'SIGNUP_RESEND_COOLDOWN' && error.retryAfterMs > 0, 'cooldown');
  // A wrong code is a saved rejection: it counts once and the right code still works.
  const wrong = secret.manual_code.slice(0, 5) + String((Number(secret.manual_code.at(-1)) + 1) % 10);
  await assert.rejects(f.port.accounts.verifySignup({ ...input, challenge: wrong }), code('SIGNUP_CHALLENGE_INVALID'));
  assert.equal(await f.signupFailures(input.signupId), 1);
  await f.port.accounts.verifySignup({ ...input, challenge: secret.manual_code });
  const activationId = randomUUID();
  const claimed = await f.port.accounts.claimSignup({ ...input, activationId });
  assert.equal(claimed.status, 'PROVISIONING');
  // §4.3: the vault is created under the signup admission (begin + assign) before the signup may finish.
  const attemptId = randomUUID();
  const vaultAdmission = { kind: 'signup', signupId: input.signupId, activationId };
  assert.equal((await f.vaults.begin({ userId: claimed.userId, attemptId, limit: 1_000,
    admission: { ...vaultAdmission, activationId: randomUUID() } }).catch(error => error)).code, 'SIGNUP_CONCESSION_LOST');
  assert.equal((await f.vaults.begin({ userId: claimed.userId, attemptId, limit: 1_000, admission: vaultAdmission })).status,
    'create');
  assert.equal((await f.vaults.assign({ userId: claimed.userId, chatId: `-100${Date.now()}`, title: 'Vault signup',
    attemptId })).status, 'assigned');
  const sessionHash = freshHash();
  await f.port.accounts.finishSignup({ signupId: input.signupId, activationId, sessionHash,
    sessionExpiresAt: Date.now() + 3_600_000 });
  assert.equal((await f.port.accounts.signupStatus(input)).status, 'ACTIVE');
  assert.ok(await f.port.sessions.resolve(sessionHash));
  assert.equal((await f.port.accounts.signupGate(email)).blocked, false);
  assert.equal(await f.installationOwner(installationId), claimed.userId, 'the reservation became the link');
  await assert.rejects(f.port.accounts.failSignup({ signupId: input.signupId, activationId, kind: 'retry' }),
    code('SIGNUP_CONCESSION_LOST'));
  assert.equal((await f.port.accounts.signupStatus(input)).status, 'ACTIVE');
}, ['sql']);

covers(['register', 'verifySignup', 'claimSignup'], 'a signup never takes over a live reservation of another token (§4.2)', async f => {
  const email = `busy-${randomBytes(4).toString('hex')}@example.test`;
  const installationId = id('install-busy');
  const registered = await f.port.accounts.register({ email, usernameBase: 'busy', password: 'long-enough-1',
    installationId, mailAllowed: true });
  const input = { signupId: registered.signup_id, continuation: registered.continuation };
  const secret = await mail(f.port, 'signup_verification');
  await f.port.accounts.verifySignup({ ...input, challenge: secret.manual_code });
  await f.seed.reservation(installationId, 'oauth:another-flow');
  await assert.rejects(f.port.accounts.claimSignup({ ...input, activationId: randomUUID() }), code('INSTALLATION_CLAIM_BUSY'));
  assert.equal(await f.installationOwner(installationId), null);
}, ['reservations', 'sql']);

covers(['link', 'unlink', 'revoke', 'resolve'], 'link and unlink the actor installation; a logout frees it once and never undoes another sign-in', async f => {
  const { email } = await account(f, 'linkage');
  const actor = await signIn(f.port, email);
  const installationId = id('install-link');
  assert.equal(await f.port.sessions.link({ actor, installationId, clientName: 'Chrome on Windows' }), true);
  assert.equal((await f.port.sessions.list(actor.userId))[0].client_name, 'Chrome on Windows', 'the session takes its browser name');
  assert.equal(await f.port.sessions.link({ actor, installationId }), true);
  assert.equal((await f.port.sessions.list(actor.userId))[0].client_name, 'Chrome on Windows', 'a request without a name keeps it');
  const linked = await f.port.sessions.resolve(actor.sessionHash);
  assert.equal(linked.installation_id, installationId);
  assert.ok(linked.installation_linked_at);
  assert.equal(await f.port.sessions.unlink({ actor, installationId }), true);
  assert.equal((await f.port.sessions.resolve(actor.sessionHash)).installation_linked_at, null);
  assert.equal(await f.port.sessions.unlink({ actor, installationId }), false, 'no longer linked');
  await assert.rejects(f.port.sessions.unlink({ actor, installationId: id('install-other') }),
    code('INSTALLATION_NOT_AUTHORIZED'));
  assert.equal(await f.port.sessions.link({ actor, installationId }), true);
  const stranger = await signIn(f.port, (await account(f, 'linkage-b')).email);
  await assert.rejects(f.port.sessions.link({ actor: stranger, installationId }), code('INSTALLATION_CONFLICT'));
  // §2.1: the logout ends the session and frees its installation; the next account can link it.
  assert.equal(await f.port.sessions.revoke({ actor, target: actor.sessionHash, installationId }), 1);
  assert.equal(await f.port.sessions.link({ actor: stranger, installationId }), true);
  // A repeated logout deletes nothing, so it does not undo the stranger's link.
  assert.equal(await f.port.sessions.revoke({ actor, target: actor.sessionHash, installationId }), 0);
  assert.ok((await f.port.sessions.resolve(stranger.sessionHash)).installation_linked_at);
  await assert.rejects(f.port.sessions.revoke({ actor: stranger, target: actor.sessionHash, installationId }),
    code('IDENTITY_INPUT_INVALID'));
});

covers(['link', 'list', 'resolve'], 'a restored session slides to 30 days from now, never past a year from sign-in; an unused one expires as before', async f => {
  const DAY = 24 * 60 * 60 * 1000;
  const time = value => new Date(value).getTime();
  const actor = await signIn(f.port, (await account(f, 'sliding')).email);
  const installationId = id('install-sliding');
  const row = async () => (await f.port.sessions.list(actor.userId)).find(item => item.session_key_hash === actor.sessionHash);

  await f.ageSession(actor.sessionHash, { startedMsAgo: 100 * DAY, expiresInMs: DAY });
  assert.equal(await f.port.sessions.link({ actor, installationId }), true);
  const used = await row();
  assert.equal(time(used.expires_at), time(used.last_seen_at) + 30 * DAY, 'in use: 30 days from this restore');

  await f.ageSession(actor.sessionHash, { startedMsAgo: 350 * DAY, expiresInMs: DAY });
  await f.port.sessions.link({ actor, installationId });
  const capped = await row();
  assert.equal(time(capped.expires_at), time(capped.created_at) + 365 * DAY, 'never past a year from the sign-in');

  await f.ageSession(actor.sessionHash, { startedMsAgo: 400 * DAY, expiresInMs: DAY });
  const left = time((await row()).expires_at);
  await f.port.sessions.link({ actor, installationId });
  assert.equal(time((await row()).expires_at), left, 'past the cap a restore never shortens what is left');

  await f.ageSession(actor.sessionHash, { startedMsAgo: 10 * DAY, expiresInMs: 20 * DAY });
  const unused = time((await row()).expires_at);
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal(time((await row()).expires_at), unused, 'reading a session does not renew it');
  await f.ageSession(actor.sessionHash, { startedMsAgo: 30 * DAY, expiresInMs: -1 });
  assert.equal(await f.port.sessions.resolve(actor.sessionHash), null, 'it ends at its expiry');
  await assert.rejects(f.port.sessions.link({ actor, installationId }), code('SESSION_INVALID'));
  assert.equal(await f.port.sessions.resolve(actor.sessionHash), null, 'a restore does not bring it back');
});

covers(['issue'], 'a login turns only its own live reservation into the link (§2.1, §4.2)', async f => {
  const { userId, email } = await account(f, 'reserved');
  const actor = await signIn(f.port, email);
  const installationId = id('install-reserved');
  await f.seed.reservation(installationId, 'oauth:tok-a');
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof, installationId }), code('INSTALLATION_CLAIM_BUSY'));
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof, installationId, reservationToken: 'oauth:tok-b' }),
    code('INSTALLATION_RESERVATION_LOST'));
  const token = await f.port.sessions.issue({ userId, proof: actor.proof, installationId, reservationToken: 'oauth:tok-a' });
  assert.ok((await f.port.sessions.resolve(hashOf(token))).installation_linked_at);
}, ['reservations']);

covers(['issue', 'enableMfa'], 'a recovery code signs in once', async f => {
  const { userId, email } = await account(f, 'recovery');
  const actor = await signIn(f.port, email);
  const setup = await f.port.accounts.setupMfa(actor);
  const { recovery_codes: codes } = await f.port.accounts.enableMfa({ actor, code: totp(setup.secret) });
  const { generation } = await f.port.accounts.loginCandidate(email);
  const proof = { kind: 'password', userId, generation, recoveryHash: sha256String(codes[0]) };
  assert.ok(await f.port.sessions.issue({ userId, proof }));
  await assert.rejects(f.port.sessions.issue({ userId, proof }), code('ACCOUNT_PROOF_STALE'), 'spent');
  const remaining = (await f.port.accounts.profile(actor)).status.mfa_recovery_remaining;
  assert.equal(remaining, codes.length - 1);
});

covers(['disconnectProvider'], 'disconnecting X gives the account a temporary name when the handle came from X', async f => {
  const handle = `xh${randomBytes(4).toString('hex')}`;
  const { userId, email } = await account(f, 'xuser', { exactName: handle, usernameSource: 'x' });
  await f.seed.provider(userId, 'x', `xsub-${randomBytes(4).toString('hex')}`);
  const actor = await signIn(f.port, email);
  await f.port.accounts.disconnectProvider({ provider: 'x', actor: await permit(f.port, actor) });
  const { user } = await f.port.accounts.profile(actor);
  assert.equal(user.providers.x, undefined);
  assert.match(user.username, new RegExp(`^${handle}#[0-9]{4}$`));
  assert.equal(user.usernameSource, 'beatgaler');
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
});

// ---- OAuth with the real P5 engine (oauth-flows), an injected H4 and the start authority of PostgreSQL. ----

async function oauthStart(f, purpose, { installationId = id('install-oauth'), actor = null } = {}) {
  const bound = actor ? { userId: actor.userId, g: (await f.port.accounts.loginCandidate(actor.email)).generation,
    sessionHash: actor.sessionHash } : {};
  const started = await f.oauth.start({ provider: 'google', purpose, installationId, ...bound });
  const claim = f.oauth.claimCallback({ state: started.state, provider: 'google', proof: started.cookie });
  assert.ok(claim, 'the callback claims the flow');
  return { ...started, claim, installationId };
}

async function deliver(f, flow, sessionHash) {
  const reserved = f.oauth.reservePoll({ flowId: flow.flowId, installationId: flow.installationId, sessionHash,
    proof: flow.cookie });
  assert.equal(reserved.status, 'reserved');
  return f.port.accounts.confirmProviderDelivery({ ticket: reserved.ticket });
}

covers(['providerCandidate', 'completeProvider', 'confirmProviderDelivery'], 'Google login of an existing account: admitted before COMMIT, delivered once by consume', async f => {
  const { userId, email } = await account(f, 'glogin');
  const subject = id('gsub');
  await f.seed.provider(userId, 'google', subject);
  const flow = await oauthStart(f, 'login');
  await f.seed.reservation(flow.installationId, `oauth:${flow.flowId}`);
  const raw = { sub: subject, email, email_verified: true, name: 'Google Login' };
  const candidate = await f.port.accounts.providerCandidate({ claim: flow.claim, raw });
  assert.equal(candidate.userId, userId);
  const result = await f.port.accounts.completeProvider({ claim: flow.claim, candidate });
  assert.equal(result.userId, userId);
  await assert.rejects(f.port.accounts.completeProvider({ claim: flow.claim, candidate }), code('OAUTH_FLOW_INVALID'),
    'one completion per claim');
  const delivered = await deliver(f, flow);
  assert.equal(delivered.status, 'final');
  const row = await f.port.sessions.resolve(hashOf(delivered.sessionToken));
  assert.equal(row.user_id, userId);
  assert.equal(row.installation_id, flow.installationId);
  assert.ok(row.installation_linked_at);
  assert.equal(f.oauth.reservePoll({ flowId: flow.flowId, installationId: flow.installationId, proof: flow.cookie })
    .status, 'pending', 'the result is consumed');
}, ['oauth']);

covers(['providerCandidate', 'completeProvider', 'confirmProviderDelivery'], 'a failed OAuth completion reaches the poll as a final result, not pending (§5.1)', async f => {
  const { userId, email } = await account(f, 'gfail');
  const subject = id('gfail');
  await f.seed.provider(userId, 'google', subject);
  const flow = await oauthStart(f, 'login');
  // No reservation for this flow: P3 refuses the installation and the port finishes the flow with ok:false.
  const candidate = await f.port.accounts.providerCandidate({ claim: flow.claim,
    raw: { sub: subject, email, email_verified: true, name: 'Failed' } });
  await assert.rejects(f.port.accounts.completeProvider({ claim: flow.claim, candidate }),
    code('OAUTH_INSTALLATION_INVALID'));
  assert.deepEqual(await deliver(f, flow), { status: 'final', ok: false });
  assert.deepEqual(await f.port.sessions.list(userId), [], 'nothing was issued');
}, ['oauth']);

covers(['providerCandidate', 'prepareProvider', 'completeProvider', 'confirmProviderDelivery'], 'Google login of a new account: provisional, its vault under the provider admission, then the account', async f => {
  const subject = id('gnew');
  const email = `${subject}@example.test`;
  const flow = await oauthStart(f, 'login');
  await f.seed.reservation(flow.installationId, `oauth:${flow.flowId}`);
  const raw = { sub: subject, email, email_verified: true, name: 'New Person' };
  const candidate = await f.port.accounts.providerCandidate({ claim: flow.claim, raw });
  assert.equal(candidate.userId, null);
  const prepared = await f.port.accounts.prepareProvider({ claim: flow.claim, candidate });
  assert.ok(prepared.userId);
  const attemptId = randomUUID();
  const admission = { kind: 'provider', provisionalId: prepared.provisionalId, installationId: flow.installationId,
    token: `oauth:${flow.flowId}`, authorityEpoch: f.epoch };
  assert.equal((await f.vaults.begin({ userId: prepared.userId, attemptId, limit: 1_000, admission })).status, 'create');
  assert.equal((await f.vaults.assign({ userId: prepared.userId, chatId: `-100${Date.now()}`, title: 'Vault oauth',
    attemptId })).status, 'assigned');
  const result = await f.port.accounts.completeProvider({ claim: flow.claim, candidate: prepared });
  assert.equal(result.userId, prepared.userId);
  assert.equal(result.generation, String(BigInt(prepared.generation) + 1n), 'the provisional bumps once');
  const delivered = await deliver(f, flow);
  const row = await f.port.sessions.resolve(hashOf(delivered.sessionToken));
  assert.equal(row.user_id, prepared.userId);
  const actor = { userId: prepared.userId, sessionHash: hashOf(delivered.sessionToken) };
  assert.equal((await f.port.accounts.profile(actor)).user.providers.google.id, subject);
}, ['oauth']);

covers(['providerCandidate', 'completeProvider', 'confirmProviderDelivery'], 'linking Google keeps the actor session and its installation', async f => {
  const { userId, email } = await account(f, 'glink');
  const actor = { ...(await signIn(f.port, email)), email };
  const installationId = id('install-glink');
  await f.seed.installation(userId, installationId);
  const flow = await oauthStart(f, 'link', { installationId, actor });
  const subject = id('glinked');
  const candidate = await f.port.accounts.providerCandidate({ claim: flow.claim,
    raw: { sub: subject, email, email_verified: true, name: 'Linker' } });
  assert.equal(candidate.userId, userId);
  const result = await f.port.accounts.completeProvider({ claim: flow.claim, candidate });
  assert.equal(result.sessionHash, actor.sessionHash);
  const delivered = await deliver(f, flow, actor.sessionHash);
  assert.deepEqual(delivered, { status: 'final', ok: true, installationId });
  assert.equal((await f.port.accounts.profile(actor)).user.providers.google.id, subject);
  assert.equal((await f.port.sessions.resolve(actor.sessionHash)).installation_id, installationId);
}, ['oauth']);

// E2: a short reset code only works with its own account's email, five wrong codes invalidate it, a new request
// replaces it, and it expires.
covers(['requestReset', 'resetPassword', 'claimDelivery', 'completeDelivery'], 'a short reset code is bound to its account, limited to 5 wrong attempts and expires', async f => {
  const victim = await account(f, 'codeowner');
  const other = await account(f, 'codeother');
  assert.deepEqual(await f.port.accounts.requestReset({ email: other.email }), { queued: true });
  const otherCode = (await mail(f.port, 'password_reset')).token;
  assert.deepEqual(await f.port.accounts.requestReset({ email: victim.email }), { queued: true });
  const first = await mail(f.port, 'password_reset');
  assert.match(first.token, /^[0-9]{3}-[0-9]{3}$/);
  const digits = first.token.replace('-', '');
  const wrong = String((Number(digits) + 1) % 1_000_000).padStart(6, '0');
  // Bound to the account: the newest live code, typed with another account's email, resets neither account.
  await assert.rejects(f.port.accounts.resetPassword({ email: other.email, token: first.token,
    password: password('stolen') }), code('ACCOUNT_TOKEN_INVALID'), 'bound to its account');
  assert.equal((await f.port.accounts.loginCandidate(victim.email)).hash, password('codeowner').hash);
  assert.equal((await f.port.accounts.loginCandidate(other.email)).hash, password('codeother').hash);
  // A new request replaces the previous code.
  assert.deepEqual(await f.port.accounts.requestReset({ email: victim.email }), { queued: true });
  const second = await mail(f.port, 'password_reset');
  await assert.rejects(f.port.accounts.resetPassword({ email: victim.email, token: first.token === second.token ? wrong
    : first.token, password: password('old-code') }), code('ACCOUNT_TOKEN_INVALID'));
  // Four more wrong codes (five with the replaced one) invalidate the live code: then even the right one fails.
  const miss = String((Number(second.token.replace('-', '')) + 7) % 1_000_000).padStart(6, '0');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await assert.rejects(f.port.accounts.resetPassword({ email: victim.email, token: miss, password: password('guess') }),
      code('ACCOUNT_TOKEN_INVALID'));
  }
  await assert.rejects(f.port.accounts.resetPassword({ email: victim.email, token: second.token,
    password: password('late') }), code('ACCOUNT_TOKEN_INVALID'), 'invalidated after 5 wrong attempts');
  assert.equal((await f.port.accounts.loginCandidate(victim.email)).hash, password('codeowner').hash);
  // Four wrong attempts (the stolen one above and three more) leave the code usable; the dashless form is accepted.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(f.port.accounts.resetPassword({ email: other.email, token: miss === otherCode.replace('-', '')
      ? wrong : miss, password: password('guess') }), code('ACCOUNT_TOKEN_INVALID'));
  }
  await f.port.accounts.resetPassword({ email: other.email.toUpperCase(), token: otherCode.replace('-', ''),
    password: password('other-2') });
  assert.equal((await f.port.accounts.loginCandidate(other.email)).hash, password('other-2').hash);
  // Expiry.
  assert.deepEqual(await f.port.accounts.requestReset({ email: victim.email }), { queued: true });
  const third = await mail(f.port, 'password_reset');
  await f.expireAccountCodes(victim.userId);
  await assert.rejects(f.port.accounts.resetPassword({ email: victim.email, token: third.token,
    password: password('expired') }), code('ACCOUNT_TOKEN_INVALID'), 'expired');
  assert.equal((await f.port.accounts.loginCandidate(victim.email)).hash, password('codeowner').hash);
}, ['sql']);

covers(['startEmailChange', 'confirmEmailChange'], 'a short email-change code locks after 5 wrong attempts and expires', async f => {
  const { userId, email } = await account(f, 'codemover');
  const actor = await signIn(f.port, email);
  const newEmail = `code-${randomBytes(4).toString('hex')}@example.test`;
  await f.port.accounts.startEmailChange({ actor: await permit(f.port, actor), newEmail });
  const secret = await mail(f.port, 'email_change_confirmation');
  assert.match(secret.token, /^[0-9]{3}-[0-9]{3}$/, 'E2: a short code like the signup one');
  const miss = String((Number(secret.token.replace('-', '')) + 1) % 1_000_000).padStart(6, '0');
  for (let attempt = 1; attempt < 5; attempt += 1) {
    await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: miss }), code('EMAIL_CHANGE_INVALID'));
  }
  await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: miss }), code('EMAIL_CHANGE_LOCKED'));
  await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: secret.token }),
    error => ['EMAIL_CHANGE_INVALID', 'EMAIL_CHANGE_NOT_PENDING'].includes(error?.code), 'the right code no longer works');
  assert.ok(await f.port.accounts.loginCandidate(email), 'the email did not change');
  // A new request, then its code expires.
  await f.port.accounts.startEmailChange({ actor: await permit(f.port, actor), newEmail });
  const next = await mail(f.port, 'email_change_confirmation');
  await f.expireAccountCodes(userId);
  await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: next.token }), code('EMAIL_CHANGE_EXPIRED'));
  assert.equal(await f.port.accounts.loginCandidate(newEmail), null);
}, ['oauth', 'sql']);

// ---- Lost COMMIT acknowledgements (§2): ev or seal decide; nothing applied stays indeterminate. ----

covers(['issue', 'changePassword', 'requestReset', 'resetPassword', 'issueReauth', 'exportAccount', 'startEmailChange',
  'confirmEmailChange', 'enableMfa', 'regenerateRecovery', 'deleteAccount', 'link', 'revoke'], 'a lost COMMIT acknowledgement is decided by ev or the seal', async f => {
  const { userId, email } = await account(f, 'witness');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  // revoke: a logout is sealed; not applied stays indeterminate and the session lives.
  f.loseNextCommit(false);
  await assert.rejects(f.port.sessions.revoke({ actor: other, target: other.sessionHash }),
    code('IDENTITY_COMMIT_INDETERMINATE'));
  assert.ok(await f.port.sessions.resolve(other.sessionHash));
  f.loseNextCommit(true);
  assert.equal(await f.port.sessions.revoke({ actor: other, target: other.sessionHash }), 1);
  // issue: ev = the new session.
  f.loseNextCommit(true);
  const token = await f.port.sessions.issue({ userId, proof: actor.proof });
  assert.ok(await f.port.sessions.resolve(hashOf(token)));
  const sessions = (await f.port.sessions.list(userId)).length;
  f.loseNextCommit(false);
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof }), code('IDENTITY_COMMIT_INDETERMINATE'));
  assert.equal((await f.port.sessions.list(userId)).length, sessions, 'not applied');
  // link: the session existed before, so only the seal can say it was applied.
  f.loseNextCommit(false);
  await assert.rejects(f.port.sessions.link({ actor, installationId: id('install-w') }), code('IDENTITY_COMMIT_INDETERMINATE'));
  f.loseNextCommit(true);
  assert.equal(await f.port.sessions.link({ actor, installationId: id('install-w') }), true);
  // Email change: start (ev = the request), a wrong token (saved rejection: ev + seal), then the confirmation.
  const newEmail = `w-${randomBytes(4).toString('hex')}@example.test`;
  // issueReauth: ev = the permit row.
  f.loseNextCommit(true);
  const granted = await permit(f.port, actor);
  f.loseNextCommit(true);
  assert.equal((await f.port.accounts.startEmailChange({ actor: granted, newEmail })).pending, true);
  const secret = await mail(f.port, 'email_change_confirmation');
  f.loseNextCommit(true);
  await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: 'ecc_wrong' }), code('EMAIL_CHANGE_INVALID'));
  f.loseNextCommit(false);
  await assert.rejects(f.port.accounts.confirmEmailChange({ actor, token: 'ecc_wrong' }), code('IDENTITY_COMMIT_INDETERMINATE'));
  assert.equal(await f.emailChangeAttempts(userId), 1, 'the unapplied rejection did not count');
  f.loseNextCommit(true);
  assert.equal((await f.port.accounts.confirmEmailChange({ actor, token: secret.token })).email, newEmail);
  assert.equal((await mail(f.port, 'email_changed_notice')).email, email, 'the old address is told');
  // Reset: ev = the token row, then the new password.
  f.loseNextCommit(true);
  assert.deepEqual(await f.port.accounts.requestReset({ email: newEmail }), { queued: true });
  const reset = await mail(f.port, 'password_reset');
  f.loseNextCommit(true);
  await f.port.accounts.resetPassword({ email: newEmail, token: reset.token, password: password('witness-2') });
  const fresh = await signIn(f.port, newEmail);
  // changePassword: ev = the replacement session.
  const replacementHash = freshHash();
  f.loseNextCommit(true);
  assert.equal((await f.port.accounts.changePassword({ actor: fresh, proof: fresh.proof, email: newEmail,
    password: password('witness-3'), replacementHash, noticeId: id('notice') })).sessionHash, replacementHash);
  const current = { userId, sessionHash: replacementHash };
  // MFA: ev = exactly the recovery codes this command returned.
  const setup = await f.port.accounts.setupMfa(current);
  f.loseNextCommit(true);
  assert.ok((await f.port.accounts.enableMfa({ actor: current, code: totp(setup.secret) })).recovery_codes.length);
  const regenerating = await permit(f.port, current);
  f.loseNextCommit(true);
  assert.ok((await f.port.accounts.regenerateRecovery({ actor: regenerating })).recovery_codes.length);
  // Export and delete: ev = the receipt.
  const exporting = await permit(f.port, current);
  const receiptId = id('receipt');
  f.loseNextCommit(true);
  assert.equal((await f.port.accounts.exportAccount({ actor: exporting, receiptId })).receipt_id, receiptId);
  const deleting = await permit(f.port, current);
  f.loseNextCommit(true);
  const deleted = await f.port.accounts.deleteAccount({ actor: deleting, receiptId: id('receipt'), retentionDays: 30 });
  assert.equal(deleted.receipt.retention_days, 30);
}, ['lostCommit']);


// `pending`: the methods this adapter leaves without cases; their cases are skipped and named. `setup`/`teardown` wrap
// the file (PostgreSQL creates and drops its own database); `create` gives one fixture per case.
function defineAccountContract({ name, create, pending = [], features = [], setup = null, teardown = null }) {
  describe(`sessions.accounts contract · ${name}`, () => {
    if (setup) before(setup);
    if (teardown) after(teardown);
    test('the port is complete and every method has a case or is declared PENDING', async () => {
      const f = await create();
      try {
        assert.deepEqual(Object.keys(f.port.sessions).sort(), [...SESSION_PORT_METHODS].sort());
        assert.deepEqual(Object.keys(f.port.accounts).sort(), [...ACCOUNT_PORT_METHODS].sort());
        for (const group of [f.port.sessions, f.port.accounts]) {
          for (const method of Object.values(group)) assert.equal(typeof method, 'function');
        }
        const covered = new Set(CASES.flatMap(item => item.methods));
        for (const method of [...SESSION_PORT_METHODS, ...ACCOUNT_PORT_METHODS]) {
          assert.ok(covered.has(method) || pending.includes(method), `${method}: no case and not PENDING`);
        }
        for (const method of pending) {
          assert.ok([...SESSION_PORT_METHODS, ...ACCOUNT_PORT_METHODS].includes(method), `pending ${method}`);
        }
        for (const feature of features) assert.ok(FIXTURE_FEATURES.includes(feature), `feature ${feature}`);
        assert.equal(typeof f.locks, 'boolean');
      } finally {
        await f.close?.();
      }
    });
    for (const { name: caseName, methods, body, needs } of CASES) {
      const skipped = methods.filter(method => pending.includes(method));
      const missing = needs.filter(feature => !features.includes(feature));
      const skip = skipped.length ? `PENDING in ${name}: ${skipped.join(', ')}`
        : missing.length ? `${name} fixture lacks: ${missing.join(', ')}` : false;
      test(caseName, { skip }, async () => {
        const f = await create();
        try {
          try {
            await body(f);
          } catch (error) {
            // B3: an unexpected failure leaves the port as SESSION_AUTHORITY_UNAVAILABLE; its alert names the SQLSTATE.
            if (f.alerts?.length) error.message += ` · alerts: ${JSON.stringify(f.alerts)}`;
            throw error;
          }
          assert.deepEqual(f.alerts ?? [], [], 'no unexpected failure was hidden behind SESSION_AUTHORITY_UNAVAILABLE');
        } finally {
          await f.close?.();
        }
      });
    }
  });
}

module.exports = { ACCOUNT_PORT_METHODS, FIXTURE_FEATURES, MEMORY_PENDING, POSTGRES_PENDING, SESSION_PORT_METHODS,
  defineAccountContract };
