'use strict';

const { createUserCommand, failure } = require('./identity-command');
const { requireRowCount } = require('./identity-transaction');
const { deterministicId } = require('./identity-primitives');
const { ADMISSION_ERRORS, admitBegin } = require('./identity-admission');

const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
// Ola 2: a vault is only the anchor of a library (catalog_libraries.vault_id). Its files live in shared drawers, so a new
// vault has no private chat and creating one is a single SQL command. Nothing here reads vaults.telegram_chat_id.
const VAULT = 'SELECT v.id, v.title, v.created_at FROM vaults AS v WHERE v.user_id = $1';
const LIVE_VAULT = `${VAULT} AND NOT EXISTS (SELECT 1 FROM account_tombstones AS t WHERE t.user_id = v.user_id)`;

function invalidSession() {
  throw failure(INVALID);
}

function checkUser(userId) {
  if (typeof userId !== 'string' || !userId || userId.includes('\0')) invalidSession();
}

function createIdentityVaults({ pool, transactions }) {
  const command = createUserCommand(transactions, UNAVAILABLE, [INVALID, ...ADMISSION_ERRORS]);

  async function read(userId) {
    checkUser(userId);
    try {
      return (await pool.query(LIVE_VAULT, [userId])).rows[0] ?? null;
    } catch {
      throw failure(UNAVAILABLE);
    }
  }

  // The user's vault, created if it has none. Idempotent: a vault that exists (also an older one) is returned unchanged.
  // E5 §4.3: the closed admission of the actor is mandatory; without one nothing is read or written.
  async function create(input) {
    const { userId, admission } = input ?? {};
    checkUser(userId);
    if (admission === undefined || admission === null) throw failure('IDENTITY_INPUT_INVALID');
    // After an uncertain COMMIT, the witness confirms that the user holds the vault this command returned.
    const confirm = async (tx, vault) => (await tx.query(VAULT, [userId])).rows[0]?.id === vault?.id;
    return command(userId, { missingUser: invalidSession, confirm }, async tx => {
      await admitBegin(tx, { userId, admission });
      const { rowCount } = await tx.query(`INSERT INTO vaults (id, user_id, index_bootstrap_pending, created_at, updated_at)
        VALUES ($1, $2, true, now(), now()) ON CONFLICT DO NOTHING`, [deterministicId('vlt', userId), userId]);
      if (rowCount !== 0 && rowCount !== 1) throw failure('IDENTITY_TX_ABORTED');
      // A unique conflict may have waited for a concurrent writer: this statement sees its committed vault.
      return requireRowCount(await tx.query(VAULT, [userId]), 1).rows[0];
    });
  }

  return { read, create };
}

module.exports = { createIdentityVaults };
