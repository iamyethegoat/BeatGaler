'use strict';

const express = require('express');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { normalizeEmail, sha256String, validEmailAsProvided } = require('./auth-helpers');
const { sessionClientName } = require('./session-client-name');
const { createAccountRouteGuards } = require('./account-request-adapter');
const { actorFromRequest, requestSession } = require('./session-authority');
const { parseCookies, SESSION_COOKIE, CSRF_COOKIE, clearBrowserCookies, isWebClient } = require('./session-security');
const boundaries = require('./pending-signup-boundary');
const { createPendingSignupService } = require('./pending-signup-service');
const { createSignupActivationCoordinator } = require('./signup-activation-coordinator');
const { createPublicDeliveryWindow } = require('./identity-account-delivery');
const { hashPassword, PASSWORD_HASH_ALGORITHM, verifyPasswordCredential } = require('./password-kdf');
const { entryAccountPayload } = require('./access-consumer-handlers');
const { pgText } = require('./identity-input');
const { MAX_NEW_INSTALLATION_ID_LENGTH } = require('./postgres-storable');

const signupAccepted = Object.freeze({ ok: true, signup_pending: true, status: 'CHECK_EMAIL',
  message: 'If this address can be used, verification instructions will be sent.' });
// Contrato público de main (R2, login solo por email): el 401 no distingue la causa y un identificador que no es email
// responde igual con EMAIL_LOGIN_REQUIRED, sin consultar la cuenta.
const loginDenied = Object.freeze({ error: 'Invalid email or password.' });
const emailLoginRequired = Object.freeze({ ...loginDenied, code: 'EMAIL_LOGIN_REQUIRED' });
const resetInvalid = Object.freeze({ error: 'Reset code is invalid or expired. Check the email and the code, or request a new code.',
  code: 'PASSWORD_RESET_INVALID' });
const resetPolicy = Object.freeze({ error: 'New password must be 8-200 characters.', code: 'PASSWORD_RESET_INVALID_PASSWORD' });
const reauthRequired = Object.freeze({
  error: 'Recent reauthentication is required before adding or replacing this credential.', code: 'REAUTH_REQUIRED',
});
const webClientRequired = Object.freeze({ error: 'Use BeatGaler on the web.', code: 'WEB_CLIENT_REQUIRED' });

// Owner's decisions (2026-12-01/02): there is no Desktop app. Only the Web, by its header, signs in, restores or renews
// a session, or starts or finishes a signup; a cookie alone is not enough. This retires Desktop; it is not access
// control (any client can send the header). The Web always sends it (AccountGate.tsx, authRequest).
function requireWebHeader(req, res, next) {
  if (String(req?.headers?.['x-beatgaler-client'] || '').trim().toLowerCase() === 'web') return next();
  return res.status(403).json(webClientRequired);
}

function invalid(field) {
  throw Object.assign(new TypeError('Invalid identity input.'), { code: 'IDENTITY_INPUT_INVALID', field });
}

function text(field, max, value) {
  return pgText(value, { field, max });
}

const field = (name, max, read, decode = value => value) => ({
  read, decode(value) { return decode(text(name, max, value)); },
});
const body = (name, max, read = value => value[name], decode) => field(name, max, req => read(req.body ?? {}), decode);
const header = (name, max) => field(name, max, req => req.headers[name] ?? '');
const cookie = name => field(name, 512, req => parseCookies(req)[name] ?? '');
const password = (name, min = 0) => body(name, 200, b => b[name] ?? '', value => {
  if (value.length < min) invalid(name);
  return value;
});
const email = body('email', 254, b => b.email ?? b.identifier, value => {
  const canonical = normalizeEmail(value);
  if (!validEmailAsProvided(canonical)) invalid('email');
  return canonical;
});
const installation = max => ({
  read: req => req.body?.beatgalerUserId ?? req.body?.installationId ?? req.body?.installation_id,
  decode: value => value == null ? null : text('installationId', max, typeof value === 'string' ? value.trim() : value),
});
const adoptFlag = { read: req => req.body?.adoptInstallation === true, decode: value => value };
const early = {
  authorization: header('authorization', 512),
  client: header('x-beatgaler-client', 64),
  csrfHeader: header('x-beatgaler-csrf', 512),
  installationHeader: field('installationId', 2000, req => {
    const value = req.headers['x-beatgaler-installation-id'] ?? '';
    return typeof value === 'string' ? value.trim() : value;
  }),
  sessionCookie: cookie(SESSION_COOKIE),
  csrfCookie: cookie(CSRF_COOKIE),
};
const continuation = {
  signupId: field('signupId', 256, req => boundaries.signupCookie(req)?.signupId ?? '', value => value || invalid('signupId')),
  continuation: field('continuation', 256, req => boundaries.signupCookie(req)?.continuationSecret ?? '',
    value => value || invalid('continuation')),
};
const registrationBody = {
  email,
  usernameBase: body('usernameBase', 20, b => b.username_base ?? b.usernameBase ?? b.username, value => {
    const base = value.trim().toLowerCase();
    return /^[a-z0-9._]{3,20}$/.test(base) ? base : invalid('usernameBase');
  }),
  password: password('password', 8),
  installationId: installation(MAX_NEW_INSTALLATION_ID_LENGTH),
};

function signupError(res, error) {
  boundaries.setRetryAfter(res, error);
  return res.status(boundaries.statusForError(error)).json(boundaries.publicError(error));
}

function rejectInput(path, res, error) {
  const { field: invalidField } = error;
  if (path === '/auth/password/reset/complete') return res.status(400).json(invalidField === 'newPassword' ? resetPolicy : resetInvalid);
  if (path === '/auth/password/change' && invalidField === 'newPassword') {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  if (path === '/auth/register') {
    const code = { email: 'EMAIL_INVALID', usernameBase: 'USERNAME_BASE_INVALID', password: 'PASSWORD_POLICY',
      installationId: 'INSTALLATION_INVALID' }[invalidField];
    if (code) return signupError(res, { code });
  }
  if (path === '/auth/login' && invalidField === 'email') return res.status(401).json(emailLoginRequired);
  if (path.startsWith('/auth/signup/')) return signupError(res, {
    code: invalidField === 'challenge' ? 'SIGNUP_CODE_FORMAT_INVALID' : 'SIGNUP_CONTINUATION_INVALID',
  });
  if (invalidField === 'email') return res.status(400).json({ error: 'Enter a valid email address.', code: 'EMAIL_INVALID' });
  return res.status(400).json({ error: 'Invalid authentication request.' });
}

function bodyError(path, res, status) {
  if (path.startsWith('/auth/signup/')) return res.status(status).json({
    code: 'SIGNUP_BODY_INVALID', error: 'Signup request body is invalid.',
  });
  return res.status(status).json({ error: status === 413 ? 'Request body is too large.' : 'Malformed JSON body.' });
}

async function preparePassword(value, derive) {
  const salt = randomBytes(16).toString('hex');
  return { hash: await derive(value, salt), salt, algorithm: PASSWORD_HASH_ALGORITHM };
}

function createAccountEntryRoutes({ sessions, security, durable, memory, ensureVault, provePassword, resolveUserPlan,
  registrationOpen, deliveryConfigured, retentionConfigured = false, alert = () => {}, derivePassword = hashPassword,
  deliveryWindow = createPublicDeliveryWindow({ now: performance.now.bind(performance), delay, deliveryConfigured, alert }),
}) {
  const accounts = sessions.accounts;
  const router = express.Router();
  const guard = createAccountRouteGuards({ json: express.json, security, durable, memory });
  const signup = createPendingSignupService({ sessions, activate: createSignupActivationCoordinator({ sessions, ensureVault }) });

  function add(path, options, handler) {
    router.post(path, ...guard({
      path,
      ...options,
      early: { ...early, ...options.early },
      reject: (_req, res, error) => rejectInput(path, res, error),
      bodyError: (_req, res, status) => bodyError(path, res, status),
      handler: (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        return handler(req, res);
      },
    }));
  }

  const web = { beforeBody: [requireWebHeader] };
  const publicWeb = { ...web, session: 'optional' };
  function registrationGate(req, res, next) {
    if (registrationOpen()) return next();
    return res.status(503).json({ error: 'Public registration is temporarily unavailable.', code: 'PUBLIC_REGISTRATION_CLOSED' });
  }

  async function renderSession(req, res, userId, token, { details, extra } = {}) {
    function ended() {
      if (!details) return security.respondAuthorityError(req, res, { code: 'SESSION_INVALID' });
      boundaries.clearSignupCookie(res);
      return res.json({ ...details, session_required: true });
    }
    const hash = sha256String(token);
    let profile;
    try { profile = await accounts.profile({ userId, sessionHash: hash }); }
    catch (error) {
      if (error?.code === 'SESSION_INVALID') return ended();
      throw error;
    }
    const payload = await entryAccountPayload(profile, resolveUserPlan, { deliveryConfigured, retentionConfigured });
    const record = await sessions.resolve(hash);
    if (record?.user_id !== userId) return ended();
    if (res.destroyed) return;
    if (details) boundaries.clearSignupCookie(res);
    return security.sendSession(req, res, details ? { ...details, ...payload, account: payload } : { ...payload, ...extra }, token);
  }

  add('/auth/register', { ...publicWeb, beforeBody: [requireWebHeader, registrationGate], body: registrationBody }, async (req, res) => {
    try {
      const { email: address, usernameBase, password: secret, installationId } = req.accountInput;
      const result = await signup.register({ email: address, usernameBase, password: secret, installationId,
        mailAllowed: deliveryConfigured && !req.beatgalerEmailQuotaUsedUp });
      if (!result.created) return res.status(202).json(signupAccepted);
      boundaries.setSignupCookie(res, result);
      return res.status(202).json({ ok: true, signup_pending: true, signup_id: result.signup_id,
        status: result.status, expires_at: result.expires_at, challenge_expires_at: result.challenge_expires_at });
    } catch (error) {
      return signupError(res, error);
    }
  });

  for (const [name, handler] of [['verify', signup.verify], ['resend', signup.resend], ['status', signup.status]]) {
    add('/auth/signup/' + name, {
      ...publicWeb,
      early: continuation,
      body: name === 'verify' ? { challenge: body('challenge', 256, b => b.code ?? b.challenge) } : {},
    }, async (req, res) => {
      try {
        const { signupId, continuation: secret, challenge } = req.accountInput;
        const { session, ...result } = await handler({ signupId, continuation: secret, challenge,
          mailAllowed: deliveryConfigured && !req.beatgalerEmailQuotaUsedUp });
        const active = result.status === 'ACTIVE';
        const details = { ok: true, signup_pending: !active, ...result };
        if (session) return await renderSession(req, res, result.user_id, session.token, { details });
        if (active) boundaries.clearSignupCookie(res);
        return res.status(name === 'status' || active ? 200 : 202).json(details);
      } catch (error) {
        return signupError(res, error);
      }
    });
  }

  add('/auth/login', { ...publicWeb, body: { email, password: password('password'),
    mfaCode: body('mfaCode', 256, b => b.mfaCode ?? b.recoveryCode ?? ''), installationId: installation(2000) } },
  async (req, res) => {
    const { email: address, password: secret, mfaCode, installationId: bodyInstallation, installationHeader } = req.accountInput;
    const installationId = bodyInstallation || installationHeader;
    try {
      const gate = await accounts.signupGate(address);
      if (gate.blocked) return res.status(409).json({ error: 'Account activation is still finishing. Try again shortly.',
        code: 'ACCOUNT_ACTIVATION_PENDING', activation_status: gate.status });
      const candidate = await accounts.loginCandidate(address);
      if (!candidate) return res.status(401).json(loginDenied);
      let proof;
      try { proof = await provePassword(candidate, secret, mfaCode); }
      catch (error) {
        if (error?.code === 'MFA_INVALID') return res.status(401).json({ error: 'MFA code required or invalid.', mfa_required: true });
        throw error;
      }
      if (!installationId) return res.status(400).json({ error: 'beatgalerUserId is required.' });
      const { userId, generation } = proof;
      const vault = await ensureVault({ userId, admission: { kind: 'account', proof: { generation } } });
      if (!vault) return res.status(503).json({ error: 'Private cloud storage is not ready.' });
      if (res.destroyed) return;
      const token = await sessions.issue({ userId, proof, installationId, clientKind: 'web' });
      return await renderSession(req, res, userId, token);
    } catch (error) {
      if (['ACCOUNT_PROOF_STALE', 'IDENTITY_PROOF_INVALID', 'IDENTITY_CREDENTIALS_INVALID'].includes(error?.code)) {
        return res.status(401).json(loginDenied);
      }
      if (error?.code === 'MFA_INVALID') return res.status(401).json({ error: 'MFA code required or invalid.', mfa_required: true });
      return security.respondAuthorityError(req, res, error);
    }
  });

  add('/auth/session', { ...web, body: { installationId: installation(2000), adoptInstallation: adoptFlag } }, async (req, res) => {
    const actor = actorFromRequest(req);
    const { installationId: sent, installationHeader, adoptInstallation } = req.accountInput;
    // A browser that lost its local storage lost its installation id too: it takes back the installation its session
    // holds, while the account still owns it, instead of adding a new one to the account at each loss.
    const { installation_id: held, installation_linked_at: heldLinkedAt } = requestSession(req).record;
    const installationId = (adoptInstallation && heldLinkedAt && held) || sent || installationHeader;
    if (!installationId) return res.status(400).json({ error: 'beatgalerUserId is required.' });
    try {
      const vault = await ensureVault({ userId: actor.userId, admission: { kind: 'account', proof: { sessionHash: actor.sessionHash } } });
      if (!vault) return res.status(503).json({ error: 'Private cloud storage is not ready.' });
      if (res.destroyed) return;
      // The link also renews the session while it is used (identity-accounts.js, sessions.link).
      await sessions.link({ actor, installationId, clientName: sessionClientName(req.get('user-agent')) });
      return await renderSession(req, res, actor.userId, requestSession(req).presentedToken,
        { extra: { installation_id: installationId } });
    } catch (error) {
      return security.respondAuthorityError(req, res, error);
    }
  });

  add('/auth/account', {}, async (req, res) => {
    try {
      const profile = await accounts.profile(actorFromRequest(req));
      const payload = await entryAccountPayload(profile, resolveUserPlan, { deliveryConfigured, retentionConfigured });
      return res.json(isWebClient(req) ? payload : { ...payload, token: requestSession(req).presentedToken });
    } catch (error) { return security.respondAuthorityError(req, res, error); }
  });
  add('/auth/lifecycle/status', {}, async (req, res) => {
    try {
      const { status } = await accounts.profile(actorFromRequest(req));
      return res.json({ ok: true, ...status, email_delivery_configured: deliveryConfigured,
        retention_policy_configured: retentionConfigured });
    } catch (error) { return security.respondAuthorityError(req, res, error); }
  });
  add('/auth/security/notifications', {}, async (req, res) => {
    try { return res.json({ ok: true, notifications: await accounts.notices(actorFromRequest(req)) }); }
    catch (error) { return security.respondAuthorityError(req, res, error); }
  });
  add('/auth/sessions', {}, security.listSessions);
  add('/auth/sessions/revoke', { limit: '16kb', body: {
    sessionId: body('sessionId', 64, b => b.session_id ?? b.sessionId ?? '', value => value.trim()),
  } }, security.revokeOne);
  add('/auth/sessions/revoke-all', {}, security.revokeAll);

  add('/auth/logout', { body: { installationId: installation(2000) } }, async (req, res) => {
    const actor = actorFromRequest(req);
    try {
      await sessions.revoke({ actor, target: actor.sessionHash, installationId: req.accountInput.installationId || null });
      if (isWebClient(req)) clearBrowserCookies(req, res);
      return res.json({ ok: true });
    } catch (error) { return security.respondAuthorityError(req, res, error); }
  });

  add('/telegram/disconnect', { body: { installationId: installation(2000) } }, async (req, res) => {
    const actor = actorFromRequest(req);
    const installationId = req.accountInput.installationId || req.accountInput.installationHeader;
    if (!installationId) return res.status(400).json({ error: 'beatgalerUserId is required.' });
    try {
      // E5: 403 when the installation is no longer this account's (main: authenticatedInstallation).
      if (await sessions.unlink({ actor, installationId }) === false) {
        return res.status(403).json({ error: 'This installation is not authorized for the signed-in account.' });
      }
      return res.json({ ok: true });
    } catch (error) {
      // Same refusal as /events/ticket for a session whose installation another account now holds.
      if (error?.code === 'INSTALLATION_CONFLICT' || error?.code === 'INSTALLATION_NOT_AUTHORIZED') {
        return res.status(403).json({ error: 'This installation is not authorized for the signed-in account.' });
      }
      return security.respondAuthorityError(req, res, error);
    }
  });

  add('/auth/password/change', { ...web, early: { reauthToken: header('x-beatgaler-reauth', 512) }, body: {
    currentPassword: password('currentPassword'), newPassword: password('newPassword', 8),
    bodyReauthToken: body('bodyReauthToken', 512, b => b.reauthToken ?? ''),
  } }, async (req, res) => {
    const actor = actorFromRequest(req);
    try {
      const { user } = await accounts.profile(actor);
      const { currentPassword, newPassword, reauthToken, bodyReauthToken } = req.accountInput;
      let proof;
      const address = normalizeEmail(user.email);
      if (user.hasPassword) {
        const candidate = await accounts.loginCandidate(address);
        if (candidate?.userId !== actor.userId || !await verifyPasswordCredential(currentPassword, {
          passwordHash: candidate.hash, passwordSalt: candidate.salt, passwordHashAlgorithm: candidate.algorithm,
        }, derivePassword)) return res.status(401).json({ error: 'Current password is incorrect.' });
        proof = { kind: 'password', userId: actor.userId, generation: candidate.generation };
      }
      const replacement = await preparePassword(newPassword, derivePassword);
      const token = randomBytes(32).toString('base64url');
      try {
        const permit = bodyReauthToken || reauthToken;
        const result = await accounts.changePassword({ actor: { ...actor, permitHash: permit ? sha256String(permit) : null },
          proof, email: address, password: replacement, replacementHash: sha256String(token) });
        const live = await sessions.resolve(sha256String(token));
        if (live?.user_id !== actor.userId) return security.respondAuthorityError(req, res, { code: 'SESSION_INVALID' });
        if (res.destroyed) return;
        return security.sendSession(req, res, { ok: true, session_rotated: true }, token);
      } finally { sessions.notifyRevoked(actor.userId); }
    } catch (error) {
      if (error?.code === 'ACCOUNT_PROOF_STALE') return res.status(401).json({ error: 'Current password is incorrect.' });
      if (['REAUTH_REQUIRED', 'REAUTH_SCOPE_DENIED'].includes(error?.code)) return res.status(401).json(reauthRequired);
      if (error?.code === 'PASSWORD_VERIFIED_EMAIL_REQUIRED') return res.status(409).json({
        error: 'Verify your email before changing your password.', code: 'PASSWORD_VERIFIED_EMAIL_REQUIRED',
      });
      return security.respondAuthorityError(req, res, error);
    }
  });

  add('/auth/password/reset/request', { session: 'optional', body: { email } }, async (req, res) => {
    const { email: address } = req.accountInput;
    const mailAllowed = !req.beatgalerEmailQuotaUsedUp;
    const result = await deliveryWindow('password_reset', ({ remainingMs }) => {
      const timeoutMs = Math.floor(remainingMs());
      if (mailAllowed && timeoutMs > 0) return accounts.requestReset({ email: address, timeoutMs });
    });
    return res.status(result.status).json(result.body);
  });

  // E2: the short code (NNN-NNN) is bound to the account, so the form sends the email with it; `token` is the old name.
  add('/auth/password/reset/complete', { session: 'optional', body: {
    email, token: body('code', 64, b => b.code ?? b.token ?? ''), newPassword: password('newPassword', 8),
  } }, async (req, res) => {
    const { email: address, token, newPassword } = req.accountInput;
    if (!token) return res.status(400).json(resetInvalid);
    // The port checks the token before the KDF runs and names its owner; only that user's streams are revalidated, and
    // only when the command committed or may have (an unknown COMMIT acknowledgement).
    let owner = null;
    try {
      await accounts.resetPassword({ email: address, token, password: async ({ userId }) => {
        owner = userId;
        return preparePassword(newPassword, derivePassword);
      } });
      if (owner !== null) sessions.notifyRevoked(owner);
      return res.json({ ok: true, sessions_revoked: true });
    } catch (error) {
      if (owner !== null && error?.code === 'IDENTITY_COMMIT_INDETERMINATE') sessions.notifyRevoked(owner);
      if (error?.code === 'ACCOUNT_TOKEN_INVALID') return res.status(400).json(resetInvalid);
      return security.respondAuthorityError(req, res, error);
    }
  });

  return router;
}

module.exports = { createAccountEntryRoutes };
