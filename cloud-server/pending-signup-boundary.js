'use strict';

function statusForError(error) {
  const code = String(error?.code || '');
  if (code === 'SIGNUP_RESEND_COOLDOWN' || code === 'SIGNUP_RESEND_LIMIT' || code === 'SIGNUP_CHALLENGE_LOCKED') return 429;
  if (code === 'EMAIL_INVALID' || code === 'USERNAME_BASE_INVALID' || code === 'PASSWORD_POLICY'
    || code === 'SIGNUP_CONTINUATION_INVALID' || code === 'SIGNUP_CHALLENGE_INVALID' || code === 'SIGNUP_CODE_FORMAT_INVALID'
    || code === 'SIGNUP_CHALLENGE_EXPIRED' || code === 'SIGNUP_NOT_ACTIVE' || code === 'SIGNUP_RESEND_NOT_ALLOWED'
    || code === 'INSTALLATION_REQUIRED' || code === 'INSTALLATION_ID_INVALID' || code === 'INSTALLATION_INVALID') return 400;
  if (code === 'INSTALLATION_CONFLICT' || code === 'INSTALLATION_CLAIM_BUSY'
    || code === 'ACCOUNT_ACTIVATION_PENDING' || code === 'SIGNUP_ACTIVATION_PENDING' || code === 'SIGNUP_NOT_VERIFIED'
    || code === 'EMAIL_CONFLICT_DURING_ACTIVATION' || code === 'AUTH_BRIDGE_EMAIL_CONFLICT') return 409;
  if (code === 'SIGNUP_EXPIRED') return 410;
  return 503;
}

function setRetryAfter(res, error) {
  if (Number(error?.retryAfterMs) > 0) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(Number(error.retryAfterMs) / 1000))));
}

function publicError(error) {
  const code = String(error?.code || 'SIGNUP_UNAVAILABLE');
  const safeMessages = new Map([
    ['EMAIL_INVALID', 'Enter a valid email address.'],
    ['USERNAME_BASE_INVALID', 'Username must be 3-20 lowercase letters, digits, dots or underscores.'],
    ['PASSWORD_POLICY', 'Password must be between 8 and 200 characters.'],
    ['SIGNUP_CONTINUATION_INVALID', 'This signup session is no longer valid. Start again.'],
    ['SIGNUP_CHALLENGE_INVALID', 'That verification code is not valid.'],
    ['SIGNUP_CODE_FORMAT_INVALID', 'Enter the six-digit code from the newest email. Refresh this page if it is already filled in.'],
    ['SIGNUP_CHALLENGE_EXPIRED', 'That verification challenge expired. Request a new code.'],
    ['SIGNUP_CHALLENGE_LOCKED', 'Too many verification attempts. Request a new code later.'],
    ['SIGNUP_RESEND_COOLDOWN', 'Please wait before requesting another verification email.'],
    ['SIGNUP_RESEND_LIMIT', 'Verification email limit reached. Try again later.'],
    ['SIGNUP_RESEND_NOT_ALLOWED', 'A verification email cannot be resent in the current signup state.'],
    ['SIGNUP_EXPIRED', 'This signup expired. Start again.'],
    ['SIGNUP_NOT_ACTIVE', 'This signup is no longer active.'],
    ['INSTALLATION_REQUIRED', 'A BeatGaler installation id is required to finish signup.'],
    ['INSTALLATION_INVALID', 'installationId is invalid.'],
    ['INSTALLATION_CONFLICT', 'This BeatGaler installation already belongs to another account.'],
    ['INSTALLATION_CLAIM_BUSY', 'This BeatGaler installation is already being claimed. Try again.'],
    ['ACCOUNT_ACTIVATION_PENDING', 'Account setup is still being completed.'],
    ['SIGNUP_ACTIVATION_PENDING', 'Account setup is still being completed.'],
  ]);
  return { error: safeMessages.get(code) || 'Account creation is temporarily unavailable.',
    code: safeMessages.has(code) ? code : 'SIGNUP_UNAVAILABLE' };
}

module.exports = { statusForError, publicError, setRetryAfter };
