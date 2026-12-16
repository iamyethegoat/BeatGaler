'use strict';

// E5 FASE2 punto 4. Pure helpers the PostgreSQL account authority needs, moved here before their old modules
// (pending-signup-runtime, signup-activation-coordinator, legacy-import-executor) are retired.
// The old modules re-export these same functions, so every value stays byte-identical.

const crypto = require('node:crypto');

// HMAC of a signup secret under the signup pepper (pending-signup-runtime).
function digest(pepper, kind, value) {
  return crypto.createHmac('sha256', pepper).update(`${kind}\0${String(value || '')}`).digest('hex');
}

// The user ID an activated signup receives (signup-activation-coordinator).
function stableUserId(signupId) {
  const value = String(signupId || '').trim();
  if (!value) throw Object.assign(new Error('Signup id is required.'), { code: 'SIGNUP_ID_REQUIRED' });
  return `usr_${crypto.createHash('sha256').update(`signup\0${value}`).digest('hex').slice(0, 24)}`;
}

// Deterministic row ID from its natural key (legacy-import-executor).
function deterministicId(prefix, ...parts) {
  const hash = crypto.createHash('sha256').update(parts.map(value => String(value ?? '')).join('\0')).digest('hex').slice(0, 24);
  return `${prefix}_${hash}`;
}

// Signup states that still hold their email (pending-signup-runtime).
const ACTIVE_PENDING_STATES = new Set(['NEW', 'DELIVERY_PENDING', 'CODE_SENT', 'VERIFIED', 'ACTIVATING', 'PROVISIONING', 'RETRYABLE']);

module.exports = { ACTIVE_PENDING_STATES, deterministicId, digest, stableUserId };
