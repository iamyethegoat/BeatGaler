// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";
import CloudFilesModal from "../../src/features/downloads/components/CloudFilesModal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBeat(overrides: Partial<Beat> = {}): Beat {
  return {
    id: "beat-1",
    name: "Purple Beat",
    ...overrides,
  } as Beat;
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(element: React.ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("CloudFilesModal extraction", () => {
  it("keeps the portal, download choices and Close action", async () => {
    const onDownload = vi.fn();
    const onClose = vi.fn();
    const beat = makeBeat({ assets: { master: { object_id: "remote-master" }, wav: null, artwork: null, project: null, stems: null } });

    await render(
      <CloudFilesModal
        beat={beat}
        files={[]}
        busyId={null}
        downloadedIds={new Set()}
        onDownload={onDownload}
        onClose={onClose}
      />
    );

    expect(host?.querySelector("button")).toBeNull();
    expect(document.body.textContent).toContain("Download Everything");
    const buttons = Array.from(document.body.querySelectorAll("button"));
    const mp3 = buttons.find(button => button.textContent?.includes("Master audio"));
    const wav = buttons.find(button => button.textContent?.includes("Original high-quality audio"));
    expect(mp3).toBeDefined();
    expect((mp3 as HTMLButtonElement).disabled).toBe(false);
    expect((wav as HTMLButtonElement).disabled).toBe(true);

    await click(mp3!);
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onDownload).toHaveBeenCalledWith("MP3");

    const close = document.body.querySelector('button[aria-label="Close download window"]');
    expect(close).not.toBeNull();
    await click(close!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
