'use strict';

// The guards of every account route, in their literal order. account-modules-mount.js refuses to mount a router whose
// routes are not exactly these. IPd/IPm: address quota (durable, memory) · I: both · A: credential fields · R: recent permit ·
// S?/S!: optional or required session · H: Web host · F: flow cookie · JSON/P + size: bounded parser · B: body fields ·
// Od/Om: target quota (durable, memory) · Q: both.

const PUBLIC = 'IPd > IPm > A > S? > CSRF n/a';
const ENTRY = 'IPd > IPm > A > S! > CSRF';
const PARSED = 'JSON256 > B > Od > Om';

// Entry: signup, login, session, password and reset.
const ENTRY_GUARDS = Object.freeze({
  'POST /auth/register': [PUBLIC, 'Web > Abierta', PARSED],
  'POST /auth/signup/verify': [`${PUBLIC} (continuation)`, 'Web', PARSED],
  'POST /auth/signup/resend': [`${PUBLIC} (continuation)`, 'Web', PARSED],
  'POST /auth/signup/status': [`${PUBLIC} (continuation)`, 'Web', PARSED],
  'POST /auth/login': [PUBLIC, 'Web', PARSED],
  'POST /auth/session': ['IPd > IPm > A > S! > CSRF exempt', 'Web', PARSED],
  'POST /auth/account': [ENTRY, PARSED],
  'POST /auth/sessions': [ENTRY, PARSED],
  'POST /auth/sessions/revoke': [ENTRY, 'JSON16 > B > Od > Om'],
  'POST /auth/sessions/revoke-all': [ENTRY, PARSED],
  'POST /auth/logout': [ENTRY, PARSED],
  'POST /auth/password/change': [`${ENTRY} (reauth header)`, 'Web', PARSED],
  'POST /auth/password/reset/request': [PUBLIC, PARSED],
  'POST /auth/password/reset/complete': [PUBLIC, PARSED],
});

const SESSION = 'I > A > S! > CSRF > P256 > B > Q';
// Second factor, providers and email.
const MFA_GUARDS = Object.freeze({
  'POST /auth/mfa/setup': [SESSION],
  'POST /auth/mfa/enable': [SESSION],
  'POST /auth/mfa/disable': [SESSION],
  'POST /auth/mfa/recovery/regenerate': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
  'POST /auth/reauth': [SESSION],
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
  'POST /auth/email/change/start': ['I > A+R > S! > CSRF > P16 > B > Q'],
  'POST /auth/email/change/resend': ['I > A > S! > CSRF > P16 > B > Q'],
  'POST /auth/email/change/confirm': ['I > A > S! > CSRF > P16 > B > Q'],
  'POST /auth/email/app-link': ['I > A > S! > CSRF > P256 > B > Q'],
});

// Export and deletion, with a recent permit.
const LIFECYCLE_GUARDS = Object.freeze({
  'POST /auth/account/export': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
  'POST /auth/account/delete': ['I > A+R > S! > CSRF > P256 > B+R > Q'],
});

module.exports = { EMAIL_GUARDS, ENTRY_GUARDS, LIFECYCLE_GUARDS, MFA_GUARDS, OAUTH_GUARDS };
