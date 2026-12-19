// Ola 8: the sounds of «Create profile» (owner, 19-dic): a soft click for each colour of the wheel (and one when it stops), the chimes
// and the fireworks together and quiet when your picture appears, and «Mirror In», quiet, for the Beta Hat. No notification sound yet,
// and no volume button. The files live in /looks/sounds/; a file that is not there plays nothing (the flow works the same).
type SoundName = "click" | "chimes" | "fireworks" | "reveal";
const FILES: Readonly<Record<SoundName, string>> = {
  click: "/looks/sounds/click.mp3",
  chimes: "/looks/sounds/chimes.mp3",
  fireworks: "/looks/sounds/fireworks.mp3",
  // «Mirror In», quiet: the Beta Hat, and every piece you get later (the same screen, PieceReveal).
  reveal: "/looks/sounds/beta-hat.mp3",
};
const GAIN: Readonly<Record<SoundName, number>> = { click: 0.35, chimes: 0.22, fireworks: 0.22, reveal: 0.35 };

let context: AudioContext | null = null;
const buffers = new Map<SoundName, Promise<AudioBuffer | null>>();

function audio(): AudioContext | null {
  if (context) return context;
  const Ctor = typeof window === "undefined" ? undefined : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Ctor) return null;
  try { context = new Ctor(); } catch { context = null; }
  return context;
}

function load(name: SoundName): Promise<AudioBuffer | null> {
  let pending = buffers.get(name);
  if (!pending) {
    const ctx = audio();
    pending = !ctx || typeof fetch !== "function" ? Promise.resolve(null)
      : fetch(FILES[name]).then((response) => (response.ok ? response.arrayBuffer() : null))
        .then((data) => (data ? ctx.decodeAudioData(data) : null)).catch(() => null);
    buffers.set(name, pending);
  }
  return pending;
}

/** Loads the sounds while the person looks at the wall, so the first click is on time. Call it from a press (browsers wake audio only then). */
export function prepareLookSounds() {
  const ctx = audio();
  if (ctx?.state === "suspended") void ctx.resume().catch(() => undefined);
  for (const name of Object.keys(FILES) as SoundName[]) void load(name);
}

export function playLookSound(name: SoundName) {
  const ctx = audio();
  if (!ctx) return;
  void load(name).then((buffer) => {
    if (!buffer) return;
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    gain.gain.value = GAIN[name];
    source.buffer = buffer;
    source.connect(gain).connect(ctx.destination);
    source.start();
  });
}
