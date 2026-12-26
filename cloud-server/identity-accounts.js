'use strict';

// The account port over PostgreSQL: `sessions` and `accounts`. This file only composes; each group of operations has
// its own file:
//   identity-session-commands     sessions and devices
//   identity-account-profile      profile and public name
//   identity-provider-commands    Google and X
//   identity-credential-commands  password and email
//   identity-mfa-commands         second factor and recent reauthentication
//   identity-signup-commands      signup
//
// One operation is one command: one client and one transaction, sealed on `users.identity_command_id`, so a lost COMMIT
// can be told from a failed one. KDF, network and mail stay outside; a read before a command never authorizes. Errors
// leave with the names of identity-contract-error.

const { randomUUID } = require('node:crypto');
const { createIdentityAccountAuth } = require('./identity-account-auth');
const { createAccountCommands, exists } = require('./identity-account-commands');
const { createDeliveryPreparer, createDeliveryProcessor } = require('./identity-account-delivery');
const { createIdentityAccountMfa } = require('./identity-account-mfa');
const { publicNameOf, readProfile } = require('./identity-account-profile');
const { createIdentityAccountProviders } = require('./identity-account-providers');
const { loginCandidate } = require('./identity-account-reads');
const { createAccountStore } = require('./identity-account-store');
const { failure } = require('./identity-command');
const { createCredentialCommands } = require('./identity-credential-commands');
const { cancelDeliveries, createDeliveryStore, enqueue } = require('./identity-delivery-outbox');
const { emailKey, lockIdentityKeys } = require('./identity-keys');
const { createMfaCommands } = require('./identity-mfa-commands');
const { createProviderCommands } = require('./identity-provider-commands');
const { createSessionCommands } = require('./identity-session-commands');
const { createSignupCommands } = require('./identity-signup-commands');
const { createIdentitySignups } = require('./identity-signups');
const { hashPassword } = require('./password-kdf');
const { decryptSecretFromStorage, encryptSecretForStorage } = require('./secret-envelope');
const { normalizeSecretKeyring } = require('./secret-keyring');

function createPostgresAccounts({ pool, transactions, keyring: keyringConfig, signupPepper, commandOptions = {},
  derivePassword = hashPassword, staleMs, resetTtlMs = 15 * 60_000, verificationTtlMs = 24 * 60 * 60_000,
  emailChangeTtlMs = 15 * 60_000, reauthTtlMs, alert = () => {}, oauthFlows = null, providerRegistrationOpen = false }) {
  const keyring = normalizeSecretKeyring(keyringConfig);
  const store = createAccountStore({ pool, transactions, commandOptions });
  const run = createAccountCommands({ pool, transactions, commandOptions, alert });
  const { command, guard, read } = run;
  const prepareDelivery = createDeliveryPreparer({ createId: () => `dlv_${randomUUID()}`,
    encrypt: (text, { aad }) => encryptSecretForStorage(text, { key: keyring.encryptKey,
      keyVersion: keyring.activeKeyVersion, aad }) });
  const decrypt = (secret, { aad }) => JSON.parse(decryptSecretFromStorage({ ciphertext: Buffer.from(secret.ciphertext, 'base64'),
    nonce: Buffer.from(secret.nonce, 'base64'), keyVersion: Number(secret.keyVersion) }, { resolveKey: keyring.resolveKey, aad }));
  const accountAuth = createIdentityAccountAuth({ prepareDelivery, enqueue, cancelDeliveries,
    lockEmail: (tx, email) => lockIdentityKeys(tx, [emailKey(email)]) });
  const { bump } = accountAuth;
  const mfa = createIdentityAccountMfa({ bump, keyring, reauthTtlMs, derivePassword });
  const providers = createIdentityAccountProviders({ store, bump });
  const signups = createIdentitySignups({ store, prepareDelivery, enqueue, cancelDeliveries, bump, pepper: signupPepper,
    derivePassword, staleMs });
  const processor = createDeliveryProcessor({ decrypt, signupPepper, createClaimId: randomUUID, alert,
    send: () => { throw failure('IDENTITY_TX_ABORTED'); },
    store: createDeliveryStore({ pool, transactions, commandOptions, now: store.now }) });
  const provider = createProviderCommands({ ...run, transactions, commandOptions, oauthFlows, providers, accountAuth, mfa,
    providerRegistrationOpen });

  const accounts = {
    loginCandidate: email => read(query => loginCandidate(query, email)),
    profile: actor => read(query => readProfile(query, actor)),
    ...provider.commands,
    ...createCredentialCommands({ ...run, pool, transactions, commandOptions, alert, store, accountAuth, signupPepper,
      resetTtlMs, verificationTtlMs, emailChangeTtlMs }),
    ...createMfaCommands({ ...run, mfa }),
    ...createSignupCommands({ ...run, signups, commandOptions, alert }),

    // A read: the live session first, without locking U, so it never competes with the FOR SHARE admissions of other commands.
    exportAccount: ({ actor, receiptId }) => command(actor?.userId, {
      evidence: exists('SELECT 1 FROM account_notices WHERE id = $1 AND user_id = $2', [receiptId, actor?.userId]),
    }, tx => accountAuth.exportAccount(tx, { actor, receiptId }), actor),
    deleteAccount: ({ actor, receiptId, retentionDays }) => command(actor?.userId, {
      evidence: exists('SELECT 1 FROM account_tombstones WHERE user_id = $1 AND receipt_id = $2', [actor?.userId, receiptId]),
    }, tx => accountAuth.deleteAccount(tx, { actor, receiptId, retentionDays }), actor),

    claimDelivery: () => guard(null, () => processor.claim()),
    completeDelivery: (claimed, outcome) => guard(null, () => processor.complete(claimed, outcome)),
    // At most 100 expired tokens or receipts per call, SKIP LOCKED, and only account_tokens.
    cleanup: () => guard(null, () => transactions.run(async tx => (await tx.query(`DELETE FROM account_tokens WHERE token_hash IN (
        SELECT token_hash FROM account_tokens WHERE expires_at <= clock_timestamp() ORDER BY expires_at
        LIMIT 100 FOR UPDATE SKIP LOCKED)`)).rowCount, commandOptions)),
  };

  return {
    sessions: createSessionCommands({ ...run, store, accountAuth }),
    accounts,
    // The proofs of this same instance (keyring, KDF, setups in memory), for the HTTP composition.
    mfa: Object.freeze({ provePassword: mfa.provePassword, factorProof: mfa.factorProof,
      clearExpiredSetups: mfa.clearExpiredSetups }),
    completeProviderReauth: provider.completeProviderReauth,
    publicName: userId => read(query => publicNameOf(query, userId)),
  };
}

module.exports = { createPostgresAccounts };
