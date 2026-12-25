'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const { normalizeEmail, validEmailAsProvided, sha256String } = require('./auth-helpers');
const { hashPassword } = require('./password-kdf');
const { digest, normalizeManualCode, randomManualCode, safeEqualHex, pendingPublic } = require('./pending-signup-runtime');
const { stableUserId, usernameSeed } = require('./signup-activation-coordinator');
const { pgText } = require('./identity-input');
const { failure } = require('./identity-command');
const { lockUser } = require('./identity-proofs');
const { writeDeliveryIntent } = require('./identity-account-delivery');
const { emailKey, nameKey, provisionalKey, lockIdentityKeys, compareIdentitySet, retryIdentityCommand } = require('./identity-keys');
const { canReuseSignup, ownsProvisional, ownsUnusedVault } = require('./identity-account-inventory');

const MIN_LEASE_MS = 120_000;
const MAX_LEASE_MS = 300_000;
const EMAIL_FAILURES = { scope: 'signup-code-failures:email', limit: 25, windowMs: 60 * 60_000 };
const UNVERIFIED = new Set(['NEW', 'DELIVERY_PENDING', 'CODE_SENT']);
const TERMINAL = new Set(['ACTIVE', 'EXPIRED', 'CANCELLED']);
const ARCHIVE_SECRETS = { password_hash: null, password_salt: null, link_token_hash: null,
  manual_code_hash: null, continuation_hash: null, challenge_expires_at: null };
const NO_LEASE = { activation_id: null, activation_until: null };
const ACCEPTED = Object.freeze({ accepted: true, created: false });
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const PERMANENT_ERRORS = new Set(['EMAIL_TAKEN', 'INSTALLATION_CONFLICT', 'SIGNUP_ID_CONFLICT']);
const tokenFor = (id, uuid) => `signup:${id}:${uuid}`;
const randomId = (prefix, random) => prefix + random(18).toString('base64url');

function sameHash(actual, expected) {
  return typeof actual === 'string' && HASH.test(actual) && safeEqualHex(actual, expected);
}

// The password KDF (password-kdf, scrypt) gives 64 bytes: 128 hex digits, not the 64 of the SHA-256 digests above.
const PASSWORD_HASH = /^[a-f0-9]{128}$/;
function samePasswordHash(actual, expected) {
  return typeof actual === 'string' && PASSWORD_HASH.test(actual) && typeof expected === 'string' &&
    PASSWORD_HASH.test(expected) && safeEqualHex(actual, expected);
}

function requireContinuation(row, continuationHash) {
  if (!row || row.archived_at != null || !sameHash(row.continuation_hash, continuationHash)) {
    throw failure('SIGNUP_CONTINUATION_INVALID');
  }
}

function sameActivation(row, activationId, now) {
  return row && row.archived_at == null && row.status === 'PROVISIONING' && row.activation_id === activationId &&
    row.verified_at != null && row.activation_until > now;
}

function ownsReservation(row, installation, userId, now) {
  return !row.installation_id || installation?.user_id === userId ||
    (installation?.user_id == null && installation?.token === tokenFor(row.id, row.activation_id) && installation.until > now);
}

function activeResult(row) {
  return { status: 'ACTIVE', user_id: row.activated_user_id, session_required: true };
}

function signupName(row, userId, offset) {
  return `${row.username_base}#${String((usernameSeed(userId) + offset) % 10_000).padStart(4, '0')}`;
}

// All store writes take the transaction from run, which commits once or rolls
// back. Detached reads accept null. Evidence reads by deterministic user ID
// include rows without users and never acquire another row lock.
function createIdentitySignups({ store, prepareDelivery, enqueue, cancelDeliveries, bump, pepper,
  derivePassword = hashPassword, random = randomBytes, createSignupId = () => randomId('psu_', random),
  challengeTtlMs = 600_000, pendingTtlMs = 86_400_000, resendCooldownMs = 60_000,
  maxFailures = 5, maxResends = 5, staleMs = MIN_LEASE_MS }) {
  const leaseMs = Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, staleMs));
  const run = work => retryIdentityCommand(store.run.bind(store), work);
  const evidenceFor = (tx, row) => store.readEvidence(tx, {
    signupId: row.id, userId: stableUserId(row.id), installationId: row.installation_id,
  });

  function continuationHash(value) {
    return digest(pepper, 'continuation', pgText(value, { max: 256, field: 'continuation' }));
  }

  function prepareChallenge(id, email, now, expiresAt) {
    const linkToken = randomId('sv_', random);
    const manualCode = randomManualCode(random);
    const linkHash = digest(pepper, 'link', linkToken);
    const challengeExpiresAt = Math.min(now + challengeTtlMs, expiresAt);
    const delivery = prepareDelivery({
      kind: 'signup_verification', signupId: id, subjectRef: linkHash,
      destinationHash: digest(pepper, 'destination', email),
      publicPayload: { challenge_expires_at: new Date(challengeExpiresAt).toISOString() },
      secretPayload: { email, link_token: linkToken, manual_code: manualCode },
    });
    return { delivery, fields: { link_token_hash: linkHash, manual_code_hash: digest(pepper, 'code', manualCode),
      challenge_expires_at: challengeExpiresAt, challenge_failures: 0, last_sent_at: null, status: 'DELIVERY_PENDING' } };
  }

  async function lockSignup(tx, before) {
    const installation = before?.installation_id ? await store.lockInstallation(tx, before.installation_id) : null;
    if (before) await store.lockSignup(tx, before.id);
    const row = before ? await store.readSignup(tx, before.id) : null;
    compareIdentitySet(before, row);
    return { row, installation };
  }

  // The executor uses a new client and releases the witness by rollback.
  // A witness can confirm an observed effect, but never rerun the writer.
  function witnessed(work, confirm) {
    let decision;
    let confirmed = false;
    return store.run(async tx => {
      decision = await work(tx);
      return decision;
    }, { witness: {
      // The confirmation takes the writer's locks in the witness transaction.
      lock: async tx => {
        confirmed = decision != null && await confirm(tx, decision) === true;
        return true;
      },
      read: async tx => confirmed ? tx.commandId : null,
    } });
  }

  async function witnessSignup(tx, id, installationId) {
    const installation = installationId ? await store.lockInstallation(tx, installationId) : null;
    await store.lockSignup(tx, id);
    const row = await store.readSignup(tx, id);
    return { row: row?.installation_id === installationId ? row : null, installation };
  }

  async function release(tx, row, installation) {
    if (row.installation_id && row.activation_id && installation?.user_id == null &&
        installation?.token === tokenFor(row.id, row.activation_id)) {
      await store.releaseReservation(tx, row.installation_id, installation.token);
    }
  }

  async function expireSignup(tx, row, installation, now, evidence) {
    if (TERMINAL.has(row.status) || row.archived_at != null || row.expires_at > now || row.activation_until > now) return;
    if (!canReuseSignup(row, evidence)) return 'SIGNUP_REVIEW_REQUIRED';
    await store.updateSignup(tx, row.id, { status: 'EXPIRED', ...NO_LEASE });
    await release(tx, row, installation);
    return 'SIGNUP_EXPIRED';
  }

  async function register({ email: rawEmail, usernameBase, password, installationId = null, mailAllowed },
    runCommand = work => work()) {
    const email = normalizeEmail(pgText(rawEmail, { max: 254, field: 'email' }));
    if (!validEmailAsProvided(email)) throw failure('EMAIL_INVALID');
    const base = pgText(usernameBase, { max: 20, field: 'usernameBase' }).trim().toLowerCase();
    if (!/^[a-z0-9._]{3,20}$/.test(base)) throw failure('USERNAME_BASE_INVALID');
    pgText(password, { max: 200, field: 'password' });
    if (password.length < 8) throw failure('PASSWORD_POLICY');
    if (installationId !== null) {
      installationId = pgText(installationId, { max: 255, field: 'installationId' }).trim();
      if (!installationId) throw failure('IDENTITY_INPUT_INVALID');
    }
    let preparations = 0;
    return retryIdentityCommand(async work => {
      if (preparations++ >= 2) return ACCEPTED;
      const before = await store.readSignupByEmail(null, email);
      const preparedAt = await store.now(null);
      const continuation = randomId('sc_', random);
      const hash = continuationHash(continuation);
      const open = before && UNVERIFIED.has(before.status) && before.verified_at == null &&
        before.expires_at > preparedAt && !(before.activation_until > preparedAt);
      const recovered = open && before.password_salt && samePasswordHash(before.password_hash,
        await derivePassword(password, before.password_salt));
      const newId = !before || before.status === 'ACTIVE';
      const id = newId ? createSignupId() : before.id;
      const expiresAt = preparedAt + pendingTtlMs;
      let next;
      if (!open && mailAllowed === true) {
        const salt = random(16).toString('hex');
        const passwordHash = await derivePassword(password, salt);
        next = { ...prepareChallenge(id, email, preparedAt, expiresAt), salt, passwordHash };
      }
      return runCommand(() => witnessed(tx => work(tx, { before, continuation, hash, recovered, newId, id, expiresAt, next }),
        async (tx, outcome) => {
          if (!outcome.created) return false;
          await lockIdentityKeys(tx, [emailKey(email)]);
          if (newId && before) {
            const prior = await witnessSignup(tx, before.id, before.installation_id);
            if (prior.row?.archived_at == null) return false;
          }
          const { row } = await witnessSignup(tx, id, recovered ? before.installation_id : installationId);
          return row?.archived_at == null && sameHash(row?.continuation_hash, hash) &&
            (row.status === 'ACTIVE' || row.expires_at > await store.now(tx));
        }));
    }, async (tx, prepared) => {
      const { before, continuation, hash, recovered, newId, id, expiresAt, next } = prepared;
      await lockIdentityKeys(tx, [emailKey(email)]);
      const { row, installation } = await lockSignup(tx, before);
      compareIdentitySet(row, await store.readSignupByEmail(tx, email));
      if (await store.emailOwner(tx, email)) return ACCEPTED;
      const now = await store.now(tx);
      const evidence = row ? await evidenceFor(tx, row) : null;
      if (row?.status === 'ACTIVE') {
        if (!next || row.verified_at == null || row.activated_user_id !== stableUserId(row.id) ||
            evidence.user?.id !== row.activated_user_id || !evidence.user.username ||
            evidence.user.provisional_id != null || evidence.tombstone) return ACCEPTED;
        if (id === row.id) throw failure('SIGNUP_ID_CONFLICT');
        await store.updateSignup(tx, row.id, { archived_at: now, ...ARCHIVE_SECRETS });
        await cancelDeliveries(tx, { signupId: row.id });
      } else if (row) {
        if (row.activation_until > now || !canReuseSignup(row, evidence)) return ACCEPTED;
        if (!TERMINAL.has(row.status) && row.expires_at > now && !(row.status === 'RETRYABLE' && row.verified_at == null)) {
          if (!UNVERIFIED.has(row.status) || row.verified_at != null || !recovered) return ACCEPTED;
          await store.updateSignup(tx, row.id, { continuation_hash: hash });
          return { accepted: true, created: true, signup_id: row.id, continuation };
        }
        if (!next && mailAllowed === true) throw failure('IDENTITY_SET_CHANGED');
        await expireSignup(tx, row, installation, now, evidence);
      }
      if (!next) return ACCEPTED;
      if (!(next.fields.challenge_expires_at > now)) throw failure('IDENTITY_SET_CHANGED');
      const fields = { ...next.fields, ...NO_LEASE, verified_at: null, activation_error: null,
        username_base: base, installation_id: installationId, password_hash: next.passwordHash,
        password_salt: next.salt, continuation_hash: hash, resend_count: 0, last_requested_at: now, expires_at: expiresAt };
      if (!newId) await cancelDeliveries(tx, { signupId: id });
      await writeDeliveryIntent(tx, { enqueue, delivery: next.delivery,
        writeSubject: subjectTx => newId
          ? store.insertSignup(subjectTx, { id, email_normalized: email, ...fields })
          : store.updateSignup(subjectTx, id, fields),
      });
      return { accepted: true, created: true, signup_id: id, continuation };
    });
  }

  // prepare (only with confirm) runs detached before each attempt of the retry loop.
  function withContinuation(input, work, confirm, prepare = async () => {}) {
    const hash = continuationHash(input.continuation);
    let matched;
    const writing = async tx => {
      const before = await store.readSignup(tx, input.signupId);
      requireContinuation(before, hash);
      const { row, installation } = await lockSignup(tx, before);
      requireContinuation(row, hash);
      matched = row;
      const now = await store.now(tx);
      if (!TERMINAL.has(row.status) && row.expires_at <= now) {
        return { error: await expireSignup(tx, row, installation, now, await evidenceFor(tx, row)) ?? 'SIGNUP_EXPIRED' };
      }
      return work(tx, row, now);
    };
    return (confirm ? retryIdentityCommand(async callback => {
      await prepare();
      return witnessed(callback, async (tx, outcome) => {
        if (outcome.error) return false;
        const { row } = await witnessSignup(tx, input.signupId, matched.installation_id);
        return row?.archived_at == null && sameHash(row?.continuation_hash, hash) && confirm(row, matched, outcome);
      });
    }, writing) : run(writing)).then(outcome => {
      if (outcome.error) throw failure(outcome.error);
      return outcome;
    });
  }

  function verify(input) {
    const raw = pgText(input.challenge, { max: 256, field: 'challenge' }).trim();
    const code = normalizeManualCode(raw);
    return withContinuation(input, async (tx, row, now) => {
      if (row.status === 'ACTIVE') return activeResult(row);
      if (TERMINAL.has(row.status)) throw failure('SIGNUP_NOT_ACTIVE');
      if (row.verified_at != null) return pendingPublic(row);
      if (!UNVERIFIED.has(row.status) && row.status !== 'RETRYABLE') throw failure('SIGNUP_NOT_ACTIVE');
      if (row.challenge_failures >= maxFailures || !(row.challenge_expires_at > now)) {
        throw failure('SIGNUP_CHALLENGE_EXPIRED');
      }
      const quota = { ...EMAIL_FAILURES, email: row.email_normalized };
      if (await store.codeFailures(tx, quota) >= quota.limit) throw failure('SIGNUP_CHALLENGE_LOCKED');
      const valid = sameHash(row.link_token_hash, digest(pepper, 'link', raw)) ||
        (code !== null && sameHash(row.manual_code_hash, digest(pepper, 'code', code)));
      if (!valid) {
        if (code === null && !raw.startsWith('sv_')) throw failure('SIGNUP_CODE_FORMAT_INVALID');
        const spent = await store.consumeCodeFailure(tx, quota);
        if (!spent.allowed) return { error: 'SIGNUP_CHALLENGE_LOCKED' };
        const failures = row.challenge_failures + 1;
        await store.updateSignup(tx, row.id, { challenge_failures: failures });
        return { error: failures >= maxFailures ? 'SIGNUP_CHALLENGE_LOCKED' : 'SIGNUP_CHALLENGE_INVALID' };
      }
      const fields = { status: 'VERIFIED', verified_at: now };
      await store.updateSignup(tx, row.id, fields);
      return pendingPublic({ ...row, ...fields });
    }, (row, matched) => row.verified_at != null && row.link_token_hash === matched.link_token_hash &&
      row.manual_code_hash === matched.manual_code_hash);
  }

  async function resend(input) {
    const hash = continuationHash(input.continuation);
    let before;
    let challenge;
    // Each attempt rereads the detached row, so a concurrent change (CODE_SENT) does not exhaust the retries.
    const prepare = async () => {
      before = await store.readSignup(null, input.signupId);
      requireContinuation(before, hash);
      const now = await store.now(null);
      challenge = prepareChallenge(before.id, before.email_normalized, now, before.expires_at);
    };
    return withContinuation(input, async (tx, row, lockedAt) => {
      compareIdentitySet(before, row);
      if (row.verified_at != null || !['DELIVERY_PENDING', 'CODE_SENT', 'RETRYABLE'].includes(row.status)) {
        throw failure('SIGNUP_RESEND_NOT_ALLOWED');
      }
      if (input.mailAllowed !== true || row.resend_count >= maxResends) throw failure('SIGNUP_RESEND_LIMIT');
      const remaining = row.last_sent_at == null ? 0 : row.last_sent_at + resendCooldownMs - lockedAt;
      if (remaining > 0) throw Object.assign(failure('SIGNUP_RESEND_COOLDOWN'), { retryAfterMs: remaining });
      if (!(challenge.fields.challenge_expires_at > lockedAt)) throw failure('SIGNUP_CHALLENGE_EXPIRED');
      const fields = { ...challenge.fields, resend_count: row.resend_count + 1, last_requested_at: lockedAt };
      await cancelDeliveries(tx, { signupId: row.id });
      await writeDeliveryIntent(tx, { enqueue, delivery: challenge.delivery,
        writeSubject: subjectTx => store.updateSignup(subjectTx, row.id, fields) });
      return pendingPublic({ ...row, ...fields });
    }, row => row.link_token_hash === challenge.fields.link_token_hash &&
      row.manual_code_hash === challenge.fields.manual_code_hash, prepare);
  }

  async function status({ signupId, continuation }) {
    const row = await store.readSignup(null, signupId);
    requireContinuation(row, continuationHash(continuation));
    return row.status === 'ACTIVE' ? activeResult(row) : pendingPublic(row);
  }

  async function claimSignup({ signupId, continuation, activationId = randomUUID() }) {
    if (!UUID.test(activationId)) throw failure('IDENTITY_INPUT_INVALID');
    const hash = continuationHash(continuation);
    try {
      let claimedRow;
      const confirmClaim = async (tx, decision) => {
        if (decision.status !== 'PROVISIONING') return false;
        await lockIdentityKeys(tx, [provisionalKey(`signup:${signupId}`)]);
        if (!await lockUser(tx, decision.userId)) return false;
        const { row, installation } = await witnessSignup(tx, signupId, claimedRow.installation_id);
        const now = await store.now(tx);
        if (!sameActivation(row, activationId, now) || row.expires_at <= now || !sameHash(row.continuation_hash, hash) ||
            !ownsReservation(row, installation, decision.userId, now)) return false;
        const evidence = await evidenceFor(tx, row);
        return !evidence.tombstone && ownsProvisional(evidence.user, signupId);
      };
      return await retryIdentityCommand(callback => witnessed(callback, confirmClaim), async tx => {
        const before = await store.readSignup(tx, signupId);
        requireContinuation(before, hash);
        const userId = stableUserId(signupId);
        const provisionalId = `signup:${signupId}`;
        await lockIdentityKeys(tx, [provisionalKey(provisionalId)]);
        const existed = await lockUser(tx, userId);
        // Tentative user only. Any failure after this point rolls it back.
        if (!existed && before.verified_at != null && !TERMINAL.has(before.status)) {
          await store.insertProvisional(tx, { id: userId, provisional_id: provisionalId });
        }
        const { row, installation } = await lockSignup(tx, before);
        requireContinuation(row, hash);
        claimedRow = row;
        if (row.status === 'ACTIVE') return activeResult(row);
        const now = await store.now(tx);
        if (!TERMINAL.has(row.status) && row.expires_at <= now) throw failure('SIGNUP_EXPIRE_AFTER_ROLLBACK');
        if (row.verified_at == null || !['VERIFIED', 'RETRYABLE', 'PROVISIONING', 'ACTIVATING'].includes(row.status) ||
            (!row.activation_id && ['ACTIVATING', 'PROVISIONING'].includes(row.status) && row.legacyClaimable !== true)) {
          throw failure('SIGNUP_NOT_VERIFIED');
        }
        if (row.activation_until > now) throw failure('SIGNUP_ACTIVATION_PENDING');
        if (row.expires_at - now < MIN_LEASE_MS) throw failure('SIGNUP_EXPIRED');
        if (row.activation_id === activationId) throw failure('SIGNUP_ACTIVATION_INVALID');
        const evidence = await evidenceFor(tx, row);
        // Newly inserted users cannot legitimize effects left by an older owner.
        if (!canReuseSignup(row, existed ? evidence : { ...evidence, user: null }) ||
            !ownsProvisional(evidence.user, row.id)) throw failure('SIGNUP_REVIEW_REQUIRED');
        const until = Math.min(row.expires_at, now + leaseMs);
        if (row.installation_id && installation?.user_id !== userId) {
          if (installation?.user_id != null) throw failure('INSTALLATION_CONFLICT');
          // An expired reservation is free (§4.5 row 1, §1.5): its expiry is the release. §4.2 governs a
          // live one: only the previous UUID's own token is replaced; any other is busy, without changes.
          if (installation?.token && installation.until > now &&
              (!row.activation_id || installation.token !== tokenFor(row.id, row.activation_id))) {
            throw failure('INSTALLATION_CLAIM_BUSY');
          }
          await store.reserveInstallation(tx, { installationId: row.installation_id, token: tokenFor(row.id, activationId), until });
        }
        await store.updateSignup(tx, row.id, { status: 'PROVISIONING', activation_id: activationId,
          activation_until: until, activation_error: null });
        return { status: 'PROVISIONING', signupId, userId, activationId, until };
      });
    } catch (error) {
      if (error.code !== 'SIGNUP_EXPIRE_AFTER_ROLLBACK') throw error;
      return withContinuation({ signupId, continuation }, () => { throw failure('SIGNUP_ACTIVATION_INVALID'); });
    }
  }

  async function activation(tx, before, activationId) {
    const userId = stableUserId(before.id);
    const { row, installation } = await lockSignup(tx, before);
    const now = await store.now(tx);
    const evidence = await evidenceFor(tx, row);
    if (!sameActivation(row, activationId, now) || !ownsReservation(row, installation, userId, now) ||
        !ownsProvisional(evidence.user, row.id) || evidence.tombstone || row.activated_user_id != null) {
      throw failure('SIGNUP_ACTIVATION_INVALID');
    }
    return { row, installation, now, evidence };
  }

  async function finishSignup({ signupId, activationId, sessionHash, sessionExpiresAt }) {
    if (!UUID.test(activationId) || !HASH.test(sessionHash)) throw failure('IDENTITY_INPUT_INVALID');
    let offset = 0;
    // ev = the session hash: the witness confirms ACTIVE and that session under the same user lock.
    const confirmFinish = async (tx, decision) => {
      if (decision.sessionHash !== sessionHash || !await lockUser(tx, decision.user_id)) return false;
      const row = await store.readSignup(tx, signupId);
      return row?.status === 'ACTIVE' && row.activated_user_id === decision.user_id &&
        await store.hasSession(tx, { userId: decision.user_id, sessionHash }) === true;
    };
    const result = await retryIdentityCommand(callback => witnessed(callback, confirmFinish), async tx => {
      const before = await store.readSignup(tx, signupId);
      if (!before || before.archived_at != null) throw failure('SIGNUP_ACTIVATION_INVALID');
      if (before.status === 'ACTIVE') return activeResult(before);
      const userId = stableUserId(before.id);
      const username = signupName(before, userId, offset);
      await lockIdentityKeys(tx, [emailKey(before.email_normalized), nameKey(username)]);
      if (!await lockUser(tx, userId, true)) throw failure('SIGNUP_ACTIVATION_INVALID');
      const { row, installation, now, evidence } = await activation(tx, before, activationId);
      if (!(row.expires_at > now) || !(sessionExpiresAt > now)) throw failure('SIGNUP_EXPIRED');
      if (!ownsUnusedVault(evidence.vault, userId)) throw failure('SIGNUP_VAULT_UNAVAILABLE');
      if (await store.emailOwner(tx, row.email_normalized)) {
        await recordFailure(tx, row, installation, userId, 'CANCELLED', 'EMAIL_TAKEN');
        return { error: 'EMAIL_TAKEN' };
      }
      if (await store.nameOwner(tx, username)) {
        offset++;
        throw failure('IDENTITY_SET_CHANGED');
      }
      await bump(tx, userId);
      await store.finishUser(tx, { userId, username, email: row.email_normalized, hash: row.password_hash, salt: row.password_salt });
      // The email UPDATE clears old verification via 0024. Write the new proof after it.
      await store.writeVerification(tx, { userId, emailHash: sha256String(row.email_normalized), verifiedAt: row.verified_at });
      if (row.installation_id) await store.bindInstallation(tx, { userId, installationId: row.installation_id,
        token: tokenFor(row.id, activationId) });
      await store.updateSignup(tx, row.id, { ...ARCHIVE_SECRETS, ...NO_LEASE, continuation_hash: row.continuation_hash,
        status: 'ACTIVE', activated_user_id: userId, activation_error: null });
      await store.insertSession(tx, { userId, sessionHash, expiresAt: sessionExpiresAt, installationId: null });
      return { status: 'ACTIVE', user_id: userId, username, sessionHash };
    });
    if (result.error) throw failure(result.error);
    return result;
  }

  async function recordFailure(tx, row, installation, userId, status, code) {
    await store.updateSignup(tx, row.id, { status, activation_error: code, ...NO_LEASE });
    await store.stampFailure(tx, userId);
    await release(tx, row, installation);
  }

  async function failSignup({ signupId, activationId, kind, code }) {
    if (!UUID.test(activationId) || !['retry', 'permanent'].includes(kind)) throw failure('IDENTITY_INPUT_INVALID');
    const permanent = kind === 'permanent';
    const safeCode = permanent && PERMANENT_ERRORS.has(code) ? code : 'SIGNUP_ACTIVATION_FAILED';
    return run(async tx => {
      const before = await store.readSignup(tx, signupId);
      const userId = stableUserId(signupId);
      if (!before || !await lockUser(tx, userId)) throw failure('SIGNUP_ACTIVATION_INVALID');
      const { row, installation } = await activation(tx, before, activationId);
      const next = permanent ? 'CANCELLED' : 'RETRYABLE';
      await recordFailure(tx, row, installation, userId, next, safeCode);
      return { status: next };
    });
  }

  return { register, verify, resend, status, claimSignup, finishSignup, failSignup };
}

module.exports = { createIdentitySignups };
