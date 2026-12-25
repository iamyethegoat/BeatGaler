'use strict';

// How every operation of the account port runs: reads and commands leave through the same translation of errors, and one
// command has one deadline, one seal and a few transactions.

const { randomUUID } = require('node:crypto');
const { createSealedCommand } = require('./identity-admission');
const { failure } = require('./identity-command');
const { inCommand } = require('./identity-command-context');
const { contractError } = require('./identity-contract-error');
const { lockUser, requireSession } = require('./identity-proofs');

const exists = (sql, values) => async tx => (await tx.query(sql, values)).rowCount === 1;
const noticeOf = noticeId => noticeId ?? `ntc_${randomUUID()}`;

// Saved rejections (counter, EXPIRED, FAILED, CONFLICT) commit first and are thrown after the COMMIT.
const settle = value => {
  if (value?.code) throw Object.assign(failure(value.code), value.retryAfterMs ? { retryAfterMs: value.retryAfterMs } : {});
  if (value && typeof value === 'object' && 'evidence' in value) {
    const { evidence, ...rest } = value;
    return rest;
  }
  return value;
};

async function lockActor(tx, actor) {
  if (!await lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
  return requireSession(tx, actor);
}

function createAccountCommands({ pool, transactions, commandOptions, alert }) {
  const sealed = createSealedCommand(transactions, commandOptions);
  const detached = (sql, values) => pool.query(sql, values);
  // Reads leave through the same translation as commands.
  const read = work => Promise.resolve().then(() => work(detached)).catch(error => contractError(error, undefined, alert));

  async function permitElsewhere(actor) {
    if (!actor?.permitHash) return false;
    const { rowCount } = await pool.query(`SELECT 1 FROM account_tokens WHERE user_id = $1 AND token_hash = $2
      AND kind = 'reauth' AND session_key_hash <> $3 AND consumed_at IS NULL AND expires_at > statement_timestamp()`,
    [actor.userId, actor.permitHash, actor.sessionHash]);
    return rowCount === 1;
  }
  // Each port call is one command: one deadline and at most 3 transactions, shared by the retries of providers and signups.
  // `seal` and `user` tell store.run which user carries the seal when the module's result does not name one.
  const guard = (actor, start, options) => inCommand({ timeoutMs: commandOptions.timeoutMs, ...options }, start)
    .catch(error => contractError(error, () => permitElsewhere(actor), alert));
  // A sealed account command on the actor's (or target's) user.
  const command = (userId, options, work, actor = null) => guard(actor, () => (async () => {
    if (typeof userId !== 'string' || !userId) throw failure('SESSION_INVALID');
    return sealed({ user: userId, ...options }, work);
  })());

  return { command, detached, guard, read };
}

module.exports = { createAccountCommands, exists, lockActor, noticeOf, settle };
