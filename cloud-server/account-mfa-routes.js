'use strict';

const { recentReauth } = require('./account-errors');
const { addRoute, actorWithPermit, permitBody, permitHeader, textInput } = require('./account-sensitive-http');

const invalidMfa = [400, null, 'That authentication code is invalid.'];
const activeMfa = [409, 'MFA_ALREADY_ENABLED', 'Two-factor authentication is already enabled.'];
const reauthFailed = [401, 'REAUTH_FAILED', 'Reauthentication failed.'];
const secondFactor = textInput(req => req.body?.code, 'code', 128, { optional: true });

function createAccountMfaRoutes(deps) {
  const { express, accounts, provePassword, factorProof } = deps;
  const router = express.Router();
  const route = (path, spec, handler) => addRoute(router, deps, { path, session: 'required', ...spec }, handler);

  route('/auth/mfa/setup', { errors: { MFA_ALREADY_ENABLED: activeMfa } },
    async (req, res) => res.json(await accounts.setupMfa(req.accountActor)));
  route('/auth/mfa/enable', { body: { code: secondFactor }, invalid: invalidMfa,
    errors: { MFA_ALREADY_ENABLED: activeMfa, MFA_INVALID: invalidMfa, ACCOUNT_PROOF_STALE: invalidMfa },
  }, async (req, res) => res.json(await accounts.enableMfa({ actor: req.accountActor, code: req.accountInput.code ?? '' })));
  route('/auth/mfa/disable', { body: { code: secondFactor }, invalid: invalidMfa,
    errors: { MFA_INVALID: invalidMfa, ACCOUNT_PROOF_STALE: invalidMfa },
  }, async (req, res) => {
    const actor = req.accountActor;
    const candidate = await accounts.inspectMfa(actor);
    const proof = candidate.factor_id ? factorProof(candidate, req.accountInput.code ?? '') : null;
    return res.json(await accounts.disableMfa({ actor, proof }));
  });
  route('/auth/mfa/recovery/regenerate', { early: { permitHeader }, body: { reauthToken: permitBody },
    errors: { REAUTH_REQUIRED: recentReauth, REAUTH_SCOPE_DENIED: [401, 'REAUTH_SCOPE_DENIED', recentReauth[2]],
      MFA_INVALID: invalidMfa },
  }, async (req, res) => res.json(await accounts.regenerateRecovery({ actor: actorWithPermit(req) })));
  route('/auth/reauth', {
    body: {
      password: textInput(req => req.body?.password, 'password', 200, { optional: true }),
      mfaCode: textInput(req => req.body?.mfaCode, 'mfaCode', 128, { optional: true }),
      recoveryCode: textInput(req => req.body?.recoveryCode, 'recoveryCode', 128, { optional: true }),
    },
    invalid: [400, 'REAUTH_FAILED', 'Reauthentication failed.'],
    errors: {
      PROVIDER_REAUTH_REQUIRED: [409, 'PROVIDER_REAUTH_REQUIRED', 'This account needs provider reauthentication before sensitive actions.'],
      IDENTITY_PROOF_INVALID: reauthFailed, IDENTITY_CREDENTIALS_INVALID: reauthFailed,
      ACCOUNT_PROOF_STALE: reauthFailed, MFA_INVALID: reauthFailed,
      MFA_RECOVERY_SUPPORT_REQUIRED: [401, 'MFA_RECOVERY_SUPPORT_REQUIRED', 'Contact support to recover access. Recovery requires a 72-hour wait.'],
    },
  }, async (req, res) => {
    const actor = req.accountActor;
    const { password, mfaCode, recoveryCode } = req.accountInput;
    const candidate = await accounts.inspectMfa(actor);
    const proof = await provePassword(candidate, password ?? '', mfaCode || recoveryCode || '');
    return res.json(await accounts.issueReauth({ actor, proof }));
  });
  return router;
}

module.exports = { createAccountMfaRoutes };
