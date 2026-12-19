// @vitest-environment jsdom
// The visitor playbar's clock (public profile, shared Quick Pack): React reads it several times per render, so it must give the same
// answer until the audio element announces a change. Reading currentTime live looped React without end in Safari (error #185).
import { describe, expect, it } from "vitest";
import { audioClock } from "../../src/share/playbarAudio";

function fakeAudio() {
  const audio = document.createElement("audio");
  let now = 0;
  Object.defineProperty(audio, "currentTime", { get: () => now, set: (v: number) => { now = v; }, configurable: true });
  return { audio, tick: (seconds: number) => { now += seconds; } };
}

describe("audioClock", () => {
  it("keeps the same value while the audio plays, until one of its events arrives", () => {
    const { audio, tick } = fakeAudio();
    const clock = audioClock(audio, () => 100);
    let calls = 0;
    const stop = clock.subscribe(() => { calls++; });
    const first = clock.get();
    tick(1.234); // Safari moves currentTime between two reads of the same render
    expect(clock.get()).toBe(first);
    audio.dispatchEvent(new Event("timeupdate"));
    expect(calls).toBe(1);
    expect(clock.get()).not.toBe(first);
    expect(clock.get().progress).toBeCloseTo(0.01234);
    expect(clock.get()).toBe(clock.get());
    stop();
  });
  it("catches up when a playbar starts listening, and stops following when it leaves", () => {
    const { audio, tick } = fakeAudio();
    const clock = audioClock(audio, () => 50);
    tick(25);
    const stop = clock.subscribe(() => {});
    expect(clock.get()).toEqual({ progress: 0.5, duration: 50 });
    stop();
    tick(10); audio.dispatchEvent(new Event("timeupdate"));
    expect(clock.get().progress).toBe(0.5);
  });
});

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import Player from "../../src/components/Player";

describe("visitor playbar with a playing beat", () => {
  it("draws without looping while currentTime moves on every read (Safari)", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const audio = document.createElement("audio");
    let now = 3;
    Object.defineProperty(audio, "currentTime", { get: () => (now += 0.001), configurable: true });
    const clock = audioClock(audio, () => 120);
    const beat = { id: "b1", name: "Moonlight", key: "", bpm: "", color: "#111", color2: "#222" } as never;
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const errors: unknown[] = [];
    try { await act(async () => {
      root.render(<React.StrictMode><Player beat={beat} playing clock={clock} volume={1} controlsDisabled menuActions={[]} queue={[]} currentIndex={0}
        showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off" onToggle={() => {}} onSeek={() => {}} onPrev={() => {}} onNext={() => {}}
        onVolumeChange={() => {}} onToggleShuffle={() => {}} onToggleRepeat={() => {}} onToggleQueue={() => {}} /></React.StrictMode>);
    }); } catch (error) { errors.push(error); }
    for (let i = 0; i < 5; i++) await act(async () => { audio.dispatchEvent(new Event("timeupdate")); });
    expect(errors).toEqual([]);
    expect(host.textContent).toContain("Moonlight");
    await act(async () => root.unmount());
    host.remove();
  });
});
