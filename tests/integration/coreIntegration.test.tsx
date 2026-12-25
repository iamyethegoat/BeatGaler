// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAudio } from "../helpers/fakeAudio";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type AudioHook = ReturnType<(typeof import("../../src/hooks/useAudio"))["useAudio"]>;

async function mountAudioHook() {
  vi.resetModules();
  FakeAudio.instances = [];
  Object.defineProperty(globalThis, "Audio", { configurable: true, value: FakeAudio });
  const { useAudio } = await import("../../src/hooks/useAudio");

  let latest!: AudioHook;
  function Probe() {
    latest = useAudio();
    return <div data-playing={latest.state.playingId ?? ""} data-progress={latest.clock.get().progress} />;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<Probe />);
  });

  return {
    get hook() { return latest; },
    audio: FakeAudio.instances[0],
    root,
    host,
  };
}

let audioRoot: Root | null = null;

afterEach(async () => {
  if (audioRoot) {
    await act(async () => audioRoot?.unmount());
    audioRoot = null;
  }
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("useAudio", () => {
  it("updates progress and seeks when MSE changes duration from NaN/Infinity to finite", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;
    await act(async () => {
      mounted.hook.play("beat-1", ["beat.mp3"]);
      mounted.audio.duration = Number.NaN;
      mounted.audio.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(mounted.hook.clock.get().duration).toBe(0);
    await act(async () => {
      mounted.audio.duration = Number.POSITIVE_INFINITY;
      mounted.audio.currentTime = 15;
      mounted.audio.dispatchEvent(new Event("durationchange"));
      mounted.audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(mounted.hook.clock.get().progress).toBe(0);
    await act(async () => mounted.hook.seek(0.75));
    expect(mounted.audio.currentTime).toBe(15);
    await act(async () => {
      mounted.audio.duration = 120;
      mounted.audio.dispatchEvent(new Event("durationchange"));
    });
    expect(mounted.hook.clock.get().duration).toBe(120);
    await act(async () => {
      mounted.audio.currentTime = 30;
      mounted.audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(mounted.hook.clock.get().progress).toBe(0.25);
    await act(async () => mounted.hook.seek(0.75));
    expect(mounted.audio.currentTime).toBe(90);
    expect(mounted.hook.clock.get().progress).toBe(0.75);
  });

  it("falls back to the next source after a browser audio error", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    await act(async () => {
      mounted.hook.play("beat-1", ["blob:master.wav", "blob:master.mp3"]);
    });
    expect(mounted.audio.src).toBe("blob:master.wav");
    expect(mounted.hook.state.playingId).toBe("beat-1");

    await act(async () => {
      mounted.audio.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    expect(mounted.audio.src).toBe("blob:master.mp3");
    expect(mounted.audio.play).toHaveBeenCalledTimes(2);
  });

  it("toggles pause when Play is requested again for the currently selected beat", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    await act(async () => {
      mounted.hook.play("beat-1", ["blob:master.mp3"]);
    });
    expect(mounted.audio.paused).toBe(false);

    await act(async () => {
      mounted.hook.play("beat-1", ["blob:master.mp3"]);
    });
    expect(mounted.audio.paused).toBe(true);
    expect(mounted.hook.state.isPlaying).toBe(false);
  });

  it("releases the browser file handle and resets playback state before Windows rename flows", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    await act(async () => {
      mounted.hook.play("beat-1", ["blob:master.mp3"]);
    });
    expect(mounted.audio.src).not.toBe("");

    await act(async () => {
      mounted.hook.releaseFile();
    });

    expect(mounted.audio.src).toBe("");
    expect(mounted.audio.load.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mounted.hook.state.playingId).toBeNull();
    expect(mounted.hook.clock.get().progress).toBe(0);
    expect(mounted.hook.clock.get().duration).toBe(0);
  });
});
