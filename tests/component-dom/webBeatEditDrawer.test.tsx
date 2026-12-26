import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

vi.mock("../../src/platform", () => ({
  platform: {
    kind: "web",
    importer: {
      slotFilesForBeat: () => ({}),
      pickSlotFile: vi.fn(async () => null),
    },
    editor: { pickFile: vi.fn(async () => null) },
  },
}));

import Drawer from "../../src/components/Drawer";
import type { WebDrawerSave } from "../../src/components/drawer/drawerSave";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function beat(): Beat {
  return {
    id: "cloud-edit-1",
    name: "Before",
    bpm: "120",
    key: "Cm",
    tags: [],
    rating: 1,
    image_base64: "data:image/png;base64,iVBORw==",
    has_wav: false,
    has_stems: false,
    has_project: false,
    color: "#777777",
    color2: "#999999",
    assets: {
      master: { object_id: "direct:10", revision: null, filename: "Before.mp3", mime_type: "audio/mpeg", size_bytes: 10 },
      wav: null,
      artwork: null,
      project: null,
      stems: null,
    },
  };
}

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  document.body.innerHTML = "";
});

async function openEdit(onWebSave: WebDrawerSave, onClose = vi.fn()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  cleanup = async () => act(async () => root.unmount());
  await act(async () => root.render(<Drawer beat={beat()} mode="edit" mutationAllowed onClose={onClose} onWebSave={onWebSave} />));
  return { host, onClose };
}
const button = (label: string) => Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
const press = (key: string, target: Element = document.body) =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

describe("Web edit Drawer", () => {
  it("saves once, however many times Enter is pressed while the save is on its way", async () => {
    let finish!: () => void;
    const onWebSave = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { onClose } = await openEdit(onWebSave);
    await press("Enter");
    await press("Enter");
    expect(onWebSave).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("Enter on a button presses that button instead of saving", async () => {
    const onWebSave = vi.fn();
    await openEdit(onWebSave);
    await press("Enter", button("Remove")!);
    expect(onWebSave).not.toHaveBeenCalled();
  });

  it("while the cover is being cropped, Enter does not save and Escape closes only the crop", async () => {
    const onWebSave = vi.fn();
    const { onClose } = await openEdit(onWebSave);
    await act(async () => button("Crop")!.click());
    expect(button("Apply crop")).toBeDefined();
    await press("Enter");
    expect(onWebSave).not.toHaveBeenCalled();
    await press("Escape");
    expect(button("Apply crop")).toBeUndefined();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("something dropped on the cover without a file is explained in this app's words", async () => {
    const { host } = await openEdit(vi.fn());
    const drop = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [] } });
    await act(async () => { host.querySelector("[data-artwork-drop]")!.dispatchEvent(drop); });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("That image can't be read from here. Use Add cover to choose it.");
  });

  it("hands Save changes to whoever owns the save, waits for it, and only then closes", async () => {
    const source = beat();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const onWebSave = vi.fn((_request: Parameters<WebDrawerSave>[0]) => pending);
    const onClose = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    cleanup = async () => act(async () => root.unmount());

    await act(async () => {
      root.render(<Drawer
        beat={source}
        mode="edit"
        mutationAllowed
        onClose={onClose}
        onWebSave={onWebSave}
      />);
    });
    // The beat's Cloud files are the rows of the object: MP3, WAV, Project.
    expect(Array.from(host.querySelectorAll(".bg-row-text > b")).map((title) => title.textContent)).toEqual(["MP3", "WAV", "Project"]);
    expect(host.textContent).toContain("Before.mp3");
    const name = host.querySelector("input[value='Before']") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "After");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = Array.from(host.querySelectorAll("button"))
      .find(button => button.textContent?.trim() === "Save changes") as HTMLButtonElement;

    await act(async () => save.click());
    expect(onWebSave).toHaveBeenCalledOnce();
    expect(onWebSave.mock.calls[0][0]).toMatchObject({ kind: "edit", original: { name: "Before" }, updated: { name: "After" } });
    expect(onClose).not.toHaveBeenCalled();
    expect(save.disabled).toBe(true);

    await act(async () => {
      finish();
      await pending;
    });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
