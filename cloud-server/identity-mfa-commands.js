'use strict';

// Second factor, recovery codes and the recent-reauthentication permit, as commands of the account port.

const { sha256String } = require('./auth-helpers');
const { exists, noticeOf } = require('./identity-account-commands');

const codesEvidence = userId => async (tx, value) => {
  const { rows } = await tx.query('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = $1 ORDER BY code_hash', [userId]);
  return Array.isArray(value?.recovery_codes) && rows.length === value.recovery_codes.length &&
    rows.map(row => row.code_hash).join() === value.recovery_codes.map(sha256String).sort().join();
};

function createMfaCommands({ command, guard, read, mfa }) {
  return {
    issueReauth: ({ actor, proof, epoch }) => command(actor?.userId, {
      evidence: (tx, value) => exists(`SELECT 1 FROM account_tokens WHERE token_hash = $1 AND kind = 'reauth'`,
        [sha256String(String(value?.reauth_token))])(tx),
    }, tx => mfa.issueReauth(tx, { actor, proof, epoch }), actor),
    setupMfa: actor => guard(actor, () => read(query => mfa.setupMfa(query, actor))),
    inspectMfa: actor => guard(actor, () => read(query => mfa.inspectMfa(query, actor))),
    // The TOTP setup leaves RAM only after the COMMIT is acknowledged or witnessed.
    async enableMfa({ actor, code, noticeId }) {
      const enabled = await command(actor?.userId, { evidence: codesEvidence(actor?.userId) },
        tx => mfa.enableMfa(tx, { actor, code, noticeId: noticeOf(noticeId) }), actor);
      mfa.forgetSetup(actor);
      return enabled;
    },
    disableMfa: ({ actor, proof, noticeId }) => command(actor?.userId, {},
      tx => mfa.disableMfa(tx, { actor, proof, noticeId: noticeOf(noticeId) }), actor),
    regenerateRecovery: ({ actor, noticeId }) => command(actor?.userId, { evidence: codesEvidence(actor?.userId) },
      tx => mfa.regenerateRecovery(tx, { actor, noticeId: noticeOf(noticeId) }), actor),
  };
}

module.exports = { createMfaCommands };
