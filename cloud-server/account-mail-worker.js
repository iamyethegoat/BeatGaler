'use strict';

const { performance } = require('node:perf_hooks');
const { recordError } = require('./error-log');
const { failure } = require('./identity-command');
const { formatManualCode } = require('./pending-signup-runtime');

const CLEANUP_EVERY_MS = 60_000;

function retryDelay(attempt) {
  const power = Math.max(0, Math.min(6, Number(attempt || 1) - 1));
  return Math.min(60 * 60 * 1000, 60_000 * (2 ** power));
}

// The worker's `send` over the mail provider. `null` keeps the worker to its cleanup only. The signup code travels in the outbox
// as its six digits and reaches the mail as in main, `NNN-NNN` (verify accepts both).
function createMailSender(notifier) {
  if (typeof notifier !== 'function') return null;
  return async ({ id, kind, secret }, { signal }) => {
    const signup = kind === 'signup_verification';
    // `id` (the outbox row) is the same in every retry: the provider uses it as its idempotency key.
    const sending = notifier({ kind: signup ? 'email_verification' : kind, to: secret?.email,
      token: signup ? formatManualCode(secret?.manual_code) : secret?.token, idempotency_key: id }, { signal });
    await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(failure('SES_TIMEOUT'));
      signal?.addEventListener('abort', () => reject(failure('SES_TIMEOUT')), { once: true });
      sending.then(resolve, reject);
    });
  };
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
  // Not at boot: nothing waits for the cleanup, and there it competed with the start (a slow machine missed its 5 s deadline).
  let cleanupAt = now() + CLEANUP_EVERY_MS;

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
      cleanupAt = now() + CLEANUP_EVERY_MS;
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

module.exports = { createMailSender, retryDelay, startAccountMailWorker };
