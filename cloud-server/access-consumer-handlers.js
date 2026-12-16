'use strict';

const { accountPayload } = require('./account-projection');

function createPlanMeHandler({ getUser, resolveUserPlan }) {
  return async (req, res) => {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    return res.json({ ok: true, plan: await resolveUserPlan(user) });
  };
}

// The P6 projection (account-projection.accountPayload) of an authority profile, with its lifecycle status: the same
// fields /auth/lifecycle/status answers, so /auth/account, the login and the OAuth link carry the complete status.
async function entryAccountPayload({ user, vault, status }, resolveUserPlan, configured = {}) {
  const plan = await resolveUserPlan(user);
  const { token: _token, ...payload } = accountPayload({ user, vault, plan, token: undefined,
    status: status === undefined ? undefined : {
      ...status,
      email_delivery_configured: Boolean(configured.deliveryConfigured),
      retention_policy_configured: Boolean(configured.retentionConfigured),
    } });
  return payload;
}

module.exports = { createPlanMeHandler, entryAccountPayload };
