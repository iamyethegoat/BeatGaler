'use strict';

// E5 · P7. Classifies the account data that 0047 and the E8 import would find (contract §9, §13.3 and §15.9).
// Pure: no PostgreSQL, files or CLI. It reads EVERY row and normalizes in JavaScript with the same rules as the product;
// it never decides with SQL `lower(btrim())`, never picks a winner by date and never changes the snapshot.
// The result has only codes and counts: no ID, email, name, subject or other value of the snapshot.
//
// snapshot = {
//   now,                                                           PostgreSQL clock of the read (ms, Date or ISO text)
//   users: [{ id, username, email, password_hash }],
//   providers: [{ user_id, provider, provider_subject }],
//   tombstones: [{ user_id }],
//   signups: [{ id, email_normalized, status, verified_at, activated_user_id, expires_at, password_hash, password_salt,
//               link_token_hash, manual_code_hash, continuation_hash, challenge_expires_at }],
//   ledger: [{ signup_id, step, state, external_ref }],
//   outbox: [{ signup_id, kind, state }],
//   emailChanges: [{ state, old_notice_sent_at }],
//   vaults, payments: [{ user_id }],
//   imports: { sessions: [{ session_key_hash, created_at, expires_at }],
//              tokens: [{ token_hash, kind, method, session_key_hash, request_hash, issued_at, expires_at }],
//              notices: [{ id, type, created_at, details }] },
// }
const { normalizeEmail, sha256String } = require('./auth-helpers');

const STOP = 'STOP_DATA';
const APPROVAL = 'APPROVAL_REQUIRED';
// Every code and what it means for the activation. STOP_DATA prevails over APPROVAL_REQUIRED.
const PREFLIGHT_CODES = Object.freeze({
  SNAPSHOT_INVALID: STOP,
  TEXT_INVALID: STOP,
  DATE_INVALID: STOP,
  EMAIL_NOT_CANONICAL: STOP,
  EMAIL_COLLISION: STOP,
  NAME_NOT_CANONICAL: STOP,
  NAME_COLLISION: STOP,
  PROVIDER_UNKNOWN: STOP,
  PROVIDER_SUBJECT_NOT_CANONICAL: STOP,
  PROVIDER_SUBJECT_COLLISION: STOP,
  USER_PROVIDER_DUPLICATE: STOP,
  SIGNUP_STATUS_UNKNOWN: STOP,
  SIGNUP_EMAIL_NOT_CANONICAL: STOP,
  SIGNUP_EMAIL_COLLISION: STOP,
  SIGNUP_SECRETS_MISSING: STOP,
  SIGNUP_STATE_AMBIGUOUS: STOP,
  SIGNUP_NOT_CLAIMABLE: STOP,
  SIGNUP_ACTIVE_INCOMPLETE: STOP,
  OUTBOX_KIND_UNKNOWN: STOP,
  OUTBOX_SIGNUP_MISSING: STOP,
  IMPORT_SHAPE_INVALID: STOP,
  IMPORT_HASH_INVALID: STOP,
  IMPORT_METHOD_INVALID: STOP,
  IMPORT_DATE_INVALID: STOP,
  EMAIL_CHANGE_NOTICE_PENDING: APPROVAL,
});

const COUNT_KEYS = Object.freeze([
  'users', 'providers', 'signups', 'signupsNotActive', 'signupsUnverifiedLive', 'signupsUnverifiedExpired', 'signupsClaimable',
  'signupsActiveValid', 'signupsFinal', 'signupsFinalWithEvidence', 'outboxSendingUnclaimed', 'emailChangesPendingToExpire',
  'emailChangesNoticePending', 'ledgerUserWithName', 'ledgerUserWithNameNotActive',
]);
const SECTIONS = Object.freeze(['users', 'providers', 'tombstones', 'signups', 'ledger', 'outbox', 'emailChanges', 'vaults',
  'payments']);
const IMPORT_SECTIONS = Object.freeze(['sessions', 'tokens', 'notices']);
const SIGNUP_STATUSES = new Set(['NEW', 'DELIVERY_PENDING', 'CODE_SENT', 'VERIFIED', 'ACTIVATING', 'PROVISIONING', 'ACTIVE',
  'RETRYABLE', 'EXPIRED', 'CANCELLED']);
const UNVERIFIED_STATUSES = new Set(['NEW', 'DELIVERY_PENDING', 'CODE_SENT']);
const FINAL_STATUSES = new Set(['EXPIRED', 'CANCELLED']);
const SIGNUP_SECRETS = Object.freeze(['password_hash', 'password_salt', 'link_token_hash', 'manual_code_hash', 'continuation_hash',
  'challenge_expires_at']);
const PROVIDERS = new Set(['google', 'x']);
const TOKEN_KINDS = new Set(['email_verification', 'password_reset', 'reauth']);
const TOKEN_METHODS = new Set(['password', 'password+totp', 'password+recovery', 'oauth:google', 'oauth:x']);
const HASH = /^[0-9a-f]{64}$/;

// Same rule as the name keys (§3.2) and `auth-identity-preflight.js`: trim, every leading @, lowercase.
function normalizeName(value) {
  return String(value || '').trim().replace(/^@+/, '').toLowerCase();
}

// Same value as `stableUserId` (signup-activation-coordinator.js), which this module does not import.
function stableUserId(signupId) {
  return `usr_${sha256String(`signup\0${String(signupId).trim()}`).slice(0, 24)}`;
}

function validText(value) {
  return typeof value === 'string' && !value.includes('\u0000') && value.isWellFormed();
}

function optionalText(value) {
  return value === null || value === undefined || validText(value);
}

function time(value) {
  if (value === null || value === undefined || value === '') return null;
  if (!(value instanceof Date) && typeof value !== 'number' && typeof value !== 'string') return NaN;
  return new Date(value).getTime();
}

function validJson(value, depth = 0) {
  if (depth > 32) return false;
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return true;
  if (typeof value === 'string') return validText(value);
  if (Array.isArray(value)) return value.every(item => validJson(item, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.entries(value).every(([key, item]) => validText(key) && validJson(item, depth + 1));
}

function rowsOf(snapshot, name, flag) {
  const rows = snapshot?.[name];
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    flag('SNAPSHOT_INVALID');
    return [];
  }
  return rows;
}

// Groups by key and returns how many keys have more than one row: it never keeps one of them.
function collisions(rows, keyOf) {
  const seen = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key) seen.set(key, (seen.get(key) || 0) + 1);
  }
  return [...seen.values()].filter(count => count > 1).length;
}

function analyzeAccountPreflight(snapshot) {
  const found = new Map();
  const flag = (code, count = 1) => {
    if (!Object.hasOwn(PREFLIGHT_CODES, code)) throw new Error(`Unknown preflight code: ${code}`);
    if (count > 0) found.set(code, (found.get(code) || 0) + count);
  };
  const counts = Object.fromEntries(COUNT_KEYS.map(key => [key, 0]));
  if (!snapshot || typeof snapshot !== 'object') flag('SNAPSHOT_INVALID');
  const now = time(snapshot?.now);
  if (!Number.isFinite(now)) flag('SNAPSHOT_INVALID');
  const data = Object.fromEntries(SECTIONS.map(name => [name, rowsOf(snapshot, name, flag)]));
  const imports = snapshot?.imports && typeof snapshot.imports === 'object' ? snapshot.imports : null;
  if (!imports) flag('SNAPSHOT_INVALID');
  const importRows = Object.fromEntries(IMPORT_SECTIONS.map(name => [name, rowsOf(imports, name, flag)]));

  // Users: canonical form and collisions after the JavaScript normalization, over every row (tombstones included).
  const users = data.users.filter(user => {
    if (validText(user.id) && user.id && validText(user.username) && optionalText(user.email) && optionalText(user.password_hash)) return true;
    flag('TEXT_INVALID');
    return false;
  });
  counts.users = data.users.length;
  for (const user of users) {
    if (user.email != null && user.email !== normalizeEmail(user.email)) flag('EMAIL_NOT_CANONICAL');
    if (user.username !== normalizeName(user.username) || !user.username) flag('NAME_NOT_CANONICAL');
  }
  flag('EMAIL_COLLISION', collisions(users, user => normalizeEmail(user.email)));
  flag('NAME_COLLISION', collisions(users, user => normalizeName(user.username)));
  const usersById = new Map(users.map(user => [user.id, user]));

  const providers = data.providers.filter(row => {
    if (validText(row.user_id) && validText(row.provider) && validText(row.provider_subject)) return true;
    flag('TEXT_INVALID');
    return false;
  });
  counts.providers = data.providers.length;
  for (const row of providers) {
    if (!PROVIDERS.has(row.provider)) flag('PROVIDER_UNKNOWN');
    if (!row.provider_subject.trim() || row.provider_subject !== row.provider_subject.trim()) flag('PROVIDER_SUBJECT_NOT_CANONICAL');
  }
  flag('PROVIDER_SUBJECT_COLLISION', collisions(providers,
    row => `${row.provider.trim().toLowerCase()}\0${row.provider_subject.trim()}`));
  flag('USER_PROVIDER_DUPLICATE', collisions(providers, row => `${row.user_id}\0${row.provider.trim().toLowerCase()}`));

  // Evidence that someone already used a user id (§9: ledger, vault, payment, user, tombstone or provider). Ola 2:
  // vault_creations (0046) is only history of the MASTER group per account, and nothing reads it any more.
  const usedIds = new Set();
  for (const name of ['tombstones', 'vaults', 'payments']) {
    for (const row of data[name]) {
      if (validText(row.user_id)) usedIds.add(row.user_id);
      else flag('TEXT_INVALID');
    }
  }
  for (const row of providers) usedIds.add(row.user_id);
  for (const id of usersById.keys()) usedIds.add(id);

  const ledgerBySignup = new Map();
  for (const row of data.ledger) {
    if (!validText(row.signup_id) || !validText(row.step) || !validJson(row.external_ref ?? {})) {
      flag('TEXT_INVALID');
      continue;
    }
    ledgerBySignup.set(row.signup_id, [...(ledgerBySignup.get(row.signup_id) || []), row]);
  }

  // Legacy signups (§9 table and §13.3).
  const signups = data.signups.filter(row => {
    if (validText(row.id) && row.id.trim() && validText(row.email_normalized) && validText(row.status)
      && optionalText(row.activated_user_id) && SIGNUP_SECRETS.slice(0, 5).every(key => optionalText(row[key]))) return true;
    flag('TEXT_INVALID');
    return false;
  });
  counts.signups = data.signups.length;
  const signupIds = new Set(signups.map(row => row.id));
  flag('SIGNUP_EMAIL_COLLISION', collisions(signups, row => normalizeEmail(row.email_normalized)));
  for (const row of signups) {
    if (row.email_normalized !== normalizeEmail(row.email_normalized) || !row.email_normalized) flag('SIGNUP_EMAIL_NOT_CANONICAL');
    if (!SIGNUP_STATUSES.has(row.status)) {
      flag('SIGNUP_STATUS_UNKNOWN');
      continue;
    }
    const verifiedAt = time(row.verified_at);
    const expiresAt = time(row.expires_at);
    if (Number.isNaN(verifiedAt) || !Number.isFinite(expiresAt) || Number.isNaN(time(row.challenge_expires_at))) {
      flag('DATE_INVALID');
      continue;
    }
    const verified = verifiedAt !== null;
    const live = expiresAt > now;
    const stableId = stableUserId(row.id);
    const ledger = ledgerBySignup.get(row.id) || [];
    const evidence = row.activated_user_id != null || ledger.length > 0 || usedIds.has(stableId);
    if (row.status !== 'ACTIVE') counts.signupsNotActive += 1;
    if (!FINAL_STATUSES.has(row.status) && row.status !== 'ACTIVE'
      && SIGNUP_SECRETS.some(key => row[key] === null || row[key] === undefined || row[key] === '')) flag('SIGNUP_SECRETS_MISSING');
    for (const step of ledger) {
      if (step.step !== 'user' || !step.external_ref || typeof step.external_ref.username !== 'string' || !step.external_ref.username) continue;
      counts.ledgerUserWithName += 1;
      if (row.status !== 'ACTIVE') counts.ledgerUserWithNameNotActive += 1;
    }

    if (row.status === 'ACTIVE') {
      const user = usersById.get(row.activated_user_id);
      const complete = user && user.username && user.email && user.password_hash;
      if (verified && row.activated_user_id === stableId && complete) counts.signupsActiveValid += 1;
      else flag('SIGNUP_ACTIVE_INCOMPLETE');
    } else if (FINAL_STATUSES.has(row.status)) {
      counts.signupsFinal += 1;
      if (evidence) counts.signupsFinalWithEvidence += 1;
    } else if (UNVERIFIED_STATUSES.has(row.status) || (row.status === 'RETRYABLE' && !verified)) {
      // Unverified: it continues with its challenge, or expires and needs a new registration. Evidence here is not expected.
      if (verified || evidence) flag('SIGNUP_STATE_AMBIGUOUS');
      else if (live) counts.signupsUnverifiedLive += 1;
      else counts.signupsUnverifiedExpired += 1;
    } else if (!verified) {
      // VERIFIED, ACTIVATING or PROVISIONING without a verification: not in the §9 table.
      flag('SIGNUP_STATE_AMBIGUOUS');
    } else if (live && !evidence) {
      counts.signupsClaimable += 1;
    } else {
      flag('SIGNUP_NOT_CLAIMABLE');
    }
  }

  for (const row of data.outbox) {
    if (!optionalText(row.signup_id) || !validText(row.kind) || !validText(row.state)) {
      flag('TEXT_INVALID');
      continue;
    }
    if (row.kind !== 'signup_verification') flag('OUTBOX_KIND_UNKNOWN');
    if (row.signup_id == null || !signupIds.has(row.signup_id)) flag('OUTBOX_SIGNUP_MISSING');
    if (row.state === 'SENDING') counts.outboxSendingUnclaimed += 1;
  }

  for (const row of data.emailChanges) {
    if (!validText(row.state) || Number.isNaN(time(row.old_notice_sent_at))) {
      flag('TEXT_INVALID');
      continue;
    }
    if (row.state === 'PENDING') counts.emailChangesPendingToExpire += 1;
    if (row.state === 'CONFIRMED' && time(row.old_notice_sent_at) === null) {
      counts.emailChangesNoticePending += 1;
      flag('EMAIL_CHANGE_NOTICE_PENDING');
    }
  }

  // Before the E8 import: methods, dates (validity and order), hashes, shapes and texts.
  const dates = (start, end) => {
    const from = time(start);
    const to = time(end);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) flag('IMPORT_DATE_INVALID');
  };
  for (const row of importRows.sessions) {
    if (!HASH.test(String(row.session_key_hash))) flag('IMPORT_HASH_INVALID');
    if (!optionalText(row.client_kind)) flag('TEXT_INVALID');
    dates(row.created_at, row.expires_at);
  }
  for (const row of importRows.tokens) {
    if (!HASH.test(String(row.token_hash))) flag('IMPORT_HASH_INVALID');
    if (!TOKEN_KINDS.has(row.kind)) {
      flag('IMPORT_SHAPE_INVALID');
      continue;
    }
    const reauth = row.kind === 'reauth';
    if (reauth ? !TOKEN_METHODS.has(row.method) : row.method != null) flag('IMPORT_METHOD_INVALID');
    if (reauth ? !HASH.test(String(row.session_key_hash)) : row.session_key_hash != null) flag('IMPORT_SHAPE_INVALID');
    if (row.request_hash != null && !HASH.test(String(row.request_hash))) flag('IMPORT_HASH_INVALID');
    if ((row.request_hash != null) !== (row.method === 'password+recovery')) flag('IMPORT_SHAPE_INVALID');
    dates(row.issued_at, row.expires_at);
  }
  for (const row of importRows.notices) {
    if (!validText(row.id) || !validText(row.type)) flag('TEXT_INVALID');
    if (!row.details || typeof row.details !== 'object' || Array.isArray(row.details)) flag('IMPORT_SHAPE_INVALID');
    else if (!validJson(row.details)) flag('TEXT_INVALID');
    if (!Number.isFinite(time(row.created_at))) flag('IMPORT_DATE_INVALID');
  }

  const blockers = [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([code, count]) => ({ code, count }));
  const severities = new Set(blockers.map(({ code }) => PREFLIGHT_CODES[code]));
  const status = severities.has(STOP) ? STOP : severities.has(APPROVAL) ? APPROVAL : 'READY';
  return { status, counts, blockers };
}

module.exports = { analyzeAccountPreflight, PREFLIGHT_CODES };
