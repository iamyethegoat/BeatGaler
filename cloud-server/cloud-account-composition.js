'use strict';

// E5 · P10 (unión 2, U1). The ONE composition of the account HTTP surface over the account authority composed by
// identity-authority.js (PostgreSQL P9-B in production; the P8-A memory port only through the explicit test injection of
// cloud-authority-boot.js). Everything A and B share is created here exactly once and handed to both:
//
//   sessions (createSessionAuthority) · security (createSessionSecurityRuntime) · durable + memory quotas ·
//   one public delivery window · provePassword/factorProof/clearExpiredSetups of the same P2-B instance ·
//   ensureVault (A) / ensureProviderVault (B) over one vault storage (cloud-storage-composition.js, SQL only) · OAuth adapters.
//
// The routers are mounted with routerModule (account-modules-mount.js), each with its inventory of guards in order
// (inventario-C.md of A and B), before any app-wide parser or session resolver. The mail worker of B starts only after
// the Cloud listens and is stopped before PostgreSQL closes.

const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { createAccountEntryRoutes } = require('./account-entry-routes');
const { createAccountHttpStages } = require('./account-http-stages');
const { createAccountMfaRoutes } = require('./account-mfa-routes');
const { createOAuthProviders } = require('./account-oauth-provider');
const { createAccountOAuthRoutes } = require('./account-oauth-routes');
const { createAccountEmailRoutes } = require('./account-email-routes');
const { createAccountLifecycleRoutes } = require('./account-lifecycle');
const { createMailSender, startAccountMailWorker } = require('./account-mail-worker');
const { routerModule } = require('./account-modules-mount');
const { EMAIL_GUARDS, ENTRY_GUARDS, LIFECYCLE_GUARDS, MFA_GUARDS, OAUTH_GUARDS } = require('./account-route-inventory');
const { createSessionAuthority } = require('./session-authority');
const { createSessionSecurityRuntime } = require('./session-security');
const { requestHost: credentialHost } = require('./account-request-credentials');
const { createDurableAuthAbuseControls, withTargetConcurrency } = require('./auth-durable-abuse-controls');
const { deadlineQuery } = require('./identity-transaction');
const { createAuthAbuseControls } = require('./auth-abuse-controls');
const { createPublicDeliveryWindow } = require('./identity-account-delivery');
const { failure } = require('./identity-command');
const { entryAccountPayload } = require('./access-consumer-handlers');

// D8: an account deletion is immediate (retention 0, no recoverable tombstone); the TX of P2-A spends the permit, writes
// the notice and the tombstone, and revokes sessions and capabilities.
const ACCOUNT_RETENTION_DAYS = 0;

// Public signup policy (explicit configuration; the retired registration-hardening patch no longer decides it).
function publicRegistrationOpen(env) {
  return String(env?.BEATGALER_PUBLIC_REGISTRATION || '') === '1';
}

function stop(message) {
  return Object.assign(new Error(`STOP: ${message}; refusing to start.`), { code: 'ACCOUNT_COMPOSITION_INVALID' });
}

// A read that started inside a public delivery window resolves undefined once the window ends, so a slow read
// cannot hold one of its slots (PUBLIC_DELIVERY_SATURATED) past the budget. The read itself is left to its pool.
function withinBudget(work, ms) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, ms), undefined); });
  void Promise.resolve(work).catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function createAccountComposition({
  identity, express, env = {}, pool = null, durableStore, storage, resolveUserPlan, registrationOpen,
  sesNotifier = null, alert = () => {}, fetchImpl, requestHost = credentialHost,
  production = String(env.NODE_ENV || '').trim().toLowerCase() === 'production',
} = {}) {
  if (!identity?.port || typeof identity.isOpen !== 'function' || identity.isOpen() !== true) {
    throw stop('the account composition requires the open account authority');
  }
  if (!identity.mfa || typeof identity.mfa.provePassword !== 'function' || typeof identity.mfa.factorProof !== 'function') {
    throw stop('the account authority does not expose its P2-B proofs');
  }
  if (typeof identity.verifyProviderReauth !== 'function' || typeof identity.completeProviderReauth !== 'function') {
    throw stop('the account authority does not expose the D8 provider reauth');
  }
  if (typeof storage?.ensureAssigned !== 'function') throw stop('vault storage missing');
  if (typeof resolveUserPlan !== 'function' || typeof registrationOpen !== 'function') throw stop('Access/registration missing');
  if (!durableStore && !pool) throw stop('durable auth quotas require PostgreSQL');

  const { port, oauthFlows, epoch } = identity;
  const sessions = createSessionAuthority(port);
  const accounts = sessions.accounts;
  const security = createSessionSecurityRuntime({ sessions });
  // R1: the quota statements have the executor's deadline, and one target holds at most a few pool clients at once.
  const durable = withTargetConcurrency(createDurableAuthAbuseControls({ pool: pool && { query: deadlineQuery(pool) }, env,
    ...(durableStore ? { store: durableStore } : {}) }));
  const memory = createAuthAbuseControls({ env });
  const deliveryConfigured = typeof sesNotifier === 'function';
  const deliveryWindow = createPublicDeliveryWindow({ now: () => performance.now(), delay, deliveryConfigured, alert,
    transact: undefined });
  const { provePassword, factorProof, clearExpiredSetups } = identity.mfa;

  // A: the vault of an admitted user (SQL only). If its creation fails or its outcome is unknown, the signup stays pending and a retry
  // adopts the vault it may have created.
  const ensureVault = ({ userId, admission }) => storage.ensureAssigned({ id: userId }, { admission });

  const common = { ...createAccountHttpStages({ express, durable, memory, security }), accounts };

  const oauth = {
    oauthFlows, requestHost, epoch, ...createOAuthProviders({ env, production, fetchImpl }),
    async reserveProviderInstallation({ claim, candidate }) {
      const status = await sessions.installations.reserve({ installationId: claim.installationId,
        token: `oauth:${claim.flowId}`, ...(candidate?.userId ? { userId: candidate.userId } : {}) });
      if (status === 'reserved' || status === 'owned') return { provisional: false, reserved: status === 'reserved' };
      throw failure(status === 'conflict' ? 'INSTALLATION_CONFLICT' : 'INSTALLATION_CLAIM_BUSY');
    },
    // Only the reservation of this flow's token, while no user holds the installation (identity-installations RELEASE).
    releaseProviderInstallation: ({ claim }) => sessions.installations.release({ installationId: claim.installationId,
      token: `oauth:${claim.flowId}` }),
    // B: the vault under a closed admission that carries the epoch of the live lock (identity-admission.checkAdmission).
    async ensureProviderVault({ claim, candidate, provisional }) {
      let admission;
      if (provisional) {
        admission = { kind: 'provider', provisionalId: String(candidate.provisionalId), installationId: String(claim.installationId),
          token: `oauth:${claim.flowId}`, authorityEpoch: epoch };
      } else if (claim.purpose === 'link') {
        admission = { kind: 'account', proof: { sessionHash: String(claim.expected?.sessionHash) } };
      } else {
        const proof = { generation: String(candidate.generation) };
        if (typeof claim.snapshot === 'string') proof.startSnapshot = claim.snapshot;
        admission = { kind: 'account', proof, authorityEpoch: epoch };
      }
      await storage.ensureAssigned({ id: candidate.userId }, { admission });
    },
    verifyProviderReauth: input => identity.verifyProviderReauth(input),
    // D8: permit and admission of the verified flow in one transaction of P9-B (identity-provider-commands.completeProviderReauth).
    completeProviderReauth: input => identity.completeProviderReauth(input),
    // A/C: reads and the DTO before the port confirms the delivery; cookies and DTO only after it (render).
    async prepareSessionDelivery({ req, ticket }) {
      const profile = await accounts.profile({ userId: ticket.userId, sessionHash: ticket.sessionHash });
      const payload = await entryAccountPayload(profile, resolveUserPlan, { deliveryConfigured });
      return (res, result) => {
        if (!result.sessionToken) return { ...payload, linked: true };
        let body;
        const capture = { getHeader: name => res.getHeader(name), setHeader: (name, value) => res.setHeader(name, value),
          status() { return capture; }, json(value) { body = value; return capture; } };
        security.sendSession(req, capture, { ...payload, linked: false }, result.sessionToken);
        return body;
      };
    },
  };

  // B · email: the shared public window; the budget is checked before each read and handed to the port.
  async function requestVerificationWithinBudget({ actor, email, remainingMs }) {
    const left = () => Math.floor(remainingMs());
    if (left() <= 0) return undefined;
    let address = email;
    // X80-C policy (U1): the profile read is bounded by the same window; past it the request answers like any other.
    if (!address && actor) address = (await withinBudget(accounts.profile({ userId: actor.userId, sessionHash: actor.sessionHash }), left()))?.user?.email;
    if (!address || left() <= 0) return undefined;
    return accounts.requestVerification({ actor: actor ? { userId: actor.userId, sessionHash: actor.sessionHash } : null,
      email: address, timeoutMs: left() });
  }

  const entry = createAccountEntryRoutes({ sessions, security, durable, memory, ensureVault, provePassword,
    resolveUserPlan, registrationOpen, deliveryConfigured, alert, deliveryWindow });
  const modules = Object.freeze([
    routerModule('account-entry', entry, ENTRY_GUARDS),
    routerModule('account-mfa', createAccountMfaRoutes({ ...common, provePassword, factorProof }), MFA_GUARDS),
    routerModule('account-oauth', createAccountOAuthRoutes({ ...common, ...oauth }), OAUTH_GUARDS),
    routerModule('account-email', createAccountEmailRoutes({ ...common, deliveryConfigured, publicDelivery: deliveryWindow,
      requestVerificationWithinBudget, sendMail: sesNotifier }), EMAIL_GUARDS),
    routerModule('account-lifecycle', createAccountLifecycleRoutes({ ...common, retentionDays: ACCOUNT_RETENTION_DAYS }),
      LIFECYCLE_GUARDS),
  ]);

  let worker = null;
  return Object.freeze({
    sessions, security, modules, ensureVault, deliveryConfigured,
    // After listen (writes admitted); idempotent.
    startWorker() {
      worker ??= startAccountMailWorker({ accounts, send: createMailSender(sesNotifier), clearExpiredSetups, alert });
      return worker;
    },
    // Before PostgreSQL closes.
    async stopWorker() {
      const running = worker;
      worker = null;
      await running?.stop();
    },
  });
}

module.exports = { createAccountComposition, publicRegistrationOpen, withinBudget };
