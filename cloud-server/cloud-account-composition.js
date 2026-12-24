'use strict';

// E5 · P10 (unión 2, U1). The ONE composition of the account HTTP surface over the account authority composed by
// identity-authority.js (PostgreSQL P9-B in production; the P8-A memory port only through the explicit test injection of
// cloud-authority-boot.js). Everything A and B share is created here exactly once and handed to both:
//
//   sessions (createSessionAuthority) · security (createSessionSecurityRuntime) · durable + memory quotas ·
//   one public delivery window · provePassword/factorProof/clearExpiredSetups of the same P2-B instance ·
//   ensureVault (A) / ensureProviderVault (B) over one vault storage (cloud-storage-composition.js, SQL only) · OAuth adapters · notifyRevoked.
//
// The routers are mounted with routerModule (account-modules-mount.js), each with its inventory of guards in order
// (inventario-C.md of A and B), before any app-wide parser or session resolver. The mail worker of B starts only after
// the Cloud listens and is stopped before PostgreSQL closes.

const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { createAccountEntryRoutes } = require('./account-entry-routes');
const { createAccountMfaRoutes } = require('./account-mfa-routes');
const { createAccountOAuthRoutes, proveAccountOAuthCookie } = require('./account-oauth-routes');
const { createAccountEmailRoutes } = require('./account-email-routes');
const { createAccountLifecycleRoutes } = require('./account-lifecycle');
const { startAccountMailWorker } = require('./account-mail-worker');
const { routerModule } = require('./account-modules-mount');
const { createSessionAuthority, requestSession } = require('./session-authority');
const { createSessionSecurityRuntime, clearBrowserCookies, isWebClient, parseCookies, requestHost: sessionRequestHost,
  SESSION_COOKIE, CSRF_COOKIE } =
  require('./session-security');
const { createDurableAuthAbuseControls, withTargetConcurrency } = require('./auth-durable-abuse-controls');
const { deadlineQuery } = require('./identity-transaction');
const { createAuthAbuseControls } = require('./auth-abuse-controls');
const { createPublicDeliveryWindow } = require('./identity-account-delivery');
const { entryAccountPayload } = require('./access-consumer-handlers');
const { pgText } = require('./identity-input');
const { formatManualCode } = require('./pending-signup-runtime');

const PUBLIC = 'IPd > IPm > A > S? > CSRF n/a';
const ENTRY = 'IPd > IPm > A > S! > CSRF';
const PARSED = 'JSON256 > B > Od > Om';

// Inventory of A (inventario-C.md de A, «Orden de cada fila»). Literal order per route.
const ENTRY_GUARDS = Object.freeze({
  'POST /auth/register': [PUBLIC, 'Web > Abierta', PARSED],
  'POST /auth/signup/verify': [`${PUBLIC} (continuation)`, 'Web', PARSED],
  'POST /auth/signup/resend': [`${PUBLIC} (continuation)`, 'Web', PARSED],
  'POST /auth/signup/status': [`${PUBLIC} (continuation)`, 'Web', PARSED],
  'POST /auth/login': [PUBLIC, 'Web', PARSED],
  'POST /auth/session': ['IPd > IPm > A > S! > CSRF exempt', 'Web', PARSED],
  'POST /auth/account': [ENTRY, PARSED],
  'POST /auth/lifecycle/status': [ENTRY, PARSED],
  'POST /auth/security/notifications': [ENTRY, PARSED],
  'POST /auth/sessions': [ENTRY, PARSED],
  'POST /auth/sessions/revoke': [ENTRY, 'JSON16 > B > Od > Om'],
  'POST /auth/sessions/revoke-all': [ENTRY, PARSED],
  'POST /auth/logout': [ENTRY, PARSED],
  'POST /telegram/disconnect': [ENTRY, PARSED],
  'POST /auth/password/change': [`${ENTRY} (reauth header)`, 'Web', PARSED],
  'POST /auth/password/reset/request': [PUBLIC, PARSED],
  'POST /auth/password/reset/complete': [PUBLIC, PARSED],
});

const B_SESSION = 'I > A > S! > CSRF > P256 > B > Q';
// Inventory of B (inventario-C.md de B, «Montaje y guardas»).
const MFA_GUARDS = Object.freeze({
  'POST /auth/mfa/setup': [B_SESSION],
  'POST /auth/mfa/enable': [B_SESSION],
  'POST /auth/mfa/disable': [B_SESSION],
  'POST /auth/mfa/recovery/regenerate': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
  'POST /auth/reauth': [B_SESSION],
});
const OAUTH_GUARDS = Object.freeze({
  'POST /auth/oauth/start': ['I > A+R+host+client > H > S? > CSRF > P256 > B > Q'],
  'GET /auth/oauth/:provider/callback': ['I > A host/provider/state/code/F (no session, CSRF, parser or body quota)'],
  'POST /auth/oauth/poll': ['I > A+host+client+F > H > S? > CSRF > P256 > B > Q'],
  'POST /auth/oauth/disconnect': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
});
const EMAIL_GUARDS = Object.freeze({
  'POST /auth/email/verification/request': ['I > A > S? > CSRF > P256 > B > Q'],
  'POST /auth/email/verification/confirm': ['I > A > P256 > B > Q (anonymous)'],
  'POST /auth/email/change': ['I > A > 409 retired'],
  'POST /auth/email/change/start': ['I > A+R > S! > CSRF > P16 > B > Q'],
  'POST /auth/email/change/resend': ['I > A > S! > CSRF > P16 > B > Q'],
  'POST /auth/email/change/confirm': ['I > A > S! > CSRF > P16 > B > Q'],
  'POST /auth/email/app-link': ['I > A > S! > CSRF > P256 > B > Q'],
});

// Inventory of U2 (inventario-U1.md §1): export and deletion with a recent permit, over P2-A/P9-B.
const LIFECYCLE_GUARDS = Object.freeze({
  'POST /auth/account/export': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
  'POST /auth/account/delete': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
});
// D8: an account deletion is immediate (retention 0, no recoverable tombstone); the TX of P2-A spends the permit, writes
// the notice and the tombstone, and revokes sessions and capabilities.
const ACCOUNT_RETENTION_DAYS = 0;

const PROVIDER_TIMEOUT_MS = 8000;

// Public signup policy (explicit configuration; the retired registration-hardening patch no longer decides it).
function publicRegistrationOpen(env) {
  return String(env?.BEATGALER_PUBLIC_REGISTRATION || '') === '1';
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function stop(message) {
  return Object.assign(new Error(`STOP: ${message}; refusing to start.`), { code: 'ACCOUNT_COMPOSITION_INVALID' });
}

// The public Web origin of the OAuth callback (BEATGALER_OAUTH_PUBLIC_BASE). Production requires an HTTPS origin; any
// other environment without one gets an origin no request can match, so every OAuth route fails closed.
function oauthOrigin(env, production) {
  const base = String(env.BEATGALER_OAUTH_PUBLIC_BASE || env.BEATGALER_PUBLIC_BASE || '').replace(/\/$/, '');
  try {
    const url = new URL(base);
    if (url.protocol === 'https:') return { origin: url.origin, base };
  } catch { /* falls through */ }
  if (production) throw stop('BEATGALER_OAUTH_PUBLIC_BASE must be an HTTPS origin');
  return { origin: 'https://oauth.invalid', base: 'https://oauth.invalid' };
}

function providerConfigs(env, base) {
  return {
    google: { clientId: String(env.GOOGLE_CLIENT_ID || ''), clientSecret: String(env.GOOGLE_CLIENT_SECRET || ''),
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
      identityUrl: 'https://openidconnect.googleapis.com/v1/userinfo', callbackUrl: `${base}/auth/oauth/google/callback` },
    x: { clientId: String(env.X_CLIENT_ID || ''), clientSecret: String(env.X_CLIENT_SECRET || ''),
      authUrl: 'https://x.com/i/oauth2/authorize', tokenUrl: 'https://api.x.com/2/oauth2/token',
      identityUrl: 'https://api.x.com/2/users/me?user.fields=name,username', callbackUrl: `${base}/auth/oauth/x/callback` },
  };
}

// Exchange of the provider code (PKCE for both) and read of its identity. The client secret never leaves this adapter;
// a provider error becomes a fixed code without its text.
function createProviderExchange(configs, fetchImpl = fetch) {
  return async function exchangeProvider({ provider, code, callbackUrl, pkceVerifier }) {
    const cfg = configs[provider];
    if (!cfg?.clientId) throw failure('OAUTH_CONFIG_REQUIRED');
    const form = { grant_type: 'authorization_code', code, redirect_uri: callbackUrl, client_id: cfg.clientId,
      code_verifier: pkceVerifier };
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (provider === 'google') form.client_secret = cfg.clientSecret;
    else if (cfg.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
    const tokenResponse = await fetchImpl(cfg.tokenUrl, { method: 'POST', headers, body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    const token = await tokenResponse.json().catch(() => null);
    if (!tokenResponse.ok || typeof token?.access_token !== 'string' || !token.access_token) throw failure('OAUTH_EXCHANGE_FAILED');
    const identityResponse = await fetchImpl(cfg.identityUrl, { headers: { Authorization: `Bearer ${token.access_token}` },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    const raw = await identityResponse.json().catch(() => null);
    if (!identityResponse.ok || !raw) throw failure('OAUTH_IDENTITY_FAILED');
    const seconds = Number(token.expires_in);
    return { raw, tokenExpiresAt: Number.isFinite(seconds) && seconds > 0 ? new Date(Date.now() + seconds * 1000) : null };
  };
}

// Mail of the worker (B) through SES. `null` keeps the worker to its cleanup only. The signup code travels in the outbox
// as its six digits and reaches the mail as in main, `NNN-NNN` (verify accepts both).
function sesSender(notifier) {
  if (typeof notifier !== 'function') return null;
  return async ({ id, kind, secret }, { signal }) => {
    const signup = kind === 'signup_verification';
    // `id` (fila de la bandeja) es estable entre reintentos: el proveedor lo usa como clave de idempotencia.
    const sending = notifier({ kind: signup ? 'email_verification' : kind, to: secret?.email,
      token: signup ? formatManualCode(secret?.manual_code) : secret?.token, idempotency_key: id }, { signal });
    await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(failure('SES_TIMEOUT'));
      signal?.addEventListener('abort', () => reject(failure('SES_TIMEOUT')), { once: true });
      sending.then(resolve, reject);
    });
  };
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
  sesNotifier = null, alert = () => {}, fetchImpl, requestHost = sessionRequestHost,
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

  // B: the common stages, composed from the same quota, session and security instances as A.
  const ipQuota = path => (req, res, next) => durable.ip(path, req, res, error => {
    if (error) return next(error);
    return memory.ip(path, req, res, next);
  });
  const bodyGuards = path => (req, res, next) => durable.target(path, req, res, error => {
    if (error) return next(error);
    return memory.target(path, req, res, next);
  });
  const clearSession = (req, res) => { if (isWebClient(req)) clearBrowserCookies(req, res); };
  const sessionGuard = mode => (req, res, next) => security.requestMiddleware(req, res, error => {
    if (error) return next(error);
    const session = requestSession(req);
    if (!session) {
      if (mode !== 'required') {
        req.accountActor = null;
        return next();
      }
      clearSession(req, res);
      return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'SESSION_INVALID' });
    }
    req.accountActor = Object.freeze({ userId: session.userId, sessionHash: session.innerHash,
      ...(session.record?.installation_id ? { installationId: String(session.record.installation_id) } : {}) });
    return next();
  });
  // The session resolver already checks CSRF after the session and before anything reads the body (§2.5).
  const csrfGuard = () => (_req, _res, next) => next();
  const parseJson = path => {
    const parse = express.json({ limit: path.startsWith('/auth/email/change/') ? '16kb' : '256kb' });
    return (req, res, next) => parse(req, res, error => {
      if (!error) return next();
      if (!(error.status >= 400 && error.status < 500)) return next(error);
      return error.status === 413 ? res.status(413).json({ error: 'Request body is too large.' })
        : res.status(400).json({ error: 'Malformed JSON body.' });
    });
  };
  const text = (field, max, read) => ({ read, decode: value => pgText(value, { field, max }) });
  const credentialFields = () => ({
    authorization: text('authorization', 512, req => req.headers.authorization ?? ''),
    clientHeader: text('client', 64, req => req.headers['x-beatgaler-client'] ?? ''),
    csrfHeader: text('csrf', 512, req => req.headers['x-beatgaler-csrf'] ?? ''),
    installationHeader: text('installationId', 2000, req => {
      const value = req.headers['x-beatgaler-installation-id'] ?? '';
      return typeof value === 'string' ? value.trim() : value;
    }),
    sessionCookie: text('sessionCookie', 512, req => parseCookies(req)[SESSION_COOKIE] ?? ''),
    csrfCookie: text('csrfCookie', 512, req => parseCookies(req)[CSRF_COOKIE] ?? ''),
  });
  const common = { express, ipQuota, sessionGuard, csrfGuard, parseJson, bodyGuards, credentialFields, clearSession,
    accounts, notifyRevoked: userId => sessions.notifyRevoked(userId) };

  const { origin, base } = oauthOrigin(env, production);
  const configs = providerConfigs(env, base);
  const getProviderConfig = provider => {
    const cfg = configs[provider];
    if (!cfg?.clientId) throw failure('OAUTH_CONFIG_REQUIRED');
    return { clientId: cfg.clientId, authUrl: cfg.authUrl, callbackUrl: cfg.callbackUrl };
  };
  // The Web hosts that start and collect flows (BEATGALER_ALLOWED_ORIGINS, HTTPS only); the callback returns to them.
  const webOrigins = [...new Set(String(env.BEATGALER_ALLOWED_ORIGINS || '').split(',').map(value => {
    try {
      const url = new URL(value.trim());
      return url.protocol === 'https:' ? url.origin : '';
    } catch { return ''; }
  }).filter(Boolean))];
  const oauth = {
    oauthFlows, webOrigin: origin, webOrigins, requestHost, epoch, getProviderConfig,
    exchangeProvider: createProviderExchange(configs, fetchImpl),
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
    // D8: permit and admission of the verified flow in one transaction of P9-B (identity-accounts.completeProviderReauth).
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
    sessions, security, modules, ensureVault, deliveryConfigured, proveOAuthCookie: proveAccountOAuthCookie,
    // After listen (writes admitted); idempotent.
    startWorker() {
      worker ??= startAccountMailWorker({ accounts, send: sesSender(sesNotifier), clearExpiredSetups, alert });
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

module.exports = { ENTRY_GUARDS, MFA_GUARDS, OAUTH_GUARDS, EMAIL_GUARDS, LIFECYCLE_GUARDS, ACCOUNT_RETENTION_DAYS, createAccountComposition, createProviderExchange, withinBudget,
  publicRegistrationOpen, sesSender };
