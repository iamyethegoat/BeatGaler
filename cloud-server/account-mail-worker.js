'use strict';

const { performance } = require('node:perf_hooks');
const { recordError } = require('./error-log');

function retryDelay(attempt) {
  const power = Math.max(0, Math.min(6, Number(attempt || 1) - 1));
  return Math.min(60 * 60 * 1000, 60_000 * (2 ** power));
}

function startAccountMailWorker({ accounts, send, clearExpiredSetups, alert = () => {},
  intervalMs = 2000, now = () => performance.now(), timeoutSignal = AbortSignal.timeout,
} = {}) {
  if (typeof accounts?.cleanup !== 'function' || typeof clearExpiredSetups !== 'function' ||
      (send != null && (typeof send !== 'function' || typeof accounts.claimDelivery !== 'function' ||
        typeof accounts.completeDelivery !== 'function'))) {
    throw new TypeError('Account mail worker requires the account port and setup cleanup');
  }
  let stopped = false;
  let timer;
  let active;
  let cleanupAt = -Infinity;

  function report(code, error) {
    recordError('account-mail', error, { event: code });
    try { alert(code); } catch { /* Alerting does not change process or delivery state. */ }
  }

  async function deliver() {
    const claimed = await accounts.claimDelivery();
    if (!claimed || stopped) return;
    const signal = timeoutSignal(20_000);
    let abort;
    const timedOut = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
    let ok = false;
    try {
      await Promise.race([
        timedOut,
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return send({ id: claimed.id, kind: claimed.kind, secret: claimed.secret },{ signal, sesTimeoutMs: 10_000 });
        }),
      ]);
      ok = true;
    } catch (error) {
      report('ACCOUNT_MAIL_SEND_FAILED', error);
    } finally {
      signal.removeEventListener('abort', abort);
    }
    await accounts.completeDelivery(claimed, { ok });
  }

  async function tick() {
    if (now() >= cleanupAt) {
      cleanupAt = now() + 60_000;
      try { clearExpiredSetups(); } catch (error) { report('ACCOUNT_MFA_CLEANUP_FAILED', error); }
      try { await accounts.cleanup(); } catch (error) { report('ACCOUNT_TOKEN_CLEANUP_FAILED', error); }
    }
    if (!stopped && send) {
      try { await deliver(); } catch (error) { report('ACCOUNT_MAIL_PORT_FAILED', error); }
    }
  }

  function schedule(delay) {
    timer = setTimeout(() => {
      active = tick().finally(() => {
        active = null;
        if (!stopped) schedule(intervalMs);
      });
    }, delay);
    timer.unref();
  }

  schedule(0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return active ?? Promise.resolve();
    },
  };
}

module.exports = { retryDelay, startAccountMailWorker };
