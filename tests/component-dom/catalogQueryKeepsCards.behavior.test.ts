// Pendiente 11 (2026-12-19): al cambiar el orden o un filtro la Gallery no se vacía. Las tarjetas confirmadas de la consulta anterior
// siguen a la vista (`previous`) hasta que llega el primer bloque de la nueva, y se sustituyen de una vez; si la nueva falla, se van y se
// ve el estado de error normal (nunca se presentan como resultado de otra consulta).
import { describe, expect, it } from "vitest";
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
});
