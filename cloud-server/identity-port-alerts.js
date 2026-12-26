'use strict';

// The port raises `IDENTITY_PORT_UNEXPECTED` with `{ sqlState, constraint }` on every request
// that meets an unexpected SQL error; with PostgreSQL down that is every request. This limiter forwards the first alert of
// each (event, sqlState, constraint) in a window and counts the rest; the count leaves with the next alert of that key
// after the window, or with `flush()`. It keeps only whitelisted fields, never throws and never delays the caller.

const { performance } = require('node:perf_hooks');

const SQLSTATE = /^[0-9A-Z]{5}$/;
const CONSTRAINT = /^[a-z_][a-z0-9_]{0,62}$/;
const EVENT = /^[A-Z][A-Z0-9_]{0,63}$/;
const OVERFLOW = 'IDENTITY_PORT_ALERTS_OVERFLOW';

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function clean(value) {
  // The mail worker and the public delivery raise a bare code (`alert('ACCOUNT_MAIL_SEND_FAILED')`); the port an object.
  const event = typeof value === 'string' ? { event: value } : value;
  const name = matches(EVENT, event?.event) ? event.event : 'IDENTITY_PORT_UNEXPECTED';
  const sqlState = matches(SQLSTATE, event?.sqlState) ? event.sqlState : null;
  const constraint = matches(CONSTRAINT, event?.constraint) ? event.constraint : null;
  return { event: name, sqlState, constraint };
}

function createPortAlerts({ sink, windowMs = 60_000, maxKeys = 64, now = () => performance.now() } = {}) {
  if (typeof sink !== 'function') throw new TypeError('Port alerts require a sink.');
  if (!Number.isSafeInteger(windowMs) || windowMs < 1 || !Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw new TypeError('Port alerts require a positive window and key limit.');
  }
  const windows = new Map();

  function emit(entry, suppressed) {
    try {
      sink({ ...entry.fields, suppressed });
    } catch { /* an alert never changes the answer */ }
  }

  function alert(event) {
    try {
      let fields = clean(event);
      let key = `${fields.event}|${fields.sqlState ?? ''}|${fields.constraint ?? ''}`;
      if (!windows.has(key) && windows.size >= maxKeys) {
        fields = { event: OVERFLOW, sqlState: null, constraint: null };
        key = OVERFLOW;
      }
      const at = now();
      const entry = windows.get(key);
      if (entry && at - entry.since < windowMs) {
        entry.suppressed += 1;
        return;
      }
      windows.set(key, { fields, since: at, suppressed: 0 });
      emit({ fields }, entry?.suppressed ?? 0);
    } catch { /* never throws */ }
  }

  // Reports what each window suppressed and starts over.
  function flush() {
    for (const entry of windows.values()) if (entry.suppressed > 0) emit(entry, entry.suppressed);
    windows.clear();
  }

  return Object.freeze({ alert, flush });
}

module.exports = { createPortAlerts };
