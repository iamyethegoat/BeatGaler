/** Visual QA only (excluded from the production build): the phone's player (src/features/phone/PhonePlayer) alone, over a still
 * picture of covers, on a made-up clock and queue. No accounts, Cloud calls, audio or user data; covers are procedural.
 * Open it at a phone's width (the phone presentation is on in development). `?idle` shows the song paused.
 */
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { PhonePlayer } from "../../src/features/phone/PhonePlayer";
import { getProceduralBeatBackgroundDataUrl } from "../../src/lib/proceduralBeatBackground";
import type { AudioClock } from "../../src/hooks/useAudio";
import type { Beat } from "../../src/types";
import "../../src/styles/design-foundations.css";

const names = ["midnight drive", "paper planes", "no sleep", "velvet", "afterglow", "blue hour"];
const beats = names.map((name, i) => ({ id: `g${i}`, name, key: ["Am", "F#m", "Cm", "Gm"][i % 4], bpm: String([140, 92, 150, 124][i % 4]),
  image_base64: getProceduralBeatBackgroundDataUrl(`g${i}`), image_preview_base64: null, color: "#223", color2: "#445" }) as Beat);

let value = { progress: 40 / 161, duration: 161 };
const listeners = new Set<() => void>();
const clock: AudioClock = { get: () => value, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, onEnded: () => () => {} };
const seek = (progress: number) => { value = { ...value, progress }; for (const listener of listeners) listener(); };

function Fixture() {
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(!new URLSearchParams(window.location.search).has("idle"));
  const [volume, setVolume] = useState(.7);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<"off" | "all" | "one">("off");
  const [showQueue, setShowQueue] = useState(false);
  const go = (by: number) => setAt((now) => (now + by + beats.length) % beats.length);
  return (
    <div className="bg-root" style={{ height: "100%" }}>
      <div data-library-scroll="" style={{ height: "100%", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, padding: 16, alignContent: "start" }}>
        {beats.map((beat) => <img key={beat.id} src={beat.image_base64!} alt="" style={{ width: "100%", aspectRatio: "1", borderRadius: 10, objectFit: "cover" }} />)}
      </div>
      <PhonePlayer beat={beats[at]} playing={playing} clock={clock} volume={volume} queue={beats.slice(1, 4)} currentIndex={-1} showQueue={showQueue} canShowQueue
        shuffleEnabled={shuffle} repeatMode={repeat} onToggle={() => setPlaying((now) => !now)} onSeek={seek} onPrev={() => go(-1)} onNext={() => go(1)} onVolumeChange={setVolume}
        onToggleShuffle={() => setShuffle((now) => !now)} onCycleRepeat={() => setRepeat((now) => (now === "off" ? "all" : now === "all" ? "one" : "off"))}
        onToggleQueue={() => setShowQueue((now) => !now)} onPlayQueueIndex={(index) => { setAt(index + 1); setShowQueue(false); }} onAddBeat={() => {}} />
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
