'use strict';

// What every signup command shares: the locks in their order (installation, then signup), the witness of an unknown
// COMMIT, the proof of the continuation and the expiry. All writes take the transaction from store.run.

const { digest, safeEqualHex } = require('./pending-signup-runtime');
const { stableUserId } = require('./signup-activation-coordinator');
const { canReuseSignup } = require('./identity-account-inventory');
const { failure } = require('./identity-command');
const { pgText } = require('./identity-input');
const { compareIdentitySet, retryIdentityCommand } = require('./identity-keys');

const TERMINAL = new Set(['ACTIVE', 'EXPIRED', 'CANCELLED']);
const ARCHIVE_SECRETS = { password_hash: null, password_salt: null, link_token_hash: null,
  manual_code_hash: null, continuation_hash: null, challenge_expires_at: null };
const NO_LEASE = { activation_id: null, activation_until: null };
const HASH = /^[a-f0-9]{64}$/;
const tokenFor = (id, uuid) => `signup:${id}:${uuid}`;

function sameHash(actual, expected) {
  return typeof actual === 'string' && HASH.test(actual) && safeEqualHex(actual, expected);
}

function requireContinuation(row, continuationHash) {
  if (!row || row.archived_at != null || !sameHash(row.continuation_hash, continuationHash)) {
    throw failure('SIGNUP_CONTINUATION_INVALID');
  }
}

function activeResult(row) {
  return { status: 'ACTIVE', user_id: row.activated_user_id, session_required: true };
}

function createSignupSteps({ store, pepper }) {
  const run = work => retryIdentityCommand(store.run.bind(store), work);
  const evidenceFor = (tx, row) => store.readEvidence(tx, {
    signupId: row.id, userId: stableUserId(row.id), installationId: row.installation_id,
  });

  function continuationHash(value) {
    return digest(pepper, 'continuation', pgText(value, { max: 256, field: 'continuation' }));
  }

  async function lockSignup(tx, before) {
    const installation = before?.installation_id ? await store.lockInstallation(tx, before.installation_id) : null;
    if (before) await store.lockSignup(tx, before.id);
    const row = before ? await store.readSignup(tx, before.id) : null;
    compareIdentitySet(before, row);
    return { row, installation };
  }

  // The executor uses a new client and releases the witness by rollback.
  // A witness can confirm an observed effect, but never rerun the writer.
  function witnessed(work, confirm) {
    let decision;
    let confirmed = false;
    return store.run(async tx => {
      decision = await work(tx);
      return decision;
    }, { witness: {
      // The confirmation takes the writer's locks in the witness transaction.
      lock: async tx => {
        confirmed = decision != null && await confirm(tx, decision) === true;
        return true;
      },
      read: async tx => confirmed ? tx.commandId : null,
    } });
  }

  async function witnessSignup(tx, id, installationId) {
    const installation = installationId ? await store.lockInstallation(tx, installationId) : null;
    await store.lockSignup(tx, id);
    const row = await store.readSignup(tx, id);
    return { row: row?.installation_id === installationId ? row : null, installation };
  }

  async function release(tx, row, installation) {
    if (row.installation_id && row.activation_id && installation?.user_id == null &&
        installation?.token === tokenFor(row.id, row.activation_id)) {
      await store.releaseReservation(tx, row.installation_id, installation.token);
    }
  }

  async function expireSignup(tx, row, installation, now, evidence) {
    if (TERMINAL.has(row.status) || row.archived_at != null || row.expires_at > now || row.activation_until > now) return;
    if (!canReuseSignup(row, evidence)) return 'SIGNUP_REVIEW_REQUIRED';
    await store.updateSignup(tx, row.id, { status: 'EXPIRED', ...NO_LEASE });
    await release(tx, row, installation);
    return 'SIGNUP_EXPIRED';
  }

  // prepare (only with confirm) runs detached before each attempt of the retry loop.
  function withContinuation(input, work, confirm, prepare = async () => {}) {
    const hash = continuationHash(input.continuation);
    let matched;
    const writing = async tx => {
      const before = await store.readSignup(tx, input.signupId);
      requireContinuation(before, hash);
      const { row, installation } = await lockSignup(tx, before);
      requireContinuation(row, hash);
      matched = row;
      const now = await store.now(tx);
      if (!TERMINAL.has(row.status) && row.expires_at <= now) {
        return { error: await expireSignup(tx, row, installation, now, await evidenceFor(tx, row)) ?? 'SIGNUP_EXPIRED' };
      }
      return work(tx, row, now);
    };
    return (confirm ? retryIdentityCommand(async callback => {
      await prepare();
      return witnessed(callback, async (tx, outcome) => {
        if (outcome.error) return false;
        const { row } = await witnessSignup(tx, input.signupId, matched.installation_id);
        return row?.archived_at == null && sameHash(row?.continuation_hash, hash) && confirm(row, matched, outcome);
      });
    }, writing) : run(writing)).then(outcome => {
      if (outcome.error) throw failure(outcome.error);
      return outcome;
    });
  }

  return { run, evidenceFor, continuationHash, lockSignup, witnessed, witnessSignup, release, expireSignup, withContinuation };
}

module.exports = { ARCHIVE_SECRETS, HASH, NO_LEASE, TERMINAL, activeResult, createSignupSteps, requireContinuation, sameHash,
  tokenFor };
