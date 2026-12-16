'use strict';

// E5 · P10 (unión 2, U1): the vault of an account over the vaults of the account authority, one instance for A
// (ensureVault) and B (ensureProviderVault). Ola 2: a vault has no private group (its files go to shared drawers), so
// creating one is SQL only (identity-vaults.create) and nothing here talks to Telegram or MASTER.

function createCloudStorage({ vaults } = {}) {
  for (const name of ['read', 'create']) {
    if (typeof vaults?.[name] !== 'function') throw new TypeError(`vaults.${name} must be a function.`);
  }
  return Object.freeze({
    // The vault that the authority holds for the user. Only a user without one needs `admission` (E5 §4.3).
    async ensureAssigned(user, { admission } = {}) {
      const userId = String(user?.id || '').trim();
      if (!userId) throw new Error('BeatGaler user id is required for storage provisioning.');
      return (await vaults.read(userId)) ?? vaults.create({ userId, admission });
    },
  });
}

module.exports = { createCloudStorage };
