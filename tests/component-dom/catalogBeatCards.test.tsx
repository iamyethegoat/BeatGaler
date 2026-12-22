// C11: las BeatCards del catálogo. La viva es la BeatCard misma; la de una subida en curso (E83) produce el MISMO DOM que BeatCard
// con sus props inertes explícitas y no reacciona: sin reproducción, sin menú y sin selección.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import BeatCard from "../../src/components/BeatCard";
import { CatalogBeatCard, ProvisionalBeatCard } from "../../src/features/library/catalog/CatalogBeatCards";
import type { Beat } from "../../src/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement | null = null;
let root: Root | null = null;
afterEach(async () => { await act(async () => { root?.unmount(); }); host?.remove(); host = null; root = null; });
async function mount(el: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(el); });
  return host;
}
const beat = { id: "beat-1", name: "Mi Beat", bpm: "120", key: "Cm", tags: ["trap", "dark"], rating: 3, cloud_status: "SYNCED", path: "", added_at: 1 } as unknown as Beat;
const fn = () => undefined;
const actions = () => ({ onBulkEdit: vi.fn(), onBulkDelete: vi.fn(), onPlay: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onAddToQueue: vi.fn(), onCloudFiles: vi.fn(), onToggleSelect: vi.fn() });

describe("CatalogBeatCard / ProvisionalBeatCard", () => {
  it("la tarjeta viva es la BeatCard (interactiva por defecto)", () => {
    expect(CatalogBeatCard).toBe(BeatCard);
  });

  it("provisional (E83): el mismo DOM que BeatCard con sus props inertes explícitas", async () => {
    const a = (await mount(<BeatCard beat={beat} interactive={false} playbackInteractive={false} playing={false} selected={false} selectedCount={0} selectMode={false}
      onBulkEdit={fn} onBulkDelete={fn} onPlay={fn} onEdit={fn} onDelete={fn} onAddToQueue={fn} onCloudFiles={fn} onToggleSelect={fn} />)).innerHTML;
    await act(async () => { root!.unmount(); }); host!.remove(); root = null;
    const b = (await mount(<ProvisionalBeatCard beat={beat} />)).innerHTML;
    expect(a.length).toBeGreaterThan(200);
    expect(b).toBe(a);
  });

  it("provisional: ni reproduce, ni abre menú, ni selecciona", async () => {
    const el = await mount(<ProvisionalBeatCard beat={beat} />);
    const cover = el.querySelector<HTMLElement>('[data-beat-artwork-id="beat-1"]')!;
    expect(cover.getAttribute("aria-disabled")).toBe("true");
    expect(el.querySelector<HTMLButtonElement>(".bg-card-more")!.disabled).toBe(true);
    await act(async () => { cover.click(); el.querySelector(".bg-card")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    expect(document.querySelector(".bg-card-menu")).toBeNull();
  });

  it("las acciones vivas llegan a la tarjeta", async () => {
    const live = actions();
    const el = await mount(<CatalogBeatCard beat={beat} playbackInteractive playing={false} selected={false} selectedCount={0} selectMode={false} {...live} />);
    await act(async () => { el.querySelector<HTMLElement>('[data-beat-artwork-id="beat-1"]')!.click(); });
    expect(live.onPlay).toHaveBeenCalledExactlyOnceWith(beat);
    await act(async () => { el.querySelector<HTMLElement>(".bg-card-title")!.click(); });
    expect(live.onEdit).toHaveBeenCalledExactlyOnceWith(beat); // the name opens Edit (there is no detail view)
  });
});
