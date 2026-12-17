// The first sound of the page. Work that competes with starting the audio and is not needed to hear it (the playbar's WebGL glass,
// whose shaders can take seconds to compile on a modest GPU) waits for it: the sound starts first.

let heard = false;
const waiting = new Set<() => void>();

/** The audio engine calls it when a beat really starts playing (not a priming or a silent gesture). */
export function markSoundStarted(): void {
  if (heard) return;
  heard = true;
  const ready = [...waiting];
  waiting.clear();
  for (const run of ready) run();
}

/**
 * Runs `run` once the first sound of the page has started, or after `maxWaitMs` if it never comes (a beat left paused, a play
 * that failed): what waits must still appear. Returns the cancellation.
 */
export function afterFirstSound(run: () => void, maxWaitMs: number): () => void {
  if (heard) { run(); return () => {}; }
  const fire = () => { clearTimeout(timer); waiting.delete(fire); run(); };
  const timer = setTimeout(fire, maxWaitMs);
  waiting.add(fire);
  return () => { clearTimeout(timer); waiting.delete(fire); };
}

