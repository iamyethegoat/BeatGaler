'use strict';
// periodic-pass.js: when a stopped pass is waited for, and an interval asked again before each pass.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startPeriodicPass } = require('../periodic-pass');

const until = async (check) => { while (!check()) await new Promise((resolve) => setTimeout(resolve, 5)); };

test('stop() waits for the pass in flight: up to stopMs, or until it ends when stopMs is null', async () => {
  for (const stopMs of [20, null]) {
    let end = null;
    const stop = startPeriodicPass({ intervalMs: 5, stopMs, run: () => new Promise((resolve) => { end = resolve; }) });
    await until(() => end);
    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(stopped, stopMs !== null);
    end();
    await stopping;
  }
});

test('an interval given as a function is asked before every pass, and passes never overlap', async () => {
  let asked = 0; let running = 0; let most = 0; let passes = 0;
  const stop = startPeriodicPass({
    intervalMs: () => { asked += 1; return 5; },
    run: async () => { running += 1; most = Math.max(most, running); await new Promise((resolve) => setTimeout(resolve, 10)); running -= 1; passes += 1; },
  });
  await until(() => passes >= 3);
  await stop();
  assert.equal(most, 1);
  assert.ok(asked >= passes);
});
