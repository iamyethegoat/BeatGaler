// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";
import { FakeAudio } from "../helpers/fakeAudio";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBeat(id = "beat-1", name = "Purple Beat"): Beat {
  return {
    id,
    name,
    folder_path: `C:/beats/${name}`,
    mp3_path: `C:/beats/${name}/${name}.mp3`,
    wav_path: null,
    playback_path: `C:/beats/${name}/${name}.mp3`,
    bpm: "140",
    key: "F#m",
    needs_resolution: false,
    tags: ["dark", "trap"],
    rating: 4,
    image_base64: null,
    image_preview_base64: null,
    image_crop: null,
    has_wav: false,
    has_stems: false,
    has_samples: false,
    samples_path: null,
    has_flp: false,
    has_als: false,
    stems_path: null,
    flp_path: null,
    als_path: null,
    other_files: [],
    color: "#111111",
    color2: "#222222",
    has_loop: false,
    loop_path: null,
    cloud_status: "SYNCED",
    telegram_file_id: null,
    telegram_message_id: null,
    offline_available: false,
  };
}

type AudioHook = ReturnType<(typeof import("../../src/hooks/useAudio"))["useAudio"]>;

async function mountAudioHook() {
  vi.resetModules();
  vi.doMock("../../src/platform", () => ({
    platform: {
      media: {
        resolveUrl: (path: string) => `asset://${path.replace(/\\/g, "/")}`,
        preparePlayback: async (beat: Beat) => ({ url: beat.playback_path, completed: Promise.resolve() }),
        releasePlayback: () => undefined,
      },
    },
  }));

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

describe("useAudio ↔ platform integration", () => {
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

  it("arms the shared audio element synchronously for delayed Safari cloud playback", async () => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:beatgaler-silent-gesture"),
    });
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    let armed = false;
    await act(async () => {
      armed = await mounted.hook.armPlaybackGesture();
    });

    expect(armed).toBe(true);
    expect(mounted.audio.src).toBe("blob:beatgaler-silent-gesture");
    expect(mounted.audio.play).toHaveBeenCalledTimes(1);
    expect(mounted.audio.muted).toBe(false);
    expect(mounted.audio.loop).toBe(false);
  });

  it("converts file paths and falls back to the next source after a browser audio error", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    await act(async () => {
      mounted.hook.play("beat-1", ["C:\\beats\\master.wav", "C:\\beats\\master.mp3"]);
    });
    expect(mounted.audio.src).toBe("asset://C:/beats/master.wav");
    expect(mounted.hook.state.playingId).toBe("beat-1");

    await act(async () => {
      mounted.audio.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    expect(mounted.audio.src).toBe("asset://C:/beats/master.mp3");
    expect(mounted.audio.play).toHaveBeenCalledTimes(2);
  });

  it("toggles pause when Play is requested again for the currently selected beat", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    await act(async () => {
      mounted.hook.play("beat-1", ["C:\\beats\\master.mp3"]);
    });
    expect(mounted.audio.paused).toBe(false);

    await act(async () => {
      mounted.hook.play("beat-1", ["C:\\beats\\master.mp3"]);
    });
    expect(mounted.audio.paused).toBe(true);
    expect(mounted.hook.state.isPlaying).toBe(false);
  });

  it("releases the browser file handle and resets playback state before Windows rename flows", async () => {
    const mounted = await mountAudioHook();
    audioRoot = mounted.root;

    await act(async () => {
      mounted.hook.play("beat-1", ["C:\\beats\\master.mp3"]);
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
