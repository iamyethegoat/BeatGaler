'use strict';

// E5 · P10 (unión 2, U1): the single user-storage lifecycle (MASTER private group per user) over the vaults of the
// account authority. Moved out of server-core so A (ensureVault) and B (ensureProviderVault) provision through the same
// instance, and server-core keeps no account state.

const { createPrivateUserStorageGroup } = require('./master-storage');
const { createUserStorageLifecycle } = require('./user-storage-lifecycle');

function botApiChatIdFromStored(value) {
  const text = String(value || '').trim();
  if (!/^-100\d+$/.test(text)) throw new Error('Invalid Telegram storage chat id.');
  const numeric = Number(text);
  if (!Number.isSafeInteger(numeric)) throw new Error('Telegram storage chat id is outside JavaScript safe integer range.');
  return numeric;
}

function createCloudStorage({ vaults, env = {}, logger = console } = {}) {
  return createUserStorageLifecycle({
    validateStoredChatId: botApiChatIdFromStored,
    createPrivateUserStorageGroup: input => createPrivateUserStorageGroup(input),
    // Read at call time: tests replace master-storage's readiness on the module.
    masterStorageReady: () => require('./master-storage').masterStorageReady(),
    storageGroupLimit: Math.max(1, Math.min(450, Number(env.BEATGALER_MASTER_GROUP_LIMIT || 450))),
    vaults,
    logger,
  });
}

module.exports = { botApiChatIdFromStored, createCloudStorage };
