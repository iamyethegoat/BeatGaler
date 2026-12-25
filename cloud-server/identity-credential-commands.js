'use strict';

// Password and email of an account: change, reset, verification and change of address. The KDF, the codes and the mail
// are prepared outside the transaction; the commands themselves live in identity-account-auth.

const { randomBytes, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { normalizeEmail, sha256String } = require('./auth-helpers');
const { exists, noticeOf, settle } = require('./identity-account-commands');
const { emailCandidate, resetCandidate, tokenCandidate } = require('./identity-account-reads');
const { createSealedCommand } = require('./identity-admission');
const { failure } = require('./identity-command');
const { contractError } = require('./identity-contract-error');
const { pgText } = require('./identity-input');
const { digest } = require('./identity-primitives');
const { hasSession, sameHash } = require('./identity-proofs');
const { NOW_MS } = require('./identity-sql');
const { formatManualCode, normalizeManualCode, randomManualCode } = require('./pending-signup-runtime');

const RESET_CODE_LIMIT = 5;

const changeEvidence = (userId, requestId) => async (tx, value) => {
  const evidence = value?.evidence;
  if (evidence) {
    // A saved rejection also needs this command's seal: two wrong codes at once must not count as one.
    const sealed = await tx.query('SELECT 1 FROM users WHERE id = $1 AND identity_command_id = $2', [userId, tx.commandId]);
    return sealed.rowCount === 1 && (await tx.query(`SELECT 1 FROM auth_email_changes WHERE user_id = $1 AND request_id = $2 AND token_hash = $3
      AND state = $4${'attempts' in evidence ? ' AND attempt_count = $5' : ''}`, [userId, evidence.requestId,
      evidence.tokenHash, evidence.state ?? 'CONFIRMED', ...('attempts' in evidence ? [evidence.attempts] : [])]))
      .rowCount === 1;
  }
  return exists('SELECT 1 FROM auth_email_changes WHERE user_id = $1 AND request_id = $2', [userId, requestId])(tx);
};
const newToken = prefix => `${prefix}_${randomBytes(32).toString('base64url')}`;
const typedCode = value => normalizeManualCode(pgText(value ?? '', { max: 64, field: 'token' }));

function createCredentialCommands({ command, read, pool, transactions, commandOptions, alert, store, accountAuth, signupPepper,
  resetTtlMs, verificationTtlMs, emailChangeTtlMs }) {
  const { prepareMail } = accountAuth;
  // Expiries come from the PostgreSQL clock, like every check that later compares them.
  const clock = () => read(() => store.now(null));
  // E2: reset and email-change codes are short (NNN-NNN, like the signup code). They are stored only as a keyed HMAC
  // bound to the account (and to the request for an email change), compared in constant time, single use, short lived
  // and invalidated after RESET_CODE_LIMIT / EMAIL_CHANGE_LIMIT wrong attempts.
  const codeHash = (label, ...parts) => {
    if (typeof signupPepper !== 'string' || !signupPepper) throw failure('IDENTITY_TX_ABORTED');
    return digest(signupPepper, label, parts.join('\0'));
  };
  const changeCode = (userId, requestId) => {
    const code = randomManualCode();
    return { token: formatManualCode(code), tokenHash: codeHash('email-change-code', userId, requestId, code) };
  };

  async function requestVerification({ actor = null, email, noticeId, timeoutMs }, kind = 'email_verification') {
    const ttlMs = kind === 'password_reset' ? resetTtlMs : verificationTtlMs;
    const address = pgText(email, { max: 254, field: 'email' });
    const deadline = timeoutMs === undefined ? null : performance.now() + Math.min(timeoutMs, 1200);
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      if (!(ms > 0)) throw failure('IDENTITY_TX_TIMEOUT');
      return ms;
    };
    async function lookup(query) {
      const candidate = await emailCandidate(query, address);
      if (!candidate || (actor && actor.userId !== candidate.userId)) return null;
      const now = Number((await query(NOW_MS)).rows[0].now);
      return { ...candidate, now };
    }
    async function boundedLookup() {
      const lookupTimeout = remaining();
      let timer;
      let expired = false;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(failure('IDENTITY_TX_TIMEOUT'));
        }, lookupTimeout);
      });
      const lookupOnClient = async () => {
        const client = await pool.connect();
        let discard = false;
        try {
          return await lookup(async (sql, values) => {
            if (expired) throw failure('IDENTITY_TX_TIMEOUT');
            const queryTimeout = remaining();
            try { return await client.query({ text: sql, values, query_timeout: queryTimeout }); }
            catch (error) { discard = true; throw error; }
          });
        } finally {
          client.release(discard);
        }
      };
      try { return await Promise.race([lookupOnClient(), timeout]); }
      finally { clearTimeout(timer); }
    }
    const candidate = await read(deadline === null ? lookup : boundedLookup);
    if (!candidate) return { queued: false };
    const code = kind === 'password_reset' ? randomManualCode() : null;
    const token = code ? formatManualCode(code) : newToken('evt');
    const tokenHash = code ? codeHash('password-reset-code', candidate.userId, code) : sha256String(token);
    const delivery = prepareMail({ kind, userId: candidate.userId, subjectRef: tokenHash, email: candidate.email, token,
      expiresAt: new Date(candidate.now + ttlMs) });
    const evidence = exists('SELECT 1 FROM account_tokens WHERE token_hash = $1', [tokenHash]);
    const work = tx => accountAuth.requestToken(tx, { actor, userId: candidate.userId, email: candidate.email,
      kind, tokenHash, delivery, noticeId: noticeOf(noticeId) });
    const result = deadline === null ? await command(candidate.userId, { evidence }, work, actor)
      : await createSealedCommand(transactions, {
        ...commandOptions, timeoutMs: remaining(), maxAttempts: 1,
      })({ user: candidate.userId, evidence }, work).catch(error => contractError(error, undefined, alert));
    return { queued: result !== null };
  }

  async function tokenOwner(kind, token) {
    const tokenHash = sha256String(pgText(token, { max: 512, field: 'token' }));
    const candidate = await read(query => tokenCandidate(query, kind, tokenHash));
    if (!candidate) throw failure('ACCOUNT_TOKEN_INVALID');
    return { ...candidate, tokenHash };
  }

  // E2: the reset form sends the account's email with the code. A wrong code is a saved rejection on that account's
  // live code; the KDF runs only after a match.
  async function resetOwner(email, token) {
    const address = pgText(email ?? '', { max: 254, field: 'email' });
    const code = typedCode(token);
    const candidate = await read(query => resetCandidate(query, address));
    if (!candidate) throw failure('ACCOUNT_TOKEN_INVALID');
    const tokenHash = code === null ? null : codeHash('password-reset-code', candidate.userId, code);
    if (tokenHash !== null && sameHash(candidate.tokenHash, tokenHash)) return { ...candidate, tokenHash };
    settle(await command(candidate.userId, {}, tx => accountAuth.rejectResetCode(tx, { userId: candidate.userId,
      tokenHash: candidate.tokenHash, limit: RESET_CODE_LIMIT, windowMs: resetTtlMs })));
    throw failure('ACCOUNT_TOKEN_INVALID');
  }

  async function pendingChange(actor) {
    const prior = await read(query => accountAuth.emailChangeCandidate(query, actor.userId));
    if (!prior) throw failure('EMAIL_CHANGE_NOT_PENDING');
    return prior;
  }

  return {
    changePassword: input => command(input?.actor?.userId, {
      evidence: tx => hasSession(tx, { userId: input.actor.userId, sessionHash: input.replacementHash }),
    }, tx => accountAuth.changePassword(tx, { ...input, noticeId: noticeOf(input.noticeId) }), input?.actor),
    requestReset: input => requestVerification({ ...input, actor: null }, 'password_reset'),
    // `password` may be the derived credential or `async ({ userId }) => credential`: then the KDF runs only for a live
    // token, and the caller learns whose password it is.
    async resetPassword({ email, token, password: supplied, noticeId }) {
      const owner = await resetOwner(email, token);
      const password = typeof supplied === 'function' ? await supplied({ userId: owner.userId }) : supplied;
      return command(owner.userId, { evidence: exists(`SELECT 1 FROM users WHERE id = $1 AND password_hash = $2
        AND password_salt = $3`, [owner.userId, password?.hash, password?.salt]) },
      tx => accountAuth.resetPassword(tx, { userId: owner.userId, email: owner.email, tokenHash: owner.tokenHash, password,
        noticeId: noticeOf(noticeId) }));
    },
    requestVerification: input => requestVerification(input),
    async verifyEmail({ token, noticeId }) {
      const owner = await tokenOwner('email_verification', token);
      await command(owner.userId, {}, tx => accountAuth.verifyEmail(tx, { userId: owner.userId, email: owner.email,
        tokenHash: owner.tokenHash, noticeId: noticeOf(noticeId) }));
      return { ok: true };
    },
    async startEmailChange({ actor, newEmail }) {
      const current = await read(async query => (await query('SELECT email FROM users WHERE id = $1', [actor?.userId])).rows[0]);
      if (!current) throw failure('SESSION_INVALID');
      const next = normalizeEmail(pgText(newEmail, { max: 254, field: 'email' }));
      const requestId = `emc_${randomUUID()}`;
      const { token, tokenHash } = changeCode(actor.userId, requestId);
      const delivery = prepareMail({ kind: 'email_change_confirmation', userId: actor.userId, subjectRef: requestId,
        email: next, token, expiresAt: new Date(await clock() + emailChangeTtlMs) });
      return command(actor.userId, { evidence: changeEvidence(actor.userId, requestId) },
        tx => accountAuth.startEmailChange(tx, { actor, oldEmail: current.email ? normalizeEmail(current.email) : null,
          newEmail: next, requestId, tokenHash, delivery }), actor);
    },
    async resendEmailChange({ actor }) {
      const prior = await pendingChange(actor);
      const requestId = `emc_${randomUUID()}`;
      const { token, tokenHash } = changeCode(actor.userId, requestId);
      const delivery = prepareMail({ kind: 'email_change_confirmation', userId: actor.userId, subjectRef: requestId,
        email: prior.new_email, token, expiresAt: new Date(await clock() + emailChangeTtlMs) });
      return settle(await command(actor.userId, { evidence: changeEvidence(actor.userId, requestId) },
        tx => accountAuth.resendEmailChange(tx, { actor, prior, requestId, tokenHash, delivery }), actor));
    },
    async confirmEmailChange({ actor, token, password = null }) {
      const prior = await pendingChange(actor);
      const oldEmailNotice = prior.old_email ? prepareMail({ kind: 'email_changed_notice', userId: actor.userId,
        subjectRef: prior.request_id, email: prior.old_email, now: await clock() }) : null;
      // A malformed code is still a wrong attempt: it gets a hash no code can match and counts like one.
      const code = typedCode(token);
      const tokenHash = codeHash('email-change-code', actor.userId, prior.request_id, code ?? `\0invalid:${randomUUID()}`);
      return settle(await command(actor.userId, { evidence: changeEvidence(actor.userId, prior.request_id) },
        tx => accountAuth.confirmEmailChange(tx, { actor, prior, tokenHash, oldEmailNotice, password }), actor));
    },
  };
}

module.exports = { createCredentialCommands };
