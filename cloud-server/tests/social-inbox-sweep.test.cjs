'use strict';
// Ola 5 · S8: the hourly Inbox sweep as the Cloud runs it (social/inbox-sweep.js over periodic-pass.js), with a short interval and a
// recording inbox. Covers: one pass at a time, on schedule; a failing pass is logged and the next still runs; stop() cancels the timer
// and waits for the pass in flight, but never longer than stopMs.
const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { startInboxSweep } = require('../social/inbox-sweep');

const until = async (done) => { while (!done()) await sleep(2); };

test('the sweep runs on schedule, one pass at a time, and logs what each pass removed or why it failed', async () => {
  const logs = [];
  let passes = 0; let open = 0; let overlapped = false;
  const inbox = { async sweep() {
    passes += 1; open += 1; overlapped ||= open > 1;
    await sleep(10);
    open -= 1;
    if (passes === 2) throw Object.assign(new Error('db down'), { code: 'CATALOG_UNAVAILABLE' });
    if (passes === 3) throw new Error('no code');
    return { expired: passes, trimmed: 0, requestsExpired: 0, requestsDeleted: 0, idempotencyDeleted: 0 };
  } };
  const stop = startInboxSweep({ inbox, intervalMs: 3, log: (event, fields) => logs.push([event, fields]) });
  assert.equal(passes, 0, 'nothing runs at start: the first pass comes one interval later');
  await until(() => logs.length >= 4);
  await stop();
  const seen = passes;
  await sleep(30);
  assert.equal(passes, seen, 'no pass after stop');
  assert.equal(overlapped, false);
  assert.deepEqual(logs.slice(0, 4), [
    ['inbox-sweep', { expired: 1, trimmed: 0, requestsExpired: 0, requestsDeleted: 0, idempotencyDeleted: 0 }],
    ['inbox-sweep-failed', { code: 'CATALOG_UNAVAILABLE' }],
    ['inbox-sweep-failed', { code: 'UNEXPECTED' }],
    ['inbox-sweep', { expired: 4, trimmed: 0, requestsExpired: 0, requestsDeleted: 0, idempotencyDeleted: 0 }],
  ]);
});

test('stop waits for the pass in flight, up to stopMs', async (t) => {
  // The sweep's timers never keep the process alive; this one keeps the test's event loop open while a pass hangs.
  const alive = setInterval(() => {}, 50);
  t.after(() => clearInterval(alive));
  let release; let started = false; let finished = false;
  const inbox = { sweep: () => new Promise((resolve) => { started = true; release = () => { finished = true; resolve({}); }; }) };
  const stop = startInboxSweep({ inbox, intervalMs: 2 });
  await until(() => started);
  const stopping = stop();
  setTimeout(release, 15);
  await stopping;
  assert.equal(finished, true, 'the pass in flight ended before stop resolved');

  started = false;
  const stuck = startInboxSweep({ inbox: { sweep: () => { started = true; return new Promise(() => {}); } }, intervalMs: 2, stopMs: 20 });
  await until(() => started);
  const t0 = Date.now();
  await stuck();
  assert.ok(Date.now() - t0 < 2000, 'a stuck pass never holds the shutdown');
  assert.throws(() => startInboxSweep({ inbox: {} }), /needs an inbox/);
});
