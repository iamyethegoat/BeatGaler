import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PileCard } from "../../src/design-system/components";
import { PacksRow } from "../../src/features/sharing/PacksRow";
import TagNavigation from "../../src/features/design/GALLERY/TagNavigation";

it.each(["folder", "pack", "tag"])("%s opens one menu per hold, cancels on scroll and preserves the next tap", kind => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn(), menu = vi.fn();
  const pack = { packId: "p", title: "Pack", state: "ON" as const, beatCount: 1, coverBeatIds: [], expiresAt: null, plays: 0, downloads: 0, saves: 0, version: "1", path: "/p/token" };
  try {
    act(() => root.render(kind === "folder"
      ? <PileCard title="Folder" note="1 beat" covers={[]} onOpen={open} onContext={menu} />
      : kind === "pack"
        ? <PacksRow packs={[pack]} coverOf={() => null} onMenu={menu} onOpen={open} />
        : <TagNavigation tags={["Jazz"]} filters={{}} tagColors={{}} onCycleTag={open} onRename={vi.fn()} onClear={vi.fn()} />));
    const button = host.querySelector<HTMLButtonElement>(kind === "tag" ? '[data-label="Jazz"]' : "button")!;
    const fire = (type: string, x = 20) => act(() => {
      button.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 30 }), { pointerType: "touch", isPrimary: true }));
    });
    const wait = () => act(() => { vi.advanceTimersByTime(600); });
    fire("pointerdown");
    fire("pointermove", 45);
    wait();
    fire("pointerup");
    expect(menu).not.toHaveBeenCalled();
    expect(document.querySelector(".bgs-tag-menu")).toBeNull();
    fire("pointerdown");
    wait();
    if (kind === "tag") expect(document.querySelector(".bgs-tag-menu")).toBeTruthy();
    else expect(menu).toHaveBeenCalledTimes(1);
    fire("contextmenu");
    fire("pointerup");
    fire("click");
    expect(open).not.toHaveBeenCalled();
    if (kind !== "tag") {
      expect(menu).toHaveBeenCalledTimes(1);
      fire("pointerdown");
      fire("contextmenu");
      wait();
      fire("pointerup");
      fire("click");
      expect(menu).toHaveBeenCalledTimes(2);
      expect(open).not.toHaveBeenCalled();
    }
    fire("pointerdown");
    fire("pointerup");
    fire("click");
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});


it.each([
  ["folder", { key: "F10", shiftKey: true }], ["folder", { key: "ContextMenu" }],
  ["pack", { key: "F10", shiftKey: true }], ["pack", { key: "ContextMenu" }],
  ["tag", { key: "F10", shiftKey: true }],
] as const)("%s opens the same menu from the keyboard (%o), once, and the next activation still opens it", (kind, keys) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn(), menu = vi.fn();
  const pack = { packId: "p", title: "Pack", state: "ON" as const, beatCount: 1, coverBeatIds: [], expiresAt: null, plays: 0, downloads: 0, saves: 0, version: "1", path: "/p/token" };
  try {
    act(() => root.render(kind === "folder"
      ? <PileCard title="Folder" note="1 beat" covers={[]} onOpen={open} onContext={menu} />
      : kind === "pack"
        ? <PacksRow packs={[pack]} coverOf={() => null} onMenu={menu} onOpen={open} />
        : <TagNavigation tags={["Jazz"]} filters={{}} tagColors={{}} onCycleTag={open} onRename={vi.fn()} onClear={vi.fn()} />));
    const button = host.querySelector<HTMLButtonElement>(kind === "tag" ? '[data-label="Jazz"]' : "button")!;
    button.focus();
    const key = new KeyboardEvent("keydown", { ...keys, bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(key); });
    expect(key.defaultPrevented).toBe(true);
    // The browser may follow the key with its own contextmenu: it is the same menu, not a second one.
    act(() => { button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    if (kind === "tag") expect(document.querySelectorAll(".bgs-tag-menu")).toHaveLength(1);
    else if (kind === "pack") expect(menu).toHaveBeenCalledExactlyOnceWith(pack, expect.any(Number), expect.any(Number));
    else expect(menu).toHaveBeenCalledExactlyOnceWith(expect.any(Number), expect.any(Number));
    if (kind !== "tag") {
      act(() => { button.click(); });
      expect(open).toHaveBeenCalledTimes(1);
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
