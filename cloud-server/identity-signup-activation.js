'use strict';

// The second half of a signup: a verified row becomes an account. claimSignup takes the lease and the provisional user,
// finishSignup creates the account with its first session in one transaction, and failSignup gives the lease back.

const { randomUUID } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const { stableUserId, usernameSeed } = require('./signup-activation-coordinator');
const { canReuseSignup, ownsProvisional, ownsUnusedVault } = require('./identity-account-inventory');
const { failure } = require('./identity-command');
const { emailKey, lockIdentityKeys, nameKey, provisionalKey, retryIdentityCommand } = require('./identity-keys');
const { lockUser } = require('./identity-proofs');
const { ARCHIVE_SECRETS, HASH, NO_LEASE, TERMINAL, activeResult, requireContinuation, sameHash, tokenFor } =
  require('./identity-signup-steps');

const MIN_LEASE_MS = 120_000;
const MAX_LEASE_MS = 300_000;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const PERMANENT_ERRORS = new Set(['EMAIL_TAKEN', 'INSTALLATION_CONFLICT', 'SIGNUP_ID_CONFLICT']);

function sameActivation(row, activationId, now) {
  return row && row.archived_at == null && row.status === 'PROVISIONING' && row.activation_id === activationId &&
    row.verified_at != null && row.activation_until > now;
}

function ownsReservation(row, installation, userId, now) {
  return !row.installation_id || installation?.user_id === userId ||
    (installation?.user_id == null && installation?.token === tokenFor(row.id, row.activation_id) && installation.until > now);
}

function signupName(row, userId, offset) {
  return `${row.username_base}#${String((usernameSeed(userId) + offset) % 10_000).padStart(4, '0')}`;
}

function createSignupActivation({ store, steps, bump, staleMs = MIN_LEASE_MS }) {
  const { run, evidenceFor, continuationHash, lockSignup, witnessed, witnessSignup, release, withContinuation } = steps;
  const leaseMs = Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, staleMs));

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

  return { claimSignup, finishSignup, failSignup };
}

module.exports = { createSignupActivation };
