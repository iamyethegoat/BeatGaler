'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { canReuseSignup, ownsUnusedVault } = require('../identity-account-inventory');
const { stableUserId } = require('../signup-activation-coordinator');

test('a provisional vault is reusable only while unused (Ola 2: no vault_creations to compare)', () => {
  const userId = stableUserId('sample');
  assert.equal(ownsUnusedVault({ user_id: userId, used: false }, userId), true);
  assert.equal(ownsUnusedVault({ user_id: userId, used: true }, userId), false);
  assert.equal(ownsUnusedVault({ user_id: 'other', used: false }, userId), false);
  assert.equal(ownsUnusedVault(null, userId), false);
});

test('each ledger stage needs matching evidence and an exact provisional', () => {
  const row = { id: 'sample', installation_id: 'install' };
  const userId = stableUserId(row.id);
  const user = { id: userId, provisional_id: 'signup:sample' };
  const ledger = (step, external_ref) => ({ step, state: 'DONE', idempotency_key: `signup:sample:${step}`, external_ref });
  const userEntry = ledger('user', { user_id: userId });
  const installEntry = ledger('installation', { user_id: userId, installation_id: 'install' });
  const evidence = { user, otherEffects: false, ledger: [userEntry] };
  assert.equal(canReuseSignup(row, evidence), true);
  const full = { ...evidence, vault: { user_id: userId, used: false }, installation: { installation_id: 'install', user_id: userId },
    ledger: [userEntry, installEntry] };
  assert.equal(canReuseSignup(row, full), true);
  assert.equal(canReuseSignup(row, { ...full, vault: { user_id: userId, used: true } }), false);
  assert.equal(canReuseSignup(row, { ...full, user: null }), false);
  assert.equal(canReuseSignup(row, { ...full, installation: null }), false);
  assert.equal(canReuseSignup(row, { ...full, ledger: [userEntry, { ...installEntry, idempotency_key: 'other' }] }), false);
  assert.equal(canReuseSignup(row, { ...full, ledger: [ledger('surprise', {})] }), false);
  // A started vault step exists only in the legacy ledger: it must name the chat of the vault (Ola 2 reads no vault_creations).
  const legacyVault = ledger('vault', { user_id: userId, telegram_chat_id: '22' });
  assert.equal(canReuseSignup(row, { ...full, vault: { user_id: userId, telegram_chat_id: 22, used: false }, ledger: [userEntry, legacyVault] }), true);
  assert.equal(canReuseSignup(row, { ...full, vault: { user_id: userId, telegram_chat_id: 23, used: false }, ledger: [userEntry, legacyVault] }), false);
  assert.equal(canReuseSignup(row, { ...full, ledger: [userEntry, legacyVault] }), false, 'a new vault has no chat to match');
  assert.equal(canReuseSignup(row, { ...full, vault: null, ledger: [userEntry, legacyVault] }), false, 'no vault, no evidence');
  const pristine = (entry, extra = {}) => ({ ...entry, state: 'PENDING', attempt_count: 0, external_ref: {}, ...extra });
  assert.equal(canReuseSignup(row, { ...full, ledger: [userEntry, pristine(ledger('vault', {}))] }), true);
  assert.equal(canReuseSignup(row, { ...evidence, ledger: [pristine(userEntry)] }), true);
  assert.equal(canReuseSignup(row, { ...evidence, ledger: [pristine(userEntry, { started_at: 1 })] }), false);
});
