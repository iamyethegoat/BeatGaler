// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import TagRenameDialog from "../../src/features/tags/components/TagRenameDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
type DialogProps = React.ComponentProps<typeof TagRenameDialog>;
async function mountDialog(overrides: Partial<DialogProps>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const props: DialogProps = {
    rename: { oldTag: "dark", newTag: "dim", stage: "name" },
    busy: false, error: null, affectedCount: 2,
    onNewTagChange: vi.fn(), onContinue: vi.fn(), onBack: vi.fn(), onCancel: vi.fn(), onConfirm: vi.fn(),
    ...overrides,
  };
  await act(async () => { root!.render(<TagRenameDialog {...props} />); });
  return props;
}
const button = (label: string) => Array.from(document.body.querySelectorAll("button"))
  .find(item => item.textContent?.trim() === label) as HTMLButtonElement;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("tag rename dialog", () => {
  it("name stage: states that order is preserved, cancels, and only continues with a different name", async () => {
    const props = await mountDialog({});
    expect(document.body.textContent).toContain("Rename tag globally");
    expect(document.body.textContent).toContain("The original metadata order will be preserved");
    await act(async () => button("Cancel").click());
    expect(props.onCancel).toHaveBeenCalledOnce();
    expect(button("Continue").disabled).toBe(false);
    await act(async () => button("Continue").click());
    expect(props.onContinue).toHaveBeenCalledOnce();
    await act(async () => { root!.render(<TagRenameDialog {...props} rename={{ oldTag: "dark", newTag: " Dark ", stage: "name" }} />); });
    expect(button("Continue").disabled).toBe(true);
  });

  it("name stage: says why it can't go on", async () => {
    await mountDialog({ error: "Enter a different name." });
    expect(document.querySelector('[role="alert"]')!.textContent).toBe("Enter a different name.");
  });

  it("confirm stage: says how many beats change and that it can be left alone, shows errors, and locks Back/confirm while busy or with nothing affected", async () => {
    const props = await mountDialog({ rename: { oldTag: "dark", newTag: "dim", stage: "confirm" }, error: "boom" });
    expect(document.body.textContent).toContain("2 beats will change, those in the trash included.");
    expect(document.body.textContent).toContain("Once it starts, it finishes even if you close Beat Galer.");
    expect(document.body.textContent).not.toMatch(/journal|MP3|WAV/);
    expect(document.body.textContent).toContain("boom");
    await act(async () => button("Back").click());
    expect(props.onBack).toHaveBeenCalledOnce();
    await act(async () => button("Rename everywhere").click());
    expect(props.onConfirm).toHaveBeenCalledOnce();

    await act(async () => { root!.render(<TagRenameDialog {...props} busy />); });
    expect(button("Back").disabled).toBe(true);
    expect(button("Renaming…").disabled).toBe(true);
    await act(async () => { root!.render(<TagRenameDialog {...props} affectedCount={0} />); });
    expect(button("Rename everywhere").disabled).toBe(true);
    expect(button("Back").disabled).toBe(false);
  });
});
