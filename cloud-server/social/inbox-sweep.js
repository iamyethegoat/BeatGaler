'use strict';
// Ola 5 · hourly upkeep of the Inbox (ADR-0007; inbox.sweep says what it removes). It runs in the Cloud process, which
// single-cloud-guard keeps unique, so only one sweep runs. A pass that fails is logged and the next one still runs on time.
// → stop(): the Cloud calls it before closing PostgreSQL.
const { startPeriodicPass } = require('../periodic-pass');

function startInboxSweep({ inbox, intervalMs = 3_600_000, stopMs, log = () => {} } = {}) {
  if (!inbox || typeof inbox.sweep !== 'function') throw new Error('the Inbox sweep needs an inbox');
  return startPeriodicPass({ intervalMs, stopMs, run: () => inbox.sweep().then(
    (removed) => log('inbox-sweep', removed),
    (error) => log('inbox-sweep-failed', { code: (error && error.code) || 'UNEXPECTED' }),
  ) });
}

module.exports = { startInboxSweep };
