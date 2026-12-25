'use strict';

// The signup as commands of the account port. The rules live in identity-signups.

const { performance } = require('node:perf_hooks');
const { normalizeEmail } = require('./auth-helpers');
const { inCommand } = require('./identity-command-context');
const { contractError } = require('./identity-contract-error');
const { pgText } = require('./identity-input');
const { ACTIVE_PENDING_STATES, stableUserId } = require('./identity-primitives');

function createSignupCommands({ guard, read, signups, commandOptions, alert }) {
  return {
    async register(input) {
      let remaining = commandOptions.timeoutMs ?? 5000;
      try {
        return await signups.register(input, async work => {
          const started = performance.now();
          try { return await inCommand({ timeoutMs: remaining }, work); }
          finally { remaining -= Math.ceil(performance.now() - started); }
        });
      } catch (error) {
        return contractError(error, undefined, alert);
      }
    },
    // Login gate (§4.1): only the live, non-archived signup of that email counts.
    signupGate: email => read(async query => {
      const row = (await query(`SELECT id, status FROM pending_signups WHERE email_normalized = $1 AND archived_at IS NULL`,
        [normalizeEmail(pgText(email ?? '', { max: 254, field: 'email' }))])).rows[0];
      if (!row) return { blocked: false };
      return ACTIVE_PENDING_STATES.has(row.status) ? { blocked: true, status: row.status, signupId: row.id }
        : { blocked: false, status: row.status };
    }),
    verifySignup: input => guard(null, () => signups.verify(input)),
    resendSignup: input => guard(null, () => signups.resend(input)),
    signupStatus: input => guard(null, () => signups.status(input)),
    claimSignup: input => guard(null, () => signups.claimSignup(input)),
    finishSignup: input => guard(null, () => signups.finishSignup(input)),
    // §4.2: failSignup leaves the UUID null, so its witness is the provisional's seal (stampFailure writes it).
    failSignup: input => guard(null, () => signups.failSignup(input), { seal: true,
      user: typeof input?.signupId === 'string' && input.signupId ? stableUserId(input.signupId) : null }),
  };
}

module.exports = { createSignupCommands };
