'use strict';

const crypto = require('crypto');
const { createBillingLifecycle } = require('./billing-lifecycle');
const { createBillingProviderActionWorker } = require('./billing-provider-actions');
const { createReferralRewardWorker } = require('./billing-referral-rewards');

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_BATCH_SIZE = 25;

function createLifecycleWorker({ pool, adapter, inbox, pollMs = DEFAULT_POLL_MS, batchSize = DEFAULT_BATCH_SIZE,
  onError = () => {}, onProcessed = () => {}, lifecycleFactory = createBillingLifecycle,
  actionWorkerFactory = createBillingProviderActionWorker, referralWorkerFactory = createReferralRewardWorker } = {}) {
  if (!pool || !inbox || inbox.provider !== 'polar' || adapter?.provider !== 'polar' ||
      !['sandbox', 'production'].includes(adapter.environment) || inbox.environment !== adapter.environment ||
      !Number.isInteger(pollMs) || pollMs < 100 || !Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error('BILLING_LIFECYCLE_RUNTIME_CONFIG_INVALID');
  }
  const lifecycle = lifecycleFactory({ adapter });
  const actions = actionWorkerFactory({ pool, adapter });
  // Meses gratis por invitar (0115): solo con un adaptador que sepa mover el cobro; sin él quedan pendientes.
  const referrals = typeof adapter.rescheduleSubscriptionRenewal === 'function' ? referralWorkerFactory({ pool, adapter }) : null;
  const workerId = `lifecycle_${crypto.randomUUID()}`;
  let running = false;
  let timer = null;
  let active = null;

  function report(area, code) {
    const safe = /^[A-Z0-9_:-]{1,128}$/.test(String(code || '')) ? code : 'BILLING_WORKER_FAILED';
    try { onError(area, safe); } catch (_) {}
  }

  async function pumpOnce() {
    let events = 0;
    let providerActions = 0;
    for (; events < batchSize && running; events += 1) {
      let result;
      try { result = await inbox.processNext({ workerId, handlers: lifecycle.handlers }); }
      catch (error) { report('inbox', error?.code || 'BILLING_LIFECYCLE_PROCESS_FAILED'); break; }
      if (!result) break;
      // The inbox hands each event over once, after its transaction committed. An observer never stops the pump.
      try { onProcessed(result); } catch (_) {}
    }
    for (; providerActions < batchSize && running; providerActions += 1) {
      let result;
      try { result = await actions.processNext({ workerId }); }
      catch (error) { report('action', error?.code || 'BILLING_ACTION_PROCESS_FAILED'); break; }
      if (!result) break;
    }
    for (let rewards = 0; referrals && rewards < batchSize && running; rewards += 1) {
      let result;
      try { result = await referrals.processNext(); }
      catch (error) { report('referral', error?.code || 'BILLING_REFERRAL_REWARD_FAILED'); break; }
      if (!result) break;
    }
    return { events, providerActions };
  }

  function schedule() {
    if (!running) return;
    timer = setTimeout(() => {
      timer = null;
      active = pumpOnce()
        .catch(error => report('poll', error?.code || 'BILLING_LIFECYCLE_POLL_FAILED'))
        .finally(() => { active = null; schedule(); });
    }, pollMs);
    timer.unref?.();
  }

  function start() {
    if (running) return;
    running = true;
    schedule();
  }

  async function stop() {
    running = false;
    if (timer) clearTimeout(timer);
    timer = null;
    if (active) await active;
  }

  return Object.freeze({ lifecycle, actions, start, stop, pumpOnce,
    status: () => ({ running, active: Boolean(active) }),
  });
}

let worker = null;
let failureCode = 'BILLING_LIFECYCLE_NOT_INITIALIZED';

function configure(options) {
  worker = null;
  failureCode = 'BILLING_LIFECYCLE_UNAVAILABLE';
  try {
    worker = createLifecycleWorker(options);
    failureCode = null;
  } catch (_) {}
  return status();
}

function status() { return Object.freeze({ ready: Boolean(worker), running: Boolean(worker?.status().running), failureCode }); }
function start() { if (worker) worker.start(); return status(); }
async function stop() { if (worker) await worker.stop(); return status(); }

module.exports = { createLifecycleWorker, configure, status, start, stop };
