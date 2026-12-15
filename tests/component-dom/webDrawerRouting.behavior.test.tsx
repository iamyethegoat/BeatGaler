// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

const editorCommit = vi.hoisted(() => vi.fn());

vi.mock("../../src/platform", () => ({
  platform: {
    kind: "web",
    importer: { slotFilesForBeat: () => ({}), pickSlotFile: vi.fn(async () => null) },
    editor: { pickFile: vi.fn(async () => null), commit: editorCommit },
  },
}));
import Drawer from "../../src/components/Drawer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function beat(): Beat {
  return {
    id: "cloud-1", name: "Before", folder_path: "", mp3_path: "", wav_path: null, playback_path: "",
    bpm: "120", key: "Cm", needs_resolution: false, tags: [], rating: 1,
    image_base64: "data:image/png;base64,iVBORw==",
    has_wav: false, has_stems: false, has_samples: false, samples_path: null, has_flp: false, has_als: false,
    stems_path: null, flp_path: null, als_path: null, other_files: [], color: "#777777", color2: "#999999",
    has_loop: false, loop_path: null, cloud_status: "CLOUD_ONLY",
    telegram_file_id: "direct:10", telegram_message_id: 10,
    assets: {
      master: { object_id: "direct:10", revision: null, filename: "Before.mp3", mime_type: "audio/mpeg", size_bytes: 10 },
      wav: null, artwork: null, project: null, samples: null, stems: null, loop: null,
    },
  } as Beat;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(extra: Partial<React.ComponentProps<typeof Drawer>> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Drawer
      beat={beat()} mode="edit" closeAfterSave={false} mutationAllowed
      onClose={() => undefined} onSaved={vi.fn()} onReleaseAudio={() => undefined} {...extra}
    />);
  });
}

async function renameAndSave() {
  const name = host!.querySelector("input[value='Before']") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "After");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = Array.from(host!.querySelectorAll("button"))
    .find(button => button.textContent?.trim() === "Save changes") as HTMLButtonElement;
  await act(async () => save.click());
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  editorCommit.mockReset();
});

describe("Web Drawer routing", () => {
  it("shows the browser asset filename in the Drawer", async () => {
    await mount();
    expect(host!.textContent).toContain("Before.mp3");
  });

  it("hands the save to the explicit cloud commit owner instead of the browser editor", async () => {
    const onCloudMutationCommit = vi.fn(async () => undefined);
    await mount({ onCloudMutationCommit });
    await renameAndSave();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(onCloudMutationCommit).toHaveBeenCalledOnce();
    expect((onCloudMutationCommit.mock.calls[0] as unknown as [Beat])[0].name).toBe("After");
  });
});
