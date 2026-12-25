// Pendiente 11 (2026-12-19): al cambiar el orden o un filtro la Gallery no se vacía. Las tarjetas confirmadas de la consulta anterior
// siguen a la vista (`previous`) hasta que llega el primer bloque de la nueva, y se sustituyen de una vez; si la nueva falla, se van y se
// ve el estado de error normal (nunca se presentan como resultado de otra consulta).
import { describe, expect, it, vi } from "vitest";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { createCatalogQueryStore } from "../../src/features/library/catalog/catalogQueryStore";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { settle } from "../helpers/testUtils";

describe("catalogQueryStore · a new query keeps the cards on show", () => {
  it("a sort change never publishes an empty Gallery, and swaps the cards in one publish", async () => {
    const api = createCatalogFakeApi({ n: 500 });
    const store = createCatalogQueryStore({ api, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    const emptyPublishes: string[] = [];
    store.subscribe(() => { const s = store.getSnapshot(); if (s.blocks.length === 0) emptyPublishes.push(s.status); });
    api.fake.hold();
    const pending = store.setSort("bpm");
    await settle();
    const during = store.getSnapshot();
    expect([during.status, during.previous, during.blocks[0]?.items.length, during.sort]).toEqual(["loading", true, 240, "bpm"]);
    api.fake.release(); await pending; await settle();
    const after = store.getSnapshot();
    expect([after.status, after.previous, after.sort]).toEqual(["ready", false, "bpm"]);
    expect(store.itemAt(0)!.id).toBe(api.fake.sorted("bpm")[0]);
    expect(emptyPublishes).toEqual([]);
  });

  it("the cards on show say which query they answer until the new block swaps them (a folder's head follows them)", async () => {
    const api = createCatalogFakeApi({ n: 300 });
    const store = createCatalogQueryStore({ api, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    const gallery = store.getSnapshot().filters;
    const folder = { ...gallery, folder: "F1" };
    const mixed: string[] = [];
    // Whatever is published, `shownFilters` moves only together with the cards.
    let last = store.getSnapshot();
    store.subscribe(() => { const s = store.getSnapshot(); if (s.blocks === last.blocks && s.shownFilters !== last.shownFilters) mixed.push(s.status); last = s; });
    api.fake.hold();
    const pending = store.setQuery(folder);
    await settle();
    expect([store.getSnapshot().previous, store.getSnapshot().filters, store.getSnapshot().shownFilters]).toEqual([true, folder, gallery]);
    api.fake.release(); await pending; await settle();
    expect([store.getSnapshot().previous, store.getSnapshot().shownFilters]).toEqual([false, folder]);
    // A query that fails leaves nothing of the previous one: neither its cards nor its place.
    api.fake.setFailure({ kind: "offline" });
    await store.setQuery(gallery); await settle();
    expect([store.getSnapshot().blocks.length, store.getSnapshot().shownFilters]).toEqual([0, gallery]);
    expect(mixed).toEqual([]);
  });

  it("a beat present in both orders keeps its object, so its card is not drawn again", async () => {
    const api = createCatalogFakeApi({ n: 100 });
    const store = createCatalogQueryStore({ api, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    const before = new Map(store.getSnapshot().blocks[0].items.map((item) => [item.id, item]));
    await store.setSort("bpm"); await settle();
    const after = store.getSnapshot().blocks[0].items;
    expect(after.every((item) => before.get(item.id) === item)).toBe(true);
  });

  it("if the new query fails, the previous cards go and the error shows", async () => {
    const api = createCatalogFakeApi({ n: 300 });
    const store = createCatalogQueryStore({ api, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    api.fake.setFailure({ kind: "offline" });
    await store.setSort("bpm"); await settle();
    const s = store.getSnapshot();
    expect([s.status, s.previous, s.blocks.length]).toEqual(["offline", false, 0]);
  });

  it("a refresh that takes over that load and fails says so too: the Gallery is never left loading", async () => {
    const api = createCatalogFakeApi({ n: 300 });
    const store = createCatalogQueryStore({ api, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    api.fake.hold();
    const pending = store.setSort("bpm");
    store.notifyLibraryChanged();
    api.fake.setFailure({ kind: "offline" });
    api.fake.release(); await pending; await settle();
    const s = store.getSnapshot();
    expect([s.status, s.previous, s.blocks.length, s.edgeError?.code]).toEqual(["offline", false, 0, "OFFLINE"]);
  });

  it("a library that changes again during every refresh is asked with growing pauses, not without rest", async () => {
    const api = createCatalogFakeApi({ n: 300 });
    let asked = 0; let stale = false;
    const listBeats: typeof api.listBeats = async (...args) => {
      if (!stale) return api.listBeats(...args);
      if (++asked > 500) stale = false; // without pauses it would never end
      throw new CatalogApiError(409, "CURSOR_STALE", "stale", {});
    };
    const store = createCatalogQueryStore({ api: { ...api, listBeats }, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    vi.useFakeTimers();
    try {
      stale = true;
      store.notifyLibraryChanged();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(asked).toBeGreaterThan(2);
      expect(asked).toBeLessThan(10);
      stale = false;
      const settled = asked;
      await vi.advanceTimersByTimeAsync(20_000);
      expect([asked, store.getSnapshot().status, store.getSnapshot().blocks.length]).toEqual([settled, "ready", 1]);
    } finally { vi.useRealTimers(); }
  });
});
