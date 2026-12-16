'use strict';

const { isDeepStrictEqual } = require('node:util');
const { stableUserId } = require('./identity-primitives');

function ownsProvisional(user, signupId) {
  return user?.id === stableUserId(signupId) && user.provisional_id === `signup:${signupId}` &&
    ['email', 'username', 'username_source', 'password_hash', 'password_salt', 'password_hash_algorithm']
      .every(key => user[key] == null);
}

// Ola 2: a vault has no private chat, so a provisional's vault is reusable while nothing has used the account yet.
function ownsUnusedVault(vault, userId) {
  return vault?.user_id === userId && vault.used === false;
}

function canReuseSignup(row, evidence) {
  const { user, tombstone, vault, installation, ledger, otherEffects } = evidence;
  const userId = stableUserId(row.id);
  if (row.activated_user_id != null || tombstone || otherEffects !== false) return false;
  if (!user) return !vault && installation?.user_id !== userId && ledger.length === 0;
  if (!ownsProvisional(user, row.id)) return false;
  if (vault && !ownsUnusedVault(vault, userId)) return false;
  return ledger.every(entry => {
    const { step, state, attempt_count, started_at, completed_at, last_error_code, idempotency_key, external_ref } = entry;
    if (!['user', 'vault', 'installation'].includes(step) || idempotency_key !== `signup:${row.id}:${step}`) return false;
    if (state === 'PENDING' && attempt_count === 0 && !started_at && !completed_at && !last_error_code &&
        isDeepStrictEqual(external_ref, {})) return true;
    if (!['PENDING', 'RUNNING', 'DONE', 'RETRYABLE', 'FAILED'].includes(state)) return false;
    if (step === 'user') return isDeepStrictEqual(external_ref, { user_id: userId });
    // Only the legacy ledger (nothing writes it since Ola 2) has a started vault step: it names the vault's old chat.
    if (step === 'vault') return vault?.telegram_chat_id != null &&
      isDeepStrictEqual(external_ref, { user_id: userId, telegram_chat_id: String(vault.telegram_chat_id) });
    return !!row.installation_id && installation?.user_id === userId && installation.installation_id === row.installation_id &&
      isDeepStrictEqual(external_ref, { user_id: userId, installation_id: row.installation_id });
  });
}

module.exports = { canReuseSignup, ownsProvisional, ownsUnusedVault };
