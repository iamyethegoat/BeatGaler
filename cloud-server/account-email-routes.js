'use strict';

const { randomBytes } = require('node:crypto');
const { validEmailAsProvided } = require('./auth-helpers');
const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('./password-kdf');
const { addRoute, actorWithPermit, failure, permitBody, permitHeader, recentReauth,
  sendError, textInput,
} = require('./account-sensitive-http');

const invalidEmail = [400, 'EMAIL_INVALID', 'Enter a valid email address.'];
const invalidVerification = [400, 'EMAIL_VERIFICATION_INVALID', 'Verification link is invalid or expired.'];
const invalidChange = [400, 'EMAIL_CHANGE_INVALID', 'Email-change code is invalid or expired.'];
const passwordPolicy = [400, 'PASSWORD_POLICY', 'Password must be 8-200 characters.'];
const noDelivery = [503, 'EMAIL_CHANGE_DELIVERY_UNAVAILABLE', 'Email delivery is temporarily unavailable.'];
const noAppLink = [503, 'APP_LINK_UNAVAILABLE', 'The email could not be sent. Try again later.'];
const emailConflict = [409, 'EMAIL_CHANGE_CONFLICT', 'That email is already attached to another BeatGaler account.'];
const changeErrors = {
  EMAIL_CHANGE_DELIVERY_UNAVAILABLE: noDelivery, REAUTH_REQUIRED: recentReauth,
  REAUTH_SCOPE_DENIED: [401, 'REAUTH_SCOPE_DENIED', 'Recent reauthentication belongs to a different session.'],
  EMAIL_CHANGE_PROVIDER_REAUTH_REQUIRED: [400, 'EMAIL_CHANGE_PROVIDER_REAUTH_REQUIRED', 'Confirm with a connected provider before adding a sign-in email.'],
  EMAIL_CHANGE_SAME_EMAIL: [400, 'EMAIL_CHANGE_SAME_EMAIL', 'The new email must be different from the current email.'],
  EMAIL_CHANGE_CONFLICT: emailConflict, IDENTITY_CONFLICT: emailConflict,
  EMAIL_CHANGE_PASSWORD_REQUIRED: [400, 'EMAIL_CHANGE_PASSWORD_REQUIRED', 'Create a password to finish adding your email.'],
  EMAIL_CHANGE_NOT_PENDING: [400, 'EMAIL_CHANGE_NOT_PENDING', 'No email change is waiting for confirmation.'],
  EMAIL_CHANGE_EXPIRED: [400, 'EMAIL_CHANGE_EXPIRED', 'This email-change request expired. Start again.'],
  EMAIL_CHANGE_INVALID: invalidChange,
  EMAIL_CHANGE_LOCKED: [400, 'EMAIL_CHANGE_LOCKED', 'Too many invalid email-change attempts. Start again.'],
  EMAIL_CHANGE_STALE: [409, 'EMAIL_CHANGE_STALE', 'The account email changed while this request was pending. Start again.'],
  EMAIL_CHANGE_RESEND_COOLDOWN: [429, 'EMAIL_CHANGE_RESEND_COOLDOWN', 'Wait before requesting another confirmation message.'],
  EMAIL_CHANGE_RESEND_LIMIT: [429, 'EMAIL_CHANGE_RESEND_LIMIT', 'Confirmation message limit reached. Start again later.'],
};

const appLinkErrors = {
  APP_LINK_EMAIL_REQUIRED: [409, 'APP_LINK_EMAIL_REQUIRED', 'This account has no confirmed email.'],
  APP_LINK_UNAVAILABLE: noAppLink,
};

function emailInput(optional) {
  return textInput(req => req.body?.email, 'email', 254, { optional, normalize(value) {
    const email = value.trim().toLowerCase();
    if (!validEmailAsProvided(email)) throw failure('IDENTITY_INPUT_INVALID');
    return email;
  } });
}

function createAccountEmailRoutes(deps) {
  const { express, accounts, deliveryConfigured, publicDelivery, requestVerificationWithinBudget,
    notifyRevoked, clearSession, sendMail = null, derivePassword = hashPassword } = deps;
  const router = express.Router();
  const route = (path, spec, handler) => addRoute(router, deps, { path, ...spec }, handler);
  const token = textInput(req => req.body?.token, 'token', 512, { optional: true });

  route('/auth/email/verification/request', { session: 'optional', body: { email: emailInput(true) }, invalid: invalidEmail },
    async (req, res) => {
      const { email } = req.accountInput;
      const actor = req.accountActor;
      if (!actor && email === undefined) return sendError(res, invalidEmail);
      const result = await publicDelivery('email_verification', ({ remainingMs }) =>
        requestVerificationWithinBudget({ actor, email, remainingMs }));
      return res.status(result.status).json(result.body);
    });
  const verify = async (req, res) => {
    try {
      await accounts.verifyEmail({ token: req.accountInput.token ?? '' });
      return res.json({ ok: true, verified: true });
    } catch (error) {
      if (error?.code === 'ACCOUNT_TOKEN_INVALID') return sendError(res, invalidVerification);
      return sendError(res, [503, 'EMAIL_VERIFICATION_RETRY', 'Account verification could not be completed. Retry.']);
    }
  };
  route('/auth/email/verification/confirm', { body: { token }, invalid: invalidVerification }, verify);
  route('/auth/email/change', { parseBody: false }, (_req, res) => sendError(res, [409, 'EMAIL_CHANGE_STAGED_REQUIRED',
    'Email changes require confirmation of the new address. Use the staged email-change flow.']));
  route('/auth/email/change/start', { session: 'required', early: { permitHeader },
    body: { email: emailInput(false), reauthToken: permitBody }, invalid: invalidEmail, errors: changeErrors,
  }, async (req, res) => {
    if (!deliveryConfigured) return sendError(res, noDelivery);
    return res.status(202).json(await accounts.startEmailChange({
      actor: actorWithPermit(req), newEmail: req.accountInput.email,
    }));
  });
  route('/auth/email/change/resend', { session: 'required', errors: changeErrors },
    async (req, res) => {
      if (!deliveryConfigured) return sendError(res, noDelivery);
      return res.status(202).json(await accounts.resendEmailChange({ actor: req.accountActor }));
    });
  route('/auth/email/change/confirm', { session: 'required', errors: changeErrors, invalid: invalidChange,
    body: { token, code: textInput(req => req.body?.code, 'code', 512, { optional: true }),
      password: textInput(req => req.body?.password, 'password', 200, { optional: true }) },
  }, async (req, res) => {
    const actor = req.accountActor;
    const { token: input, code, password: first } = req.accountInput;
    // The first password of an account that had none (provider sign-in): used only by such an account.
    if (first !== undefined && first.length < 8) return sendError(res, passwordPolicy);
    let password = null;
    if (first !== undefined) {
      const salt = randomBytes(16).toString('hex');
      password = { hash: await derivePassword(first, salt), salt, algorithm: PASSWORD_HASH_ALGORITHM };
    }
    let result;
    try {
      result = await accounts.confirmEmailChange({ actor, token: input || code || '', password });
    } catch (error) {
      if (error?.code === 'IDENTITY_COMMIT_INDETERMINATE') notifyRevoked(actor.userId);
      throw error;
    }
    clearSession(req, res);
    notifyRevoked(actor.userId);
    return res.json(result);
  });
  // «Email me the link» (a phone's Gallery): the app's address, only to the account's own confirmed email. Nothing in the
  // request says who it goes to or what it says. Sent here, not through the outbox: a failure is told, never retried later.
  route('/auth/email/app-link', { session: 'required', errors: appLinkErrors }, async (req, res) => {
    if (typeof sendMail !== 'function') throw failure('APP_LINK_UNAVAILABLE');
    const { user, status } = await accounts.profile(req.accountActor);
    if (!user.email || !status.email_verified) throw failure('APP_LINK_EMAIL_REQUIRED');
    try { await sendMail({ kind: 'app_link', to: user.email }); } catch { throw failure('APP_LINK_UNAVAILABLE'); }
    return res.json({ ok: true });
  });
  return router;
}

module.exports = { createAccountEmailRoutes };
