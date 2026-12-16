'use strict';

const { randomBytes, createHash } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const { SESSION_TTL_MS } = require('./session-authority');

// E5 FASE2 punto 4: stableUserId vive en identity-primitives.js.
const { stableUserId } = require('./identity-primitives');

function usernameSeed(userId) {
  return Number.parseInt(createHash('sha256').update('username\0' + String(userId || '')).digest('hex').slice(0, 8), 16) % 10_000;
}

const pending = Object.freeze({ status: 'PROVISIONING', verified: true });

function createSignupActivationCoordinator({ sessions, ensureVault, now = Date.now }) {
  const accounts = sessions.accounts;
  return async function activate(input) {
    let claim;
    try {
      claim = await accounts.claimSignup(input);
    } catch (error) {
      if (['SIGNUP_REVIEW_REQUIRED', 'SIGNUP_ACTIVATION_PENDING'].includes(error?.code)) return pending;
      throw error;
    }
    if (claim.status === 'ACTIVE') return claim;

    const { signupId, userId, activationId } = claim;
    const admission = { kind: 'signup', signupId, activationId };
    let vault;
    try {
      vault = await ensureVault({ userId, admission });
    } catch (error) {
      // An uncertain COMMIT keeps the concession: a later retry adopts the vault it may have created.
      if (error?.code !== 'VAULT_DEFINITELY_NOT_SENT') return pending;
      const failed = await accounts.failSignup({ signupId, activationId, kind: 'retry', code: 'SIGNUP_ACTIVATION_FAILED' });
      return { status: failed.status, verified: true };
    }
    if (!vault) return pending;

    const token = randomBytes(32).toString('base64url');
    const sessionHash = sha256String(token);
    let result;
    try {
      result = await accounts.finishSignup({ signupId, activationId, sessionHash, sessionExpiresAt: now() + SESSION_TTL_MS });
    } catch (error) {
      if (!['IDENTITY_COMMIT_INDETERMINATE', 'SIGNUP_CONCESSION_LOST', 'SESSION_AUTHORITY_UNAVAILABLE'].includes(error?.code)) throw error;
      const current = await accounts.signupStatus(input);
      return current.status === 'ACTIVE' ? current : pending;
    }
    if (result.sessionHash !== sessionHash) return result;
    return { status: 'ACTIVE', user_id: result.user_id, session: { token } };
  };
}

module.exports = { createSignupActivationCoordinator, stableUserId, usernameSeed };
