// X4 — los grupos de useCatalogGalleryScope no cambian la identidad de sus miembros: un re-render sin cambios conserva las funciones
// estables (los consumidores memoizan sobre ellas, p. ej. las BeatCards y los atajos).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountEditHarness, type EditHarness } from "../helpers/catalogEditHarness";

let h: EditHarness | undefined;
beforeEach(() => { vi.useFakeTimers(); vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
afterEach(async () => { vi.restoreAllMocks(); await h?.teardown(); h = undefined; vi.useRealTimers(); });

describe("useCatalogGalleryScope: identidad de los miembros agrupados", () => {
  it("un re-render sin cambios conserva las funciones estables de cada grupo y la superficie sigue acotada", async () => {
    h = await mountEditHarness();
    await h.flush();
    const before = h.scope();
    await h.rerender();
    await h.flush();
    const after = h.scope();
    expect(after).not.toBe(before);
    const stable: Array<[string, (s: typeof before) => unknown]> = [
      ["filters.setSearch", (s) => s.filters.setSearch], ["filters.setSortBy", (s) => s.filters.setSortBy], ["filters.handleTagClick", (s) => s.filters.handleTagClick],
      ["playbar.onToggle", (s) => s.playbar.onToggle], ["playbar.onSeek", (s) => s.playbar.onSeek], ["playbar.onToggleQueue", (s) => s.playbar.onToggleQueue],
      ["actions.toggleSelection", (s) => s.actions.toggleSelection], ["actions.finishSelection", (s) => s.actions.finishSelection],
      ["actions.onDelete", (s) => s.actions.onDelete], ["editor.replaceAudioByDrop", (s) => s.editor.replaceAudioByDrop], ["actions.onCloudFiles", (s) => s.actions.onCloudFiles],
      ["imports.addBeatsAndReview", (s) => s.imports.addBeatsAndReview], ["actions.openTagRename", (s) => s.actions.openTagRename], ["toBeat", (s) => s.toBeat], ["isSelected", (s) => s.isSelected],
    ];
    for (const [name, pick] of stable) expect(pick(after), name).toBe(pick(before));
    expect(Object.keys(after).length).toBeLessThanOrEqual(30);
  });
});
