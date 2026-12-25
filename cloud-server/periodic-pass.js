'use strict';
// One background pass every intervalMs, never two at once: the next one is scheduled when the current one ends. `run` reports its
// own result and failure (a rejection is dropped here). The timer does not keep the process alive.
// `intervalMs` may be a function, asked each time how long to wait for the next pass.
// → stop(): cancels the timer and waits for the pass in flight, up to stopMs (null: until it ends, however long), so the caller can
// close what the pass uses after it.
function startPeriodicPass({ run, intervalMs, stopMs = 5_000 } = {}) {
  if (typeof run !== 'function' || !(typeof intervalMs === 'function' || intervalMs > 0)) throw new Error('a periodic pass needs run() and an interval');
  let timer = null; let running = null; let stopped = false;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(pass, typeof intervalMs === 'function' ? intervalMs() : intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  function pass() {
    timer = null;
    running = Promise.resolve().then(run).catch(() => {}).finally(() => { running = null; schedule(); });
  }
  schedule();
  return function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!running) return Promise.resolve();
    if (stopMs === null) return running;
    return new Promise((resolve) => {
      const cap = setTimeout(resolve, stopMs);
      if (typeof cap.unref === 'function') cap.unref();
      running.finally(() => { clearTimeout(cap); resolve(); });
    });
  };
}

module.exports = { startPeriodicPass };
