'use strict';

// E5 · P6. Projection of an account into its two public formats, without I/O: the account payload and the data export
// (built here for the PostgreSQL port, identity-account-auth.exportAccount, and for the memory port of the tests).
// `source` holds only what the formats show; any other field (hashes, salts, secrets, tokens, ciphertexts) is ignored.
//   source.user       { id, username, usernameSource, email, createdAt, hasPassword, mfaEnabled, providers }
//                     providers: { [provider]: { id, email, name, username } }, in order
//   source.plan       plan object, as `resolveUserPlan` returns it (copied)
//   source.token      session token presented in the response (payload only)
//   source.vault      { telegram_chat_id, title } or null (payload only)
//   source.status     { email_verified, email_verified_at, email_delivery_configured, mfa_recovery_remaining,
//                       retention_policy_configured }; in the payload, only for the routes that add it today
//   source.receiptId, source.exportedAt (ms or Date)   export only
// Both functions return new objects: nothing in the result shares a reference with `source`.

// The user's exported data is exactly these fields, and nothing else: no internal id (account, provider subject,
// installation, storage chat), no token date, no sync date. A new field enters the export only by being added here.
const EXPORTED_ACCOUNT_FIELDS = Object.freeze(['username', 'email', 'created_at', 'email_verified', 'mfa_enabled']);
const EXPORTED_PROVIDER_FIELDS = Object.freeze(['username', 'name', 'email']);
const STATUS_FIELDS = Object.freeze([
  'email_verified', 'email_verified_at', 'email_delivery_configured', 'mfa_recovery_remaining', 'retention_policy_configured',
]);

function copy(value) {
  return value !== null && typeof value === 'object' ? structuredClone(value) : value;
}

function requireUser(source) {
  const user = source?.user;
  if (!user || typeof user !== 'object') throw new TypeError('ACCOUNT_PROJECTION_USER_REQUIRED');
  return user;
}

// A provider counts as linked only with an id.
function linkedProvider(user, provider) {
  const value = user.providers?.[provider];
  return value && value.id ? value : null;
}

function accountPayload(source) {
  const user = requireUser(source);
  const google = linkedProvider(user, 'google');
  const x = linkedProvider(user, 'x');
  const projected = {
    id: copy(user.id),
    username: copy(user.username),
    username_source: copy(user.usernameSource || 'beatgaler'),
    official_username: user.usernameSource === 'x',
    email: copy(user.email || null),
    storage_ready: !!source.vault,
    has_password: !!user.hasPassword,
    mfa_enabled: !!user.mfaEnabled,
    plan: copy(source.plan),
    providers: {
      google: google ? { connected: true, email: copy(google.email || null), name: copy(google.name || null) } : { connected: false },
      x: x ? { connected: true, username: copy(x.username || null), name: copy(x.name || null) } : { connected: false },
    },
  };
  // The lifecycle adds its status only to a user with an id (account-lifecycle.js, decorateUserPayload).
  if (source.status !== undefined && projected.id) {
    for (const field of STATUS_FIELDS) projected[field] = copy(source.status?.[field]);
  }
  return { ok: true, token: copy(source.token), user: projected };
}

const text = value => (typeof value === 'string' ? value : null);

// Which provider, and the public name, username and email it gave; only the ones it has.
function exportedProvider(provider, value) {
  if (!value || typeof value !== 'object') return null;
  const out = { provider: String(provider) };
  for (const key of EXPORTED_PROVIDER_FIELDS) if (text(value[key])) out[key] = value[key];
  return out;
}

// The body of `/auth/account/export`. `receipt_id` and `exported_at` belong to the response (and to the audit notice),
// not to the user's data: the downloaded file is `export`.
function accountExport(source) {
  const user = requireUser(source);
  if (!source.status || typeof source.status !== 'object') throw new TypeError('ACCOUNT_PROJECTION_STATUS_REQUIRED');
  const values = {
    username: text(user.username),
    email: text(user.email),
    created_at: user.createdAt == null ? null : new Date(user.createdAt).toISOString(),
    email_verified: Boolean(source.status.email_verified),
    mfa_enabled: Boolean(user.mfaEnabled),
  };
  return {
    ok: true,
    receipt_id: copy(source.receiptId),
    exported_at: new Date(source.exportedAt).toISOString(),
    export: {
      account: Object.fromEntries(EXPORTED_ACCOUNT_FIELDS.map(key => [key, values[key]])),
      providers: Object.entries(user.providers || {}).map(([provider, value]) => exportedProvider(provider, value)).filter(Boolean),
    },
  };
}

module.exports = { accountPayload, accountExport, EXPORTED_ACCOUNT_FIELDS, EXPORTED_PROVIDER_FIELDS };
