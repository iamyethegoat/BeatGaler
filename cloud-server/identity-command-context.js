'use strict';

// The context of one port command: who carries its seal, its deadline and how many transactions it may still open.

const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const { failure } = require('./identity-command');

// One deadline and one attempt counter per port command. Providers and signups retry through retryIdentityCommand, so each of
// their transactions runs once (maxAttempts: 1) on what is left of the command's deadline.
const commandBudget = new AsyncLocalStorage();
const MAX_COMMAND_ATTEMPTS = 3;

// Opens the command context of one port call: its seal target, its deadline and its attempt counter.
function inCommand({ seal = false, user = null, timeoutMs = 5000, sessionEvidence = true } = {}, start) {
  return commandBudget.run({ attempts: 0, seal, user, timeoutMs, sessionEvidence,
    deadlineAt: performance.now() + timeoutMs },
    () => Promise.resolve().then(start));
}

function attemptOptions(commandOptions) {
  const context = commandBudget.getStore();
  if (!context) return { ...commandOptions, maxAttempts: 1 };
  context.attempts += 1;
  if (context.attempts > MAX_COMMAND_ATTEMPTS) throw failure('IDENTITY_TX_UNAVAILABLE');
  const remaining = Math.floor(context.deadlineAt - performance.now());
  if (remaining < 1) throw failure('IDENTITY_TX_TIMEOUT');
  return { ...commandOptions, maxAttempts: 1, timeoutMs: Math.min(context.timeoutMs, remaining) };
}

module.exports = { MAX_COMMAND_ATTEMPTS, attemptOptions, commandBudget, inCommand };
