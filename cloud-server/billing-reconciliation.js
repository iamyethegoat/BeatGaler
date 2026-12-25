'use strict';

// Compares what Polar says about a user with what BeatGaler has stored and applies the difference, for anything a lost or late
// event left behind. What cannot be decided safely is written down as an open exception and changes nothing.

const { createExternalWaitLock } = require('./postgres-external-wait');

const { readUserAccess } = require('./access-runtime');
const { createBillingLifecycle } = require('./billing-lifecycle');
const { orderProjection } = require('./billing-provider-records');
const { optionalText, billingId, createBillingSafeLogger, safeErrorCode, writeBillingAuditEvent } = require('./billing-safe-log');
const {
  BillingReconciliationError,
  requiredText,
  normalizeListResult,
  subId,
  customerId,
  selectSubscription,
  safeSubscriptionSnapshot,
  safeOrderSnapshot,
  readLocal,
  fingerprint,
  auditState,
  providerAudit,
  eventTime,
  context,
  orderTime,
  reasonFor,
} = require('./billing-reconciliation-snapshot');

const DEFAULT_PENDING_LIMIT = 50;
const DEFAULT_SWEEP_LIMIT = 100;
const MAX_SWEEP_LIMIT = 500;
const RANK = Object.freeze({ free: 0, paid_entry: 1, highest_paid: 2 });

function validLimit(value, fallback) {
  const number = value == null ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_SWEEP_LIMIT) throw new BillingReconciliationError('Reconciliation limit is invalid.', 'BILLING_RECONCILIATION_INVALID');
  return number;
}

function createBillingReconciliationService({ pool, externalWaitPool, adapter, lifecycle = null, logger = null } = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') throw new BillingReconciliationError('PostgreSQL pool is required.', 'BILLING_RECONCILIATION_CONFIG_INVALID');
  if (typeof externalWaitPool?.connect !== 'function') throw new BillingReconciliationError('External wait pool is required.', 'BILLING_RECONCILIATION_CONFIG_INVALID');
  if (!adapter || typeof adapter.listSubscriptionsForUser !== 'function' || typeof adapter.listOrdersForUser !== 'function') {
    throw new BillingReconciliationError('Provider discovery primitives are required.', 'BILLING_RECONCILIATION_CONFIG_INVALID');
  }
  const billingLifecycle = lifecycle || createBillingLifecycle({ adapter });
  const provider = requiredText(adapter.provider, 'adapter provider');
  const environment = requiredText(adapter.environment, 'adapter environment');
  const catalog = adapter.catalog;
  const safeLogger = logger || createBillingSafeLogger();

  async function exception({ userId, operationId, reason, providerSnapshot = {}, localSnapshot = {}, errorCode = null }, client) {
    const exceptionKey = billingId('billing_reconcile_exception', provider, environment, userId, reason);
    const scoped = { provider, environment, ...providerAudit(providerSnapshot) };
    const lastError = errorCode ? `code:${safeErrorCode({ code: errorCode })}` : null;
    try {
      await client.query('BEGIN');
      const { rows: [saved] } = await client.query(`
        INSERT INTO billing_reconciliation_exceptions(
          exception_key,user_id,provider_customer_id,provider_subscription_id,reason,provider_snapshot,local_snapshot,
          state,attempt_count,last_error,created_at,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,'OPEN',1,$8,now(),now())
        ON CONFLICT(exception_key) DO UPDATE SET provider_customer_id=EXCLUDED.provider_customer_id,
          provider_subscription_id=EXCLUDED.provider_subscription_id,reason=EXCLUDED.reason,
          provider_snapshot=EXCLUDED.provider_snapshot,local_snapshot=EXCLUDED.local_snapshot,state='OPEN',
          attempt_count=CASE WHEN billing_reconciliation_exceptions.state='OPEN' THEN billing_reconciliation_exceptions.attempt_count+1 ELSE 1 END,
          last_error=EXCLUDED.last_error,resolved_at=NULL,updated_at=now()
        RETURNING attempt_count
      `, [exceptionKey, userId, providerSnapshot?.subscription?.customerId || null,
        providerSnapshot?.subscription?.subscriptionId || null, reason, JSON.stringify(scoped), JSON.stringify(auditState(localSnapshot)), lastError]);
      const details = { userId, operationId, provider, environment, reason, errorCode, exceptionKey,
        previousState: auditState(localSnapshot), nextState: providerAudit(providerSnapshot) };
      // The same exception seen again is one more attempt, not one more audit row.
      if (saved.attempt_count === 1) await writeBillingAuditEvent(client, 'reconciliation_mismatch', details);
      await client.query('COMMIT');
      safeLogger.emit('reconciliation_mismatch', details);
      return { exceptionKey, isNew: saved.attempt_count === 1 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }

  async function resolveExceptions(client, userId) {
    await client.query(`
      UPDATE billing_reconciliation_exceptions SET state='RESOLVED',resolved_at=now(),last_error=NULL,updated_at=now()
      WHERE user_id=$1 AND provider_snapshot->>'provider'=$2 AND provider_snapshot->>'environment'=$3 AND state='OPEN'
    `, [userId, provider, environment]);
  }

  async function reconcileLocked({ userId, reconciliationId, mode = 'manual', now = new Date() }, client) {
    const uid = requiredText(userId, 'userId');
    const operationId = requiredText(reconciliationId, 'reconciliationId');
    const started = Date.now();
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
    let rawSubscriptions;
    let rawOrders;
    try {
      [rawSubscriptions, rawOrders] = await Promise.all([
        adapter.listSubscriptionsForUser({ userId: uid, limit: 100 }),
        adapter.listOrdersForUser({ userId: uid, limit: 100 }),
      ]);
    } catch (error) {
      const errorCode = safeErrorCode(error, 'BILLING_PROVIDER_UNAVAILABLE');
      const details = { userId: uid, operationId, provider, environment, mode, reason: 'PROVIDER_UNAVAILABLE', errorCode, durationMs: Date.now() - started };
      const local = await readLocal(client, uid, provider, environment);
      const { isNew } = await exception({ userId: uid, operationId, reason: 'PROVIDER_UNAVAILABLE', localSnapshot: local, errorCode }, client);
      if (isNew) await writeBillingAuditEvent(client, 'reconciliation_failed', details);
      safeLogger.emit('reconciliation_failed', details);
      throw new BillingReconciliationError('Provider reconciliation lookup failed.', 'BILLING_PROVIDER_UNAVAILABLE', error);
    }

    let subscriptions;
    let orders;
    try {
      const a = normalizeListResult(rawSubscriptions, 'Subscription');
      const b = normalizeListResult(rawOrders, 'Order');
      if (a.truncated || b.truncated) throw new BillingReconciliationError('Provider result was truncated.', 'BILLING_PROVIDER_RESULT_TRUNCATED');
      subscriptions = a.items;
      orders = b.items;
    } catch (error) {
      const local = await readLocal(client, uid, provider, environment);
      const errorCode = safeErrorCode(error, 'BILLING_PROVIDER_SNAPSHOT_INVALID');
      const why = error?.code === 'BILLING_PROVIDER_RESULT_TRUNCATED' ? 'PROVIDER_RESULT_TRUNCATED' : 'PROVIDER_STATE_AMBIGUOUS';
      const { exceptionKey } = await exception({ userId: uid, operationId, reason: why, localSnapshot: local, errorCode }, client);
      return { reconciled: false, divergent: true, repairable: false, reason: why, exceptionKey, entitlementGranted: false };
    }

    const localBefore = await readLocal(client, uid, provider, environment);
    if (localBefore.subscription &&
        ((localBefore.subscription.provider && localBefore.subscription.provider !== provider) ||
         (localBefore.subscription.provider_environment && localBefore.subscription.provider_environment !== environment))) {
      const reason = 'BINDING_CONTRADICTION';
      const { exceptionKey } = await exception({ userId: uid, operationId, reason, localSnapshot: localBefore }, client);
      return { reconciled: false, divergent: true, repairable: false, reason, exceptionKey, entitlementGranted: false };
    }
    const localSubId = optionalText(localBefore.subscription?.provider_subscription_id);
    if (localSubId && !subscriptions.some(row => subId(row) === localSubId)) {
      const reason = 'PROVIDER_SUBSCRIPTION_MISSING';
      const { exceptionKey } = await exception({ userId: uid, operationId, reason, localSnapshot: localBefore }, client);
      return { reconciled: false, divergent: true, repairable: false, reason, exceptionKey, entitlementGranted: false };
    }
    const selected = selectSubscription(subscriptions, localSubId, nowIso);
    if (selected.ambiguous) {
      const { exceptionKey } = await exception({ userId: uid, operationId, reason: selected.reason,
        providerSnapshot: { subscription: null, orders: [], count: subscriptions.length }, localSnapshot: localBefore }, client);
      return { reconciled: false, divergent: true, repairable: false, reason: selected.reason, exceptionKey, entitlementGranted: false };
    }
    if (!selected.subscription) {
      if (localSubId) {
        const why = 'PROVIDER_SUBSCRIPTION_MISSING';
        const { exceptionKey } = await exception({ userId: uid, operationId, reason: why,
          providerSnapshot: { subscription: null, orders: [], count: subscriptions.length }, localSnapshot: localBefore }, client);
        return { reconciled: false, divergent: true, repairable: false, reason: why, exceptionKey, entitlementGranted: false };
      }
      const uncertainCheckout = (await client.query(`SELECT 1 FROM billing_checkout_requests WHERE user_id=$1 AND provider=$2 AND provider_environment=$3 AND state IN ('CREATING','AMBIGUOUS') LIMIT 1`, [uid, provider, environment])).rowCount;
      if (uncertainCheckout || orders.length || selected.historicalOnly) {
        const reason = 'PROVIDER_STATE_AMBIGUOUS';
        const { exceptionKey } = await exception({ userId: uid, operationId, reason, localSnapshot: localBefore }, client);
        return { reconciled: false, divergent: true, repairable: false, reason, exceptionKey, entitlementGranted: false };
      }
      try { await client.query('BEGIN'); await resolveExceptions(client, uid); await client.query('COMMIT'); }
      catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      return { reconciled: true, divergent: false, repaired: false, accessChanged: false, entitlementGranted: false };
    }

    const chosenId = subId(selected.subscription);
    const relevantOrders = orders.filter(order => optionalText(order?.subscription_id) === chosenId).sort((a, b) => orderTime(b) - orderTime(a));
    let bundle;
    try {
      if (subscriptions.some(row => !subId(row) || !customerId(row)) ||
          new Set(subscriptions.map(subId)).size !== subscriptions.length ||
          orders.some(row => !optionalText(row?.id) || !optionalText(row?.subscription_id) || !customerId(row)) ||
          new Set(orders.map(row => row.id)).size !== orders.length) {
        throw new BillingReconciliationError('Provider identities are ambiguous.', 'BILLING_PROVIDER_SNAPSHOT_INVALID');
      }
      bundle = { subscription: safeSubscriptionSnapshot(selected.subscription, catalog), orders: relevantOrders.map(order => safeOrderSnapshot(order, catalog)) };
    } catch (error) {
      const why = reasonFor(error) || 'PROVIDER_STATE_AMBIGUOUS';
      const { exceptionKey } = await exception({ userId: uid, operationId, reason: why, localSnapshot: localBefore,
        errorCode: safeErrorCode(error, 'BILLING_PROVIDER_SNAPSHOT_INVALID') }, client);
      return { reconciled: false, divergent: true, repairable: false, reason: why, exceptionKey, entitlementGranted: false };
    }

    const incomingCustomer = bundle.subscription?.customerId;
    const localCustomer = optionalText(localBefore.customer?.provider_customer_id || localBefore.subscription?.provider_customer_id);
    const orderBindingConflict = bundle.orders.some(order => order.customerId && incomingCustomer && order.customerId !== incomingCustomer);
    const externalBindingConflict = [selected.subscription, ...relevantOrders].some(row => {
      const external = optionalText(row?.external_customer_id || row?.customer?.external_id);
      return external && external !== uid;
    }) || (localBefore.customer?.external_id && localBefore.customer.external_id !== uid);
    if (orderBindingConflict || externalBindingConflict || (localCustomer && incomingCustomer && localCustomer !== incomingCustomer)) {
      const why = 'BINDING_CONTRADICTION';
      const { exceptionKey } = await exception({ userId: uid, operationId, reason: why, providerSnapshot: bundle, localSnapshot: localBefore }, client);
      return { reconciled: false, divergent: true, repairable: false, reason: why, exceptionKey, entitlementGranted: false };
    }

    let before;
    let after;
    let accessBefore;
    let accessAfter;
    let repaired = false;
    try {
      await client.query('BEGIN');
      if (incomingCustomer) {
        const owner = (await client.query(`SELECT user_id FROM billing_customers WHERE provider=$1 AND provider_environment=$2 AND provider_customer_id=$3 LIMIT 1`, [provider, environment, incomingCustomer])).rows[0];
        if (owner && owner.user_id !== uid) throw new BillingReconciliationError('Provider binding belongs to another user.', 'BILLING_RECONCILIATION_BINDING_CONFLICT');
      }
      const subscriptionOwner = (await client.query('SELECT user_id FROM billing_subscription_state WHERE provider=$1 AND provider_environment=$2 AND provider_subscription_id=$3', [provider, environment, chosenId])).rows[0];
      if (subscriptionOwner && subscriptionOwner.user_id !== uid) throw new BillingReconciliationError('Subscription belongs to another user.', 'BILLING_RECONCILIATION_BINDING_CONFLICT');
      // Establish the newest paid coverage before evaluating historical refunds.
      // Otherwise an old refund can enqueue a revoke for a renewal in this batch.
      const projectionOrders = relevantOrders.filter(order => !orderProjection(order).fullRefund)
        .concat(relevantOrders.filter(order => orderProjection(order).fullRefund));
      for (const order of projectionOrders) {
        const bound = (await client.query(`
          SELECT user_id FROM billing_payments WHERE provider=$1 AND provider_environment=$2 AND provider_order_id=$3
          UNION SELECT user_id FROM billing_checkout_requests WHERE provider=$1 AND provider_environment=$2 AND provider_checkout_id=$4
        `, [provider, environment, order.id, optionalText(order.checkout_id)])).rows;
        if (bound.some(row => row.user_id !== uid)) throw new BillingReconciliationError('Order binding belongs to another user.', 'BILLING_RECONCILIATION_BINDING_CONFLICT');
      }
      before = await readLocal(client, uid, provider, environment);
      accessBefore = (await readUserAccess(client, uid, () => nowIso)).access;
      const beforeFingerprint = fingerprint(before);
      for (const order of projectionOrders) {
        const orderId = requiredText(order?.id, 'provider order id');
        await billingLifecycle.handlers['order.updated'].apply(client,
          context(uid, provider, environment, 'order.updated', orderId, eventTime(order, nowIso)), { order, subscription: selected.subscription });
      }
      // Apply the fresh subscription last: an old paid Order must not erase the
      // current past_due/grace or pending renewal state from the same snapshot.
      await billingLifecycle.handlers['subscription.updated'].apply(client,
        context(uid, provider, environment, 'subscription.updated', chosenId, eventTime(selected.subscription, nowIso)), selected.subscription);
      after = await readLocal(client, uid, provider, environment);
      accessAfter = (await readUserAccess(client, uid, () => nowIso)).access;
      repaired = beforeFingerprint !== fingerprint(after);
      if (repaired) {
        const details = { userId: uid, operationId, provider, environment, mode, reason: 'PROVIDER_FACTS_DIFFERED',
          repairKind: 'AUTHORITATIVE_PROVIDER_PROJECTION', previousState: auditState(before), nextState: auditState(after), durationMs: Date.now() - started };
        await writeBillingAuditEvent(client, 'reconciliation_mismatch', details);
        await writeBillingAuditEvent(client, 'reconciliation_repaired', details);
      }
      await resolveExceptions(client, uid);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      const why = error?.code === 'BILLING_RECONCILIATION_BINDING_CONFLICT' ? 'BINDING_CONTRADICTION' : (reasonFor(error) || 'PROVIDER_STATE_AMBIGUOUS');
      const { exceptionKey } = await exception({ userId: uid, operationId, reason: why, providerSnapshot: bundle, localSnapshot: before || localBefore,
        errorCode: safeErrorCode(error, 'BILLING_RECONCILIATION_APPLY_FAILED') }, client);
      return { reconciled: false, divergent: true, repairable: false, reason: why, exceptionKey, entitlementGranted: false };
    }

    if (repaired) {
      const details = { userId: uid, operationId, provider, environment, mode, reason: 'PROVIDER_FACTS_DIFFERED',
        repairKind: 'AUTHORITATIVE_PROVIDER_PROJECTION', previousState: auditState(before), nextState: auditState(after), durationMs: Date.now() - started };
      safeLogger.emit('reconciliation_mismatch', details);
      safeLogger.emit('reconciliation_repaired', details);
    }
    const beforeRank = RANK[accessBefore?.effectivePlanId] ?? 0;
    const afterRank = RANK[accessAfter?.effectivePlanId] ?? 0;
    return { reconciled: true, divergent: repaired, repaired, accessChanged: accessBefore?.effectivePlanId !== accessAfter?.effectivePlanId,
      effectivePlanBefore: accessBefore?.effectivePlanId || 'free', effectivePlanAfter: accessAfter?.effectivePlanId || 'free', entitlementGranted: afterRank > beforeRank };
  }

  const withUserLock = createExternalWaitLock(externalWaitPool, 'hashtextextended($1, 0)');

  async function reconcileUser(options = {}) {
    const uid = requiredText(options.userId, 'userId');
    // Same session lock as the inbox, held across discovery and the repair.
    return withUserLock(`beatgaler:billing-user:${uid}`, async client => {
      if (!(await client.query('SELECT 1 FROM users WHERE id=$1', [uid])).rowCount) {
        throw new BillingReconciliationError('BeatGaler user does not exist.', 'BILLING_RECONCILIATION_USER_UNKNOWN');
      }
      return reconcileLocked(options, client);
    });
  }

  async function runSweep(candidates, runId, mode, shouldContinue) {
    const summary = { checkedCount: 0, repairedCount: 0, exceptionCount: 0, failedCount: 0 };
    for (const uid of candidates) {
      if (!shouldContinue()) break;
      try {
        const result = await reconcileUser({ userId: uid, reconciliationId: `${runId}:${uid}`, mode });
        summary.checkedCount += 1;
        if (result.repaired) summary.repairedCount += 1;
        if (result.divergent && !result.repaired) summary.exceptionCount += 1;
      } catch (_) { summary.checkedCount += 1; summary.failedCount += 1; }
      summary.lastUserId = uid;
    }
    safeLogger.emit('reconciliation_sweep_completed', { operationId: runId, provider, environment, mode, ...summary });
    return summary;
  }

  // A user with an open exception waits 1, 3, 7 and then 15 minutes between attempts, whatever else lists them.
  async function runPendingSweep({ cursor = null, limit = DEFAULT_PENDING_LIMIT, sweepId = null, shouldContinue = () => true } = {}) {
    const max = validLimit(limit, DEFAULT_PENDING_LIMIT);
    const runId = optionalText(sweepId) || billingId('billing_pending_sweep', provider, environment, new Date().toISOString());
    const candidates = (await pool.query(`
      SELECT DISTINCT user_id FROM (
        SELECT user_id FROM billing_checkout_requests WHERE provider=$1 AND provider_environment=$2
          AND (state IN ('CREATING','OPEN','AMBIGUOUS') OR (last_error_code='BILLING_CHECKOUT_REPLACED' AND updated_at > now() - interval '48 hours'))
        UNION SELECT user_id FROM billing_subscription_state WHERE provider=$1 AND provider_environment=$2 AND status IN ('past_due','unpaid','incomplete')
        UNION SELECT resolved_user_id AS user_id FROM billing_webhook_events WHERE provider=$1 AND provider_environment=$2 AND state='FAILED' AND resolved_user_id IS NOT NULL
        UNION SELECT user_id FROM billing_reconciliation_exceptions WHERE state='OPEN' AND provider_snapshot->>'provider'=$1 AND provider_snapshot->>'environment'=$2
      ) q WHERE user_id>$4 AND NOT EXISTS (
        SELECT 1 FROM billing_reconciliation_exceptions e WHERE e.user_id=q.user_id AND e.state='OPEN'
          AND e.provider_snapshot->>'provider'=$1 AND e.provider_snapshot->>'environment'=$2
          AND e.updated_at > now() - least(15, power(2, least(e.attempt_count, 4)) - 1) * interval '1 minute'
      ) ORDER BY user_id LIMIT $3
    `, [provider, environment, max, optionalText(cursor) || ''])).rows.map(row => row.user_id);
    const { lastUserId, ...summary } = await runSweep(candidates, runId, 'pending', shouldContinue);
    return Object.freeze({ sweepId: runId, nextCursor: summary.checkedCount < candidates.length || candidates.length === max ? lastUserId || cursor : null, ...summary });
  }

  async function runCommercialSweep({ cursor = null, limit = DEFAULT_SWEEP_LIMIT, sweepId = null, shouldContinue = () => true } = {}) {
    const max = validLimit(limit, DEFAULT_SWEEP_LIMIT);
    const after = optionalText(cursor) || '';
    const runId = optionalText(sweepId) || billingId('billing_commercial_sweep', provider, environment, new Date().toISOString());
    const rows = (await pool.query(`SELECT user_id FROM billing_customers WHERE provider=$1 AND provider_environment=$2 AND user_id>$3 ORDER BY user_id LIMIT $4`, [provider, environment, after, max])).rows;
    const { lastUserId, ...summary } = await runSweep(rows.map(row => row.user_id), runId, 'daily', shouldContinue);
    return Object.freeze({ sweepId: runId, nextCursor: summary.checkedCount < rows.length || rows.length === max ? lastUserId || cursor : null, ...summary });
  }

  return Object.freeze({ provider, environment, reconcile: reconcileUser, reconcileUser, runPendingSweep, runCommercialSweep });
}

module.exports = {
  MAX_SWEEP_LIMIT,
  createBillingReconciliationService,
};
