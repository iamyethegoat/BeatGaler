// @vitest-environment jsdom
// Gallery corrections (2026-12-07): fast selection never loses a click, Shift selects a range and marks the cards on
// screen, the card menu and the header menus close on scroll, the browser does not drag covers, and Space belongs to
// playback unless the keyboard put the focus on a control.
import React, { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogBeatCard } from "../../src/features/library/catalog/CatalogBeatCards";
import { createCatalogApi } from "../../src/features/library/catalog/catalogApi";
import { createCatalogCommandsApi } from "../../src/features/library/catalog/catalogCommandsApi";
import { createGallerySelection } from "../../src/features/library/catalog/catalogGallerySelection";
import { createCatalogInteractionStore, type InteractionQuery } from "../../src/features/library/catalog/catalogInteractionStore";
import { MenuButton } from "../../src/design-system/components";
import { useAppShortcuts } from "../../src/app/useAppShortcuts";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import type { Beat } from "../../src/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDS = Array.from({ length: 12 }, (_, i) => `g${i}`);
const beatOf = (id: string) => ({ id, name: `Beat ${id}`, bpm: "120", key: "Cm", tags: [], rating: 3, path: "", added_at: 1 }) as unknown as Beat;
const noop = () => undefined;

function harness() {
  const server = createCatalogFakeCommands({ beats: fakeBeats(12) });
  const common = { fetchImpl: server.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }) };
  const store = createCatalogInteractionStore({ commands: createCatalogCommandsApi(common), api: createCatalogApi(common), accountId: () => "acc-1", consumerId: "test", sleep: async () => {}, pollIntervalMs: 1 });
  const query: InteractionQuery = { filters: { state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any" }, sort: "manual", revision: server.revision() };
  const selection = createGallerySelection({ store, query, ordinalOf: (id) => IDS.indexOf(id), residentIds: () => IDS, setSelectMode: noop, setNotice: noop, refreshAfterMutation: noop });
  return { server, store, selection };
}
type Harness = ReturnType<typeof harness>;

function Cards({ h, selectMode = true, onEdit = noop }: { h: Harness; selectMode?: boolean; onEdit?: (beat: Beat) => void }) {
  const snapshot = useSyncExternalStore(h.store.subscribe, h.store.getSnapshot);
  return <>{IDS.map((id) => (
    <CatalogBeatCard key={id} beat={beatOf(id)} playbackInteractive playing={false}
      selected={h.store.isSelected(id)} selectedCount={snapshot.selection.count} selectMode={selectMode}
      onBulkEdit={noop} onBulkDelete={noop} onPlay={noop} onEdit={onEdit} onDelete={noop} onAddToQueue={noop} onCloudFiles={noop}
      onToggleSelect={(beat, event) => h.selection.toggleSelection(beat, event.shiftKey)} />
  ))}</>;
}

let host: HTMLDivElement; let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const cover = (id: string) => host.querySelector<HTMLButtonElement>(`[data-beat-artwork-id="${id}"]`)!;
const checked = () => IDS.filter((id) => cover(id).getAttribute("aria-checked") === "true");
const click = (node: Element, init: MouseEventInit = {}) => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
const turn = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
/** Waits until no selection request is in flight (status neither "preparing" nor "pending") and two further turns bring nothing new. */
async function settle(h: Harness) {
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 3; i++) {
    await turn();
    const { status } = h.store.getSnapshot().selection;
    quiet = status === "preparing" || status === "pending" ? 0 : quiet + 1;
  }
}

describe("selection by click", () => {
  it("selects every card clicked in quick succession, at once on screen and then on the server", async () => {
    const h = harness();
    await act(async () => root.render(<Cards h={h} />));
    const quick = ["g1", "g4", "g2", "g7", "g9", "g0"];
    // No waiting between clicks: the first is still creating the selection when the last arrives.
    act(() => { for (const id of quick) click(cover(id)); });
    expect(checked()).toEqual([...quick].sort((a, b) => IDS.indexOf(a) - IDS.indexOf(b)));
    await settle(h);
    const s = h.store.getSnapshot().selection;
    expect([s.status, s.count]).toEqual(["active", quick.length]);
    expect(h.server.selection(s.selectionId!)!.ops.map((op) => op.kind === "INCLUDE_IDS" && op.beatIds[0])).toEqual(quick);
    expect(checked().length).toBe(quick.length);
    // Two quick clicks on the same card leave it as it was.
    act(() => { click(cover("g1")); click(cover("g1")); });
    await settle(h);
    expect(h.store.getSnapshot().selection.count).toBe(quick.length);
    expect(cover("g1").getAttribute("aria-checked")).toBe("true");
  });

  it("Shift + click selects from the last card clicked to this one and marks the cards between them", async () => {
    const h = harness();
    await act(async () => root.render(<Cards h={h} />));
    act(() => { click(cover("g2")); click(cover("g6"), { shiftKey: true }); });
    await settle(h);
    expect(checked()).toEqual(["g2", "g3", "g4", "g5", "g6"]);
    expect(h.store.getSnapshot().selection.count).toBe(5);
    // The anchor stays: a second Shift + click extends from the same card, also backwards.
    act(() => { click(cover("g0"), { shiftKey: true }); });
    await settle(h);
    expect(checked()).toEqual(["g0", "g1", "g2", "g3", "g4", "g5", "g6"]);
  });

  it("while selecting, a click on the name selects the card instead of opening the beat", async () => {
    const h = harness(); const onEdit = vi.fn();
    await act(async () => root.render(<Cards h={h} onEdit={onEdit} />));
    act(() => { click(host.querySelector('[data-beat-card-id="g3"] .bg-card-title')!); });
    await settle(h);
    expect(checked()).toEqual(["g3"]); expect(onEdit).not.toHaveBeenCalled();
  });

  it("clicks still in the queue do not bring a selection back after Done", async () => {
    const h = harness();
    await act(async () => root.render(<Cards h={h} />));
    act(() => { click(cover("g1")); click(cover("g2")); h.selection.finishSelection(); });
    await settle(h);
    expect([h.store.getSnapshot().selection.status, h.store.getSnapshot().selection.count]).toEqual(["none", 0]);
    expect(checked()).toEqual([]);
  });
});

describe("card", () => {
  it("its menu closes as soon as anything scrolls", async () => {
    const h = harness();
    await act(async () => root.render(<div data-library-scroll><Cards h={h} selectMode={false} /></div>));
    await act(async () => { click(host.querySelector('[data-beat-card-id="g1"] .bg-card-more')!); });
    expect(document.querySelector('[role="menu"][aria-label="Beat actions"]')).not.toBeNull();
    // Scroll events do not bubble: this is the gallery's scroller, not the window.
    await act(async () => { host.querySelector("[data-library-scroll]")!.dispatchEvent(new Event("scroll")); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("the browser cannot drag its cover", async () => {
    const h = harness();
    await act(async () => root.render(<Cards h={h} selectMode={false} />));
    const drag = new Event("dragstart", { bubbles: true, cancelable: true });
    cover("g1").dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(true);
  });
});

describe("menu opened from a button", () => {
  const items = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
  const open = () => act(async () => { click(host.querySelector('[data-testid="opener"]')!); });
  const render = (stay: boolean, onPick = noop) => act(async () => root.render(
    <MenuButton label="Test" stay={stay} items={items} onPick={onPick}>{(isOpen, toggle) => <button type="button" data-testid="opener" aria-expanded={isOpen} onClick={toggle}>open</button>}</MenuButton>));

  it("closes on scroll, and on a choice unless it is told to stay", async () => {
    const onPick = vi.fn();
    await render(false, onPick); await open();
    await act(async () => { document.body.dispatchEvent(new Event("scroll")); });
    expect(host.querySelector('[role="menu"]')).toBeNull();
    await open(); await act(async () => { click(host.querySelectorAll('[role="menuitem"]')[1]); });
    expect(host.querySelector('[role="menu"]')).toBeNull();
    await render(true, onPick); await open(); await act(async () => { click(host.querySelectorAll('[role="menuitem"]')[0]); });
    expect(host.querySelector('[role="menu"]')).not.toBeNull();
    expect(onPick.mock.calls).toEqual([["b"], ["a"]]);
  });
});

describe("Space", () => {
  function Surface({ toggle }: { toggle: () => void }) {
    useAppShortcuts({ togglePauseRef: { current: toggle }, clearSelection: noop, setDrawer: noop, setShowAdd: noop, setShowSettings: noop, closeQueue: noop, setShowUpload: noop });
    return <>
      <button type="button" data-testid="plain">Sort</button>
      <div contentEditable suppressContentEditableWarning data-testid="editable" tabIndex={0}>text</div>
      <div role="menu"><button type="button" role="menuitem" data-testid="item">Item</button></div>
      <div role="dialog"><button type="button" data-testid="in-dialog">Save</button></div>
    </>;
  }
  const key = (target: Element, name: string, type = "keydown", init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const node = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

  it("plays or pauses and takes the focus off a control that was only clicked; never presses it", async () => {
    const toggle = vi.fn();
    await act(async () => root.render(<Surface toggle={toggle} />));
    const plain = node("plain");
    plain.dispatchEvent(new Event("pointerdown", { bubbles: true })); plain.focus();
    expect(key(plain, " ")).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(plain);
    // Its keyup is taken too (a button is pressed on keyup), and holding the key does not toggle again.
    expect(key(document.body, " ", "keyup")).toBe(true);
    expect(key(document.body, " ", "keydown", { repeat: true })).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("any other key (Shift for a range) takes the focus off a clicked control, so the browser draws no ring; Enter still presses it", async () => {
    const toggle = vi.fn();
    await act(async () => root.render(<Surface toggle={toggle} />));
    const plain = node("plain");
    plain.dispatchEvent(new Event("pointerdown", { bubbles: true })); plain.focus();
    expect(key(plain, "Enter")).toBe(false); expect(document.activeElement).toBe(plain);
    expect(key(plain, "Shift")).toBe(false); expect(document.activeElement).not.toBe(plain);
    const inDialog = node("in-dialog");
    inDialog.dispatchEvent(new Event("pointerdown", { bubbles: true })); inDialog.focus();
    key(inDialog, "Shift"); expect(document.activeElement).toBe(inDialog);
    expect(toggle).not.toHaveBeenCalled();
  });

  it("presses the control when Tab put the focus on it, until the pointer is used again", async () => {
    const toggle = vi.fn();
    await act(async () => root.render(<Surface toggle={toggle} />));
    const plain = node("plain");
    key(document.body, "Tab"); plain.focus();
    expect(key(plain, " ")).toBe(false);
    expect(key(plain, " ", "keyup")).toBe(false);
    expect(toggle).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(plain);
    plain.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(key(plain, " ")).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("keeps its own meaning where something is written and inside an open menu or dialog", async () => {
    const toggle = vi.fn();
    await act(async () => root.render(<Surface toggle={toggle} />));
    for (const id of ["editable", "item", "in-dialog"]) expect(key(node(id), " ")).toBe(false);
    expect(toggle).not.toHaveBeenCalled();
  });
});
