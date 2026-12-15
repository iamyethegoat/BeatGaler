import React, { useEffect } from "react";
import { act } from "react-dom/test-utils";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platformMocks = vi.hoisted(() => ({
  releasePlayback: vi.fn(),
}));

vi.mock("../../src/platform", () => ({
  platform: {
    media: {
      resolveUrl: (value: string) => value,
      releasePlayback: platformMocks.releasePlayback,
    },
  },
}));

import { useAudio } from "../../src/hooks/useAudio";
import { FakeAudio } from "../helpers/fakeAudio";
import { WEB_TRANSPORT_INVALIDATED_EVENT } from "../../src/features/cloud/webTransportEvents";
import {
  beginWebPlaybackIntent,
  invalidateAllWebPlaybackIntents,
  rememberPreparedWebPlaybackUrl,
} from "../../src/features/playback/webPlaybackIntent";

type AudioApi = ReturnType<typeof useAudio>;

function Harness({ onValue }: { onValue(value: AudioApi): void }) {
  const value = useAudio();
  useEffect(() => onValue(value), [value, onValue]);
  return null;
}

describe("Web transport invalidation behavior", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: AudioApi | null;

  beforeEach(() => {
    FakeAudio.instances = [];
    platformMocks.releasePlayback.mockClear();
    vi.stubGlobal("Audio", FakeAudio);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latest = null;
    invalidateAllWebPlaybackIntents();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function renderPlayingBeat(): Promise<FakeAudio> {
    await act(async () => {
      root.render(<Harness onValue={value => { latest = value; }} />);
    });
    expect(latest).not.toBeNull();
    const intent = beginWebPlaybackIntent("beat-1");
    rememberPreparedWebPlaybackUrl("blob:session-audio", intent);
    await act(async () => {
      latest!.play("beat-1", ["blob:session-audio"]);
      await Promise.resolve();
    });
    return FakeAudio.instances[0];
  }

  it("stops audible playback, detaches src and releases the active beat when the Web session is invalidated", async () => {
    const audio = await renderPlayingBeat();
    expect(audio.src).toBe("blob:session-audio");
    expect(audio.paused).toBe(false);

    act(() => {
      window.dispatchEvent(new Event(WEB_TRANSPORT_INVALIDATED_EVENT));
    });

    expect(audio.pause).toHaveBeenCalled();
    expect(audio.paused).toBe(true);
    expect(audio.removeAttribute).toHaveBeenCalledWith("src");
    expect(audio.load).toHaveBeenCalled();
    expect(audio.src).toBe("");
    expect(platformMocks.releasePlayback).toHaveBeenCalledWith("beat-1");
    expect(latest!.state.playingId).toBeNull();
    expect(latest!.state.isPlaying).toBe(false);
  });

  it("rejects a late tracked Web URL after transport invalidation", async () => {
    const audio = await renderPlayingBeat();
    expect(audio.play).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event(WEB_TRANSPORT_INVALIDATED_EVENT));
    });

    await act(async () => {
      latest!.play("beat-1", ["blob:session-audio"]);
      await Promise.resolve();
    });

    expect(audio.src).toBe("");
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(latest!.state.playingId).toBeNull();
  });
});
