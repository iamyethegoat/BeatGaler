// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../src/components/ui", () => ({
  Artwork: ({ beat }: { beat: Beat }) => <div data-testid="artwork">{beat.name}</div>,
}));

vi.mock("../../src/components/ImageCropModal", () => ({
  default: () => <div data-testid="crop-modal" />,
}));

vi.mock("../../src/lib/tagColors", () => ({
  useTagColors: () => ({}),
}));

vi.mock("../../src/lib/dialog", () => ({
  appConfirm: vi.fn(async () => true),
}));

import BeatCard from "../../src/components/BeatCard";
import Drawer from "../../src/components/Drawer";
import Player from "../../src/components/Player";

function makeBeat(overrides: Partial<Beat> = {}): Beat {
  return {
    id: "beat-1",
    name: "Purple Beat",
    folder_path: "C:/beats/Purple Beat",
    mp3_path: "C:/beats/Purple Beat/Purple Beat.mp3",
    wav_path: null,
    playback_path: "C:/beats/Purple Beat/Purple Beat.mp3",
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
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

async function render(element: React.ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(element);
  });
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    input.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  document.body.innerHTML = "";
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
});

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount());
  }
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("Player real DOM", () => {
  it("seeks on a quick press and release without leaving the thumb attached to the pointer", async () => {
    const onSeek = vi.fn();
    const beat = makeBeat();
    await render(<Player beat={beat} playing progress={0.2} duration={120} volume={1}
      queue={[beat]} currentIndex={0} showQueue={false} canShowQueue
      shuffleEnabled={false} repeatMode="off" onToggle={() => undefined}
      onSeek={onSeek} onPrev={() => undefined} onNext={() => undefined}
      onVolumeChange={() => undefined} onToggleShuffle={() => undefined}
      onCycleRepeat={() => undefined} onToggleQueue={() => undefined}
      onPlayQueueIndex={() => undefined} onAddBeat={() => undefined}
      onDetail={() => undefined} onEdit={() => undefined} onDelete={() => undefined}
      onAddToQueue={() => undefined} />);
    const bar = host.querySelector<HTMLElement>('[data-testid="player-scrubber"]')!;
    expect(bar).not.toBeNull();
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({ left: 100, width: 200 } as DOMRect);
    const pointer = (type: string, clientX: number, buttons: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, buttons });
      Object.defineProperty(event, "pointerId", { value: 1 });
      return event;
    };
    await act(async () => {
      bar.dispatchEvent(pointer("pointerdown", 150, 1));
      window.dispatchEvent(pointer("pointerup", 150, 0));
    });
    expect(onSeek).toHaveBeenLastCalledWith(0.25);
    const count = onSeek.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", 250, 0));
    });
    expect(onSeek).toHaveBeenCalledTimes(count);

    const capture = vi.fn();
    const release = vi.fn();
    bar.setPointerCapture = capture;
    bar.hasPointerCapture = () => true;
    bar.releasePointerCapture = release;
    await act(async () => {
      bar.dispatchEvent(pointer("pointerdown", 120, 1));
    });
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", 240, 1));
    });
    expect(onSeek).toHaveBeenLastCalledWith(0.7);
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", 260, 0));
    });
    expect(onSeek).toHaveBeenLastCalledWith(0.8);
    expect(capture).toHaveBeenCalledWith(1);
    expect(release).toHaveBeenCalledWith(1);
    const releasedCount = onSeek.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", 180, 1));
    });
    expect(onSeek).toHaveBeenCalledTimes(releasedCount);
  });

  it("wires Play and the volume slider to their callbacks", async () => {
    const onToggle = vi.fn();
    const onVolumeChange = vi.fn();
    const beat = makeBeat();

    await render(
      <Player
        beat={beat}
        playing={false}
        progress={0}
        duration={180}
        volume={0.8}
        queue={[beat]}
        currentIndex={0}
        showQueue={false}
        canShowQueue={true}
        shuffleEnabled={false}
        repeatMode="off"
        onToggle={onToggle}
        onSeek={() => undefined}
        onPrev={() => undefined}
        onNext={() => undefined}
        onVolumeChange={onVolumeChange}
        onToggleShuffle={() => undefined}
        onCycleRepeat={() => undefined}
        onToggleQueue={() => undefined}
        onPlayQueueIndex={() => undefined}
        onAddBeat={() => undefined}
        onDetail={() => undefined}
        onEdit={() => undefined}
        onDelete={() => undefined}
        onAddToQueue={() => undefined}
      />
    );

    const play = document.querySelector('button[title="Play"]');
    expect(play).not.toBeNull();
    await click(play!);
    expect(onToggle).toHaveBeenCalledTimes(1);

    await click(host.querySelector('button[title="Volume"]')!);
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]');
    expect(slider).not.toBeNull();
    expect(slider!.value).toBe("0.8");
    await setInputValue(slider!, "0.35");
    expect(onVolumeChange).toHaveBeenCalledExactlyOnceWith(0.35);
  });

  it("renders Pause when the player is already playing", async () => {
    const beat = makeBeat();
    await render(
      <Player
        beat={beat} playing progress={0.2} duration={180} volume={1}
        queue={[beat]} currentIndex={0} showQueue={false} canShowQueue
        shuffleEnabled={false} repeatMode="off"
        onToggle={() => undefined} onSeek={() => undefined} onPrev={() => undefined}
        onNext={() => undefined} onVolumeChange={() => undefined}
        onToggleShuffle={() => undefined} onCycleRepeat={() => undefined}
        onToggleQueue={() => undefined} onPlayQueueIndex={() => undefined}
        onAddBeat={() => undefined} onDetail={() => undefined} onEdit={() => undefined}
        onDelete={() => undefined} onAddToQueue={() => undefined}
      />
    );
    expect(document.querySelector('button[title="Pause"]')).not.toBeNull();
  });

  it("keeps the CSS glass without WebGL and wires add, queue and the beat's menu", async () => {
    const calls = { add: vi.fn(), playIndex: vi.fn(), detail: vi.fn(), edit: vi.fn(), remove: vi.fn(), queue: vi.fn() };
    const beat = makeBeat();
    await render(
      <Player
        beat={beat} playing progress={0.2} duration={180} volume={1}
        queue={[beat]} currentIndex={0} showQueue canShowQueue
        shuffleEnabled repeatMode="one"
        onToggle={() => undefined} onSeek={() => undefined} onPrev={() => undefined}
        onNext={() => undefined} onVolumeChange={() => undefined}
        onToggleShuffle={() => undefined} onCycleRepeat={() => undefined}
        onToggleQueue={() => undefined} onPlayQueueIndex={calls.playIndex}
        onAddBeat={calls.add} onDetail={calls.detail} onEdit={calls.edit}
        onDelete={calls.remove} onAddToQueue={calls.queue}
      />
    );
    // jsdom has no WebGL: the bar says so and keeps the system's CSS glass.
    expect(host.querySelector<HTMLElement>(".bg-playbar")!.dataset.studioMaterial).toBe("fallback");
    expect(host.querySelector('button[title="Shuffle"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('button[title="Repeat"]')!.textContent).toBe("1");

    await click(host.querySelector('button[title="Add beat"]')!);
    expect(calls.add).toHaveBeenCalledTimes(1);

    const row = host.querySelector<HTMLElement>(".bg-playbar-queue > button")!;
    expect(row.getAttribute("aria-current")).toBe("true");
    await click(row);
    expect(calls.playIndex).toHaveBeenCalledExactlyOnceWith(0);

    const pick = async (label: string) => {
      await click(host.querySelector('button[title="More"]')!);
      const items = [...document.querySelectorAll<HTMLElement>(".bg-playbar-menu [role=menuitem]")];
      await click(items.find(item => item.textContent === label)!);
      expect(document.querySelector(".bg-playbar-menu")).toBeNull();
    };
    await pick("Edit metadata"); await pick("View detail"); await pick("Add to queue"); await pick("Remove from library");
    for (const call of [calls.edit, calls.detail, calls.queue, calls.remove]) expect(call).toHaveBeenCalledExactlyOnceWith(beat);
  });
});

describe("BeatCard real DOM", () => {
  function cardProps(beat: Beat, onPlay: (beat: Beat) => void) {
    return {
      beat,
      playing: false,
      selected: false,
      selectedCount: 0,
      selectMode: false,
      onPlay,
      onDetail: () => undefined,
      onEdit: () => undefined,
      onDelete: () => undefined,
      onAddToQueue: () => undefined,
      onUpload: () => undefined,
      onCloudFiles: () => undefined,
      onBulkEdit: () => undefined,
      onBulkUpload: () => undefined,
      onBulkDelete: () => undefined,
      onToggleSelect: () => undefined,
    };
  }

  it("clicking synced artwork calls onPlay with the rendered beat", async () => {
    const onPlay = vi.fn();
    const beat = makeBeat({ cloud_status: "SYNCED" });
    await render(<BeatCard {...cardProps(beat, onPlay)} />);

    const artwork = document.querySelector('[data-beat-artwork-id="beat-1"]');
    expect(artwork).not.toBeNull();
    expect(artwork?.getAttribute("aria-disabled")).toBe("false");
    await click(artwork!);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledWith(beat);
  });

  it.each([
    { status: "UPLOADING", playbackInteractive: true },
    { status: "PLAYBACK_PREPARING", playbackInteractive: true },
    { status: "SYNCED", playbackInteractive: false },
  ] as const)("rejects Play for $status when playbackInteractive is $playbackInteractive", async ({ status, playbackInteractive }) => {
    const onPlay = vi.fn();
    const beat = makeBeat({ cloud_status: status });
    await render(<BeatCard {...cardProps(beat, onPlay)} playbackInteractive={playbackInteractive} />);

    const artwork = document.querySelector('[data-beat-artwork-id="beat-1"]');
    expect(artwork?.getAttribute("aria-disabled")).toBe("true");
    vi.stubGlobal("__BG_DIAG__", true);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await click(artwork!);
      expect(onPlay).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(expect.stringContaining('"stage":"CARD_PLAY_REJECTED"'));
    } finally {
      info.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("shows transient completion only for a successful update of this beat", async () => {
    vi.useFakeTimers();
    try {
      const beat = makeBeat();
      await render(<BeatCard {...cardProps(beat, vi.fn())} />);
      const update = async (beatId: string, active: boolean, success = false) => {
        await act(async () => {
          window.dispatchEvent(new CustomEvent("beatgaler:beat-cloud-busy", { detail: { beatId, active, success } }));
        });
      };
      const completion = () => host.querySelector('[aria-label="Update complete"]');

      await update("other-beat", false, true);
      expect(completion()).toBeNull();
      await update(beat.id, true);
      expect(host.querySelector('[aria-label="Updating beat in Galer Cloud"]')).not.toBeNull();
      await update(beat.id, false);
      expect(completion()).toBeNull();

      await update(beat.id, true);
      await update(beat.id, false, true);
      expect(completion()).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(1050); });
      expect(completion()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Review Beat / Drawer real DOM", () => {
  it("routes Skip beat and Cancel import to distinct review actions", async () => {
    const onSkipCurrent = vi.fn();
    const onSkipAll = vi.fn();
    const onClose = vi.fn();
    await render(<Drawer beat={makeBeat()} mode="edit" reviewInfo={{ current: 1, total: 2 }}
      mutationAllowed onClose={onClose} onSaved={() => undefined} onReleaseAudio={() => undefined}
      onSkipCurrent={onSkipCurrent} onSkipAll={onSkipAll} />);

    const button = (label: string) => Array.from(host.querySelectorAll("button"))
      .find(candidate => candidate.textContent?.trim() === label)!;
    await click(button("Skip beat"));
    expect(onSkipCurrent).toHaveBeenCalledTimes(1);
    expect(onSkipAll).not.toHaveBeenCalled();
    await click(button("Cancel import"));
    expect(onSkipAll).toHaveBeenCalledTimes(1);
    expect(onSkipCurrent).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("invalid BPM disables Save; correcting it enables Save again", async () => {
    const beat = makeBeat({ bpm: "140", key: "F#m" });
    await render(
      <Drawer
        beat={beat}
        mode="edit"
        reviewInfo={{ current: 1, total: 2 }}
        closeAfterSave={false}
        mutationAllowed
        onClose={() => undefined}
        onSaved={() => undefined}
        onReleaseAudio={() => undefined}
      />
    );

    const findSave = () => Array.from(document.querySelectorAll("button"))
      .find(button => button.textContent?.trim() === "Save and next") as HTMLButtonElement | undefined;
    const bpmInput = document.querySelector('input[inputmode="decimal"]') as HTMLInputElement | null;

    expect(bpmInput).not.toBeNull();
    expect(findSave()).toBeDefined();
    expect(findSave()?.disabled).toBe(false);

    await setInputValue(bpmInput!, "999");
    expect(bpmInput?.getAttribute("aria-invalid")).toBe("true");
    expect(findSave()?.disabled).toBe(true);

    await setInputValue(bpmInput!, "120");
    expect(bpmInput?.getAttribute("aria-invalid")).toBe("false");
    expect(findSave()?.disabled).toBe(false);
  });

  it("offline mutation policy disables Review Save in the rendered footer", async () => {
    const beat = makeBeat();
    await render(
      <Drawer
        beat={beat}
        mode="edit"
        reviewInfo={{ current: 1, total: 1 }}
        mutationAllowed={false}
        onClose={() => undefined}
        onSaved={() => undefined}
        onReleaseAudio={() => undefined}
      />
    );

    const save = Array.from(document.querySelectorAll("button"))
      .find(button => button.textContent?.trim() === "Internet connection required") as HTMLButtonElement | undefined;
    expect(save).toBeDefined();
    expect(save?.disabled).toBe(true);
  });

  it("commits cloud metadata through the authoritative INDEX before reporting Drawer save", async () => {
    const beat = makeBeat({ telegram_file_id: "cloud-master", telegram_message_id: 42 });
    const onCloudMutationCommit = vi.fn(async () => undefined);
    const onSaved = vi.fn();
    await render(
      <Drawer
        beat={beat}
        mode="edit"
        mutationAllowed
        onClose={() => undefined}
        onSaved={onSaved}
        onReleaseAudio={() => undefined}
        onCloudMutationCommit={onCloudMutationCommit}
      />
    );

    const bpmInput = document.querySelector('input[inputmode="decimal"]') as HTMLInputElement;
    await setInputValue(bpmInput, "121");
    const save = Array.from(document.querySelectorAll("button"))
      .find(button => button.textContent?.trim() === "Save changes") as HTMLButtonElement;
    await click(save);

    expect(onCloudMutationCommit).toHaveBeenCalledTimes(1);
    expect(onCloudMutationCommit.mock.calls[0][0].bpm).toBe("121");
    expect(onCloudMutationCommit.mock.calls[0][1]).toEqual({
      syncMetadata: true,
      reason: "drawer-metadata-save",
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});

