'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const RETRYABLE = new Set(['40P01', '40001']);
const MAX_ATTEMPTS = 3;
const LOCAL_TIMEOUTS = `SELECT set_config('lock_timeout', $1, true),
  set_config('statement_timeout', $2, true),
  set_config('idle_in_transaction_session_timeout', $3, true)`;
const WORK_STATEMENT = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE)\b/i;

function failure(code, cause) {
  return Object.assign(new Error(code, { cause }), { code });
}

// `pg` se carga solo aquí, cuando el ejecutor ya trabaja con un pool real: los ayudantes puros de este módulo
// (failure, requireRowCount, userWitness, deadlineQuery) los usan también el puerto de memoria de las pruebas y las guardas de
// regresión del job Web, que no instalan las dependencias de cloud-server.
function serverRejected(error) {
  const { DatabaseError } = require('pg');
  return error instanceof DatabaseError && error.severity === 'ERROR' && !/^(?:08|57P0)/.test(error.code);
}

function rejectedCommit(error) {
  // Only responses that prove the transaction was rejected qualify. 40003 (completion unknown) does not.
  return serverRejected(error) && (/^23/.test(error.code) || RETRYABLE.has(error.code));
}

function workFailure(error) {
  if (error?.message === error?.code && error?.code?.startsWith?.('IDENTITY_TX_')) return error;
  return Object.assign(failure('IDENTITY_TX_ABORTED', error), {
    code: error?.code ?? 'IDENTITY_TX_ABORTED', constraint: error?.constraint,
  });
}

function requireRowCount(result, expected) {
  if (!Number.isSafeInteger(expected) || expected < 0 || result?.rowCount !== expected) {
    throw failure('IDENTITY_TX_ABORTED');
  }
  return result;
}

async function withDeadline(ms, use) {
  const end = performance.now() + ms;
  const timeout = failure('IDENTITY_TX_TIMEOUT');
  let timer;
  let timedOut = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(timeout);
    }, ms);
  });
  const expired = () => timedOut || performance.now() >= end;
  function check() {
    if (expired()) throw timeout;
  }
  async function wait(pending) {
    const result = await Promise.race([pending, deadline]);
    check();
    return result;
  }
  try {
    return await use({ expired, check, wait, timeout });
  } finally {
    clearTimeout(timer);
  }
}

async function acquire(pool, budget) {
  budget.check();
  let client;
  let abandoned = false;
  try {
    return await budget.wait(Promise.resolve(pool.connect()).then(acquired => {
      if (abandoned) acquired.release();
      else client = acquired;
      return acquired;
    }));
  } catch (error) {
    abandoned = true;
    client?.release();
    if (budget.expired()) throw budget.timeout;
    throw failure('IDENTITY_TX_UNAVAILABLE', error);
  }
}

// A statement outside any transaction under the executor's rule. One deadline includes acquiring the
// client; past it the client is destroyed, never returned with its statement pending. Without it a hung connection keeps
// the request and its pool client forever (measured by corte-accounts-load.integration.cjs).
function deadlineQuery(pool, timeoutMs = 5000) {
  return (...args) => withDeadline(timeoutMs, async budget => {
    // As pool.query, a failure to connect reaches the caller as it is (its sqlState decides the answer and the alert);
    // only the deadline becomes IDENTITY_TX_TIMEOUT. A client that arrives after the deadline goes back unused.
    let abandoned = false;
    let client;
    try {
      client = await budget.wait(Promise.resolve(pool.connect()).then(acquired => {
        if (abandoned) acquired.release();
        return acquired;
      }));
    } catch (error) {
      abandoned = true;
      throw error;
    }
    let failed;
    try {
      const running = Promise.resolve(client.query(...args));
      running.catch(() => {});
      return await budget.wait(running);
    } catch (error) {
      failed = error;
      throw error;
    } finally {
      // As pg's own pool.query: an error, the deadline included, destroys the client.
      client.release(failed);
    }
  });
}

async function useTransaction(pool, budget, timeouts, commandId, work, witness) {
  const client = await acquire(pool, budget);
  let dirty = false;
  let open = false;
  let pending = 0;
  let completed = 0;
  let active = false;
  let committing = false;
  let value;
  let disconnected;
  const connectionLost = new Promise((_, reject) => { disconnected = reject; });
  void connectionLost.catch(() => {});
  // An idle-in-transaction termination can arrive while work is between queries.
  const onError = error => {
    dirty = true;
    disconnected(error);
  };
  client.on('error', onError);

  const wait = promise => budget.wait(Promise.race([promise, connectionLost]));
  async function query(sql) {
    budget.check();
    if (dirty) throw failure('IDENTITY_TX_ABORTED');
    try {
      if (sql === 'COMMIT') committing = true;
      return await wait(client.query(sql));
    } catch (error) {
      dirty ||= !serverRejected(error);
      throw error;
    }
  }
  const tx = Object.freeze({
    commandId,
    query(text, values) {
      if (!active || typeof text !== 'string' || !WORK_STATEMENT.test(text)) {
        const rejected = Promise.reject(failure('IDENTITY_TX_ABORTED'));
        // Late work may never await this promise; it still rejects for callers that do.
        void rejected.catch(() => {});
        return rejected;
      }
      // Extended protocol accepts one statement, including when the query has no parameters.
      pending++;
      const result = query({ text, values, queryMode: 'extended' }).then(result => {
        completed++;
        return result;
      }).finally(() => { pending--; });
      void result.catch(() => {});
      return result;
    },
  });

  async function readWitness() {
    // A custom witness must take the writer's lock in this transaction and return true after it completes.
    if (await witness.lock(tx) !== true || completed === 0 || pending) return null;
    return witness.read(tx);
  }

  async function rollback() {
    if (dirty || pending || budget.expired()) return false;
    try {
      if ((await query('ROLLBACK'))?.command !== 'ROLLBACK') return false;
      open = false;
      return true;
    } catch {
      return false;
    }
  }

  try {
    open = true;
    if ((await query('BEGIN ISOLATION LEVEL READ COMMITTED'))?.command !== 'BEGIN') {
      throw failure('IDENTITY_TX_ABORTED');
    }
    await query({ text: LOCAL_TIMEOUTS, values: timeouts });
    active = true;
    value = await wait(witness ? readWitness() : work(tx));
    active = false;
    if (pending || dirty) throw failure('IDENTITY_TX_ABORTED');
    if (witness) {
      if (!await rollback()) return { error: failure('IDENTITY_TX_ABORTED') };
      return { value };
    }
    const { command } = await query('COMMIT') ?? {};
    if (command === 'COMMIT') {
      open = false;
      return { value };
    }
    if (command === 'ROLLBACK') {
      open = false;
      return { error: failure('IDENTITY_TX_ABORTED') };
    }
    return { uncertain: true, value };
  } catch (error) {
    active = false;
    if (committing) {
      if (!budget.expired() && rejectedCommit(error)) {
        await rollback();
        return { error: Object.assign(failure('IDENTITY_TX_ABORTED', error), {
          sqlState: error.code, constraint: error.constraint,
        }) };
      }
      return { uncertain: true, value };
    }
    const rolledBack = await rollback();
    if (budget.expired()) throw budget.timeout;
    return { error: workFailure(error), retry: rolledBack && RETRYABLE.has(error?.code) };
  } finally {
    active = false;
    client.release(dirty || open || pending || budget.expired() ? failure('IDENTITY_TX_ABORTED') : undefined);
    client.removeListener('error', onError);
  }
}

function userWitness(userId) {
  return {
    async lock(tx) {
      const result = await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
      return result.rowCount === 1;
    },
    async read(tx) {
      const { rows } = await tx.query('SELECT identity_command_id FROM users WHERE id = $1', [userId]);
      return rows[0]?.identity_command_id ?? null;
    },
  };
}

function createIdentityTransactions({ pool }) {
  return {
    async run(work, {
      timeoutMs = 5000, lockTimeoutMs = 1000, statementTimeoutMs = 4000,
      idleTimeoutMs = 5000, witnessTimeoutMs = 1500, witness, maxAttempts = MAX_ATTEMPTS,
    } = {}) {
      const durations = [timeoutMs, lockTimeoutMs, statementTimeoutMs, idleTimeoutMs, witnessTimeoutMs];
      if (durations.some(ms => !Number.isInteger(ms) || ms < 1 || ms > 2_147_483_647)
          || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) {
        throw failure('IDENTITY_TX_ABORTED');
      }
      const timeouts = [lockTimeoutMs, statementTimeoutMs, idleTimeoutMs].map(ms => `${ms}ms`);
      let commandId;
      const outcome = await withDeadline(timeoutMs, async budget => {
        // A caller that retries on its own (at most 3 attempts per command) passes maxAttempts: 1.
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          commandId = randomUUID();
          const result = await useTransaction(pool, budget, timeouts, commandId, work);
          if (!result.retry || attempt === maxAttempts) return result;
        }
      });
      if (outcome.error) throw outcome.error;
      if (!outcome.uncertain) return outcome.value;
      if (typeof witness?.lock === 'function' && typeof witness.read === 'function') {
        try {
          const checked = await withDeadline(witnessTimeoutMs, budget => useTransaction(
            pool, budget, timeouts, commandId, null, witness,
          ));
          if (checked.value === commandId) return outcome.value;
        } catch {
          // Without positive evidence, keep the outcome indeterminate.
        }
      }
      throw failure('IDENTITY_COMMIT_INDETERMINATE');
    },
  };
}

module.exports = { createIdentityTransactions, deadlineQuery, requireRowCount, userWitness };
