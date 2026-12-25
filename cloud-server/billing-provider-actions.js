'use strict';

// What BeatGaler asks Polar to do after a payment event (today, only revoke a subscription): the queue `billing_provider_actions`,
// one action at a time, retried with a growing wait. The transaction that applies the event leaves the action written.

const { retryDelay, safeErrorCode } = require('./billing-safe-log');
const { BillingLifecycleError, requiredText } = require('./billing-provider-records');

const DEFAULT_ACTION_LEASE_MS = 30_000;
const DEFAULT_ACTION_RETRY_BASE_MS = 5_000;
const DEFAULT_ACTION_RETRY_MAX_MS = 5 * 60_000;
const DEFAULT_ACTION_MAX_ATTEMPTS = 12;

function alreadyRevokedAtProvider(subscription) {
  if (!['canceled', 'revoked'].includes(String(subscription?.status || '').toLowerCase())) return false;
  const past = value => Boolean(value) && new Date(value).getTime() <= Date.now();
  // `ended_at` is the real end, also of one that was set to stop at the end of its period; `ends_at` alone is only the planned one.
  return past(subscription.ended_at) || (subscription.cancel_at_period_end !== true && past(subscription.ends_at));
}

function createBillingProviderActionWorker({
  pool,
  adapter,
  leaseMs = DEFAULT_ACTION_LEASE_MS,
  retryBaseMs = DEFAULT_ACTION_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_ACTION_RETRY_MAX_MS,
  maxAttempts = DEFAULT_ACTION_MAX_ATTEMPTS,
} = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new BillingLifecycleError('PostgreSQL pool is required.', 'BILLING_ACTION_CONFIG_INVALID');
  }
  if (!adapter || typeof adapter.revokeSubscription !== 'function') {
    throw new BillingLifecycleError('Provider revoke primitive is required.', 'BILLING_ACTION_CONFIG_INVALID');
  }
  for (const [label, value] of Object.entries({ leaseMs, retryBaseMs, retryMaxMs, maxAttempts })) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new BillingLifecycleError(`${label} must be a positive integer.`, 'BILLING_ACTION_CONFIG_INVALID');
    }
  }

  const provider = requiredText(adapter.provider, 'adapter provider');
  const environment = requiredText(adapter.environment, 'adapter environment');

  async function claimNext(workerId) {
    const owner = requiredText(workerId, 'workerId');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const candidate = (await client.query(`
        SELECT * FROM billing_provider_actions
        WHERE provider=$1 AND provider_environment=$2
          AND (
            state='PENDING'
            OR (state='FAILED' AND next_attempt_at IS NOT NULL AND next_attempt_at <= now())
            OR (state='PROCESSING' AND processing_lease_until <= now())
          )
        ORDER BY created_at,id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `, [provider, environment])).rows[0];
      if (!candidate) {
        await client.query('COMMIT');
        return null;
      }
      const claimed = (await client.query(`
        UPDATE billing_provider_actions
        SET state='PROCESSING',
            attempt_count=attempt_count+1,
            processing_lease_owner=$2,
            processing_lease_until=now()+($3 * interval '1 millisecond'),
            next_attempt_at=NULL,
            last_error_code=NULL,
            updated_at=now()
        WHERE id=$1
        RETURNING *
      `, [candidate.id, owner, leaseMs])).rows[0];
      await client.query('COMMIT');
      return claimed;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function processNext({ workerId } = {}) {
    const owner = requiredText(workerId, 'workerId');
    const action = await claimNext(owner);
    if (!action) return null;

    try {
      if (action.action_type !== 'REVOKE_SUBSCRIPTION') {
        throw new BillingLifecycleError('Unknown provider action.', 'BILLING_ACTION_UNKNOWN');
      }
      // A crash can happen after Polar revokes but before SUCCEEDED is saved.
      // On lease recovery, verify the remote terminal state before issuing it again.
      const alreadyRevoked = Number(action.attempt_count) > 1 && typeof adapter.getSubscription === 'function'
        && alreadyRevokedAtProvider(await adapter.getSubscription(action.provider_subscription_id));
      if (!alreadyRevoked) await adapter.revokeSubscription({ subscriptionId: action.provider_subscription_id });
      return (await pool.query(`
        UPDATE billing_provider_actions
        SET state='SUCCEEDED',
            succeeded_at=now(),
            processing_lease_owner=NULL,
            processing_lease_until=NULL,
            next_attempt_at=NULL,
            last_error_code=NULL,
            updated_at=now()
        WHERE id=$1 AND state='PROCESSING' AND processing_lease_owner=$2
        RETURNING *
      `, [action.id, owner])).rows[0] || null;
    } catch (error) {
      // A deleted account cannot cancel by itself: its cancellation is retried until the provider accepts it.
      const canRetry = Number(action.attempt_count) < maxAttempts;
      const retryMs = retryDelay(action.attempt_count, retryBaseMs, retryMaxMs);
      const code = safeErrorCode(error, 'BILLING_PROVIDER_ACTION_FAILED');
      await pool.query(`
        UPDATE billing_provider_actions
        SET state='FAILED',
            processing_lease_owner=NULL,
            processing_lease_until=NULL,
            next_attempt_at=CASE WHEN $5 OR EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id=billing_provider_actions.user_id)
              THEN now()+($3::bigint * interval '1 millisecond') END,
            last_error_code=$4,
            updated_at=now()
        WHERE id=$1 AND state='PROCESSING' AND processing_lease_owner=$2
      `, [action.id, owner, retryMs, code, canRetry]);
      throw error;
    }
  }

  return Object.freeze({ provider, environment, claimNext, processNext });
}

module.exports = { createBillingProviderActionWorker };
