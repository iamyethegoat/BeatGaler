'use strict';

// Signup by email until the address is proven: register, verify the code or the link, resend and status. The activation
// of a verified signup is in identity-signup-activation; the locks, the witness and the expiry, in identity-signup-steps.

const { randomBytes } = require('node:crypto');
const { normalizeEmail, validEmailAsProvided } = require('./auth-helpers');
const { hashPassword } = require('./password-kdf');
const { digest, normalizeManualCode, randomManualCode, safeEqualHex, pendingPublic } = require('./pending-signup-runtime');
const { stableUserId } = require('./signup-activation-coordinator');
const { writeDeliveryIntent } = require('./identity-account-delivery');
const { canReuseSignup } = require('./identity-account-inventory');
const { failure } = require('./identity-command');
const { pgText } = require('./identity-input');
const { compareIdentitySet, emailKey, lockIdentityKeys, retryIdentityCommand } = require('./identity-keys');
const { createSignupActivation } = require('./identity-signup-activation');
const { ARCHIVE_SECRETS, NO_LEASE, TERMINAL, activeResult, createSignupSteps, requireContinuation, sameHash } =
  require('./identity-signup-steps');

const EMAIL_FAILURES = { scope: 'signup-code-failures:email', limit: 25, windowMs: 60 * 60_000 };
const UNVERIFIED = new Set(['NEW', 'DELIVERY_PENDING', 'CODE_SENT']);
const ACCEPTED = Object.freeze({ accepted: true, created: false });
const randomId = (prefix, random) => prefix + random(18).toString('base64url');

// The password KDF (password-kdf, scrypt) gives 64 bytes: 128 hex digits, not the 64 of the SHA-256 digests above.
const PASSWORD_HASH = /^[a-f0-9]{128}$/;
function samePasswordHash(actual, expected) {
  return typeof actual === 'string' && PASSWORD_HASH.test(actual) && typeof expected === 'string' &&
    PASSWORD_HASH.test(expected) && safeEqualHex(actual, expected);
}

// All store writes take the transaction from run, which commits once or rolls
// back. Detached reads accept null. Evidence reads by deterministic user ID
// include rows without users and never acquire another row lock.
function createIdentitySignups({ store, prepareDelivery, enqueue, cancelDeliveries, bump, pepper,
  derivePassword = hashPassword, random = randomBytes, createSignupId = () => randomId('psu_', random),
  challengeTtlMs = 600_000, pendingTtlMs = 86_400_000, resendCooldownMs = 60_000,
  maxFailures = 5, maxResends = 5, staleMs }) {
  const steps = createSignupSteps({ store, pepper });
  const { evidenceFor, continuationHash, lockSignup, witnessed, witnessSignup, expireSignup, withContinuation } = steps;
  const activation = createSignupActivation({ store, steps, bump, staleMs });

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

  return { register, verify, resend, status, ...activation };
}

module.exports = { createIdentitySignups };
