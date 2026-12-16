// @vitest-environment node
// Ola 0 — Cola de portadas de la Gallery: concurrencia acotada; en cuanto queda un turno libre pasan antes las tarjetas montadas más
// recientemente (las que se ven tras un desplazamiento) y se descartan, con AbortError y sin contar como fallo, las que ya no espera nadie
// (la señal de cada tarjeta se aborta al desmontarla). Sin red: doble del catálogo (fetch + puerto Direct). Etiqueta: FAKES.
import { describe, expect, it } from "vitest";
import { createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import { createKnownGalleryCards } from "../../src/features/library/catalog/catalogGalleryCards";
import type { CatalogBeatDto } from "../../src/features/library/catalog/catalogApi";
import type { DirectPort } from "../../src/features/library/catalog/catalogDirectTypes";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { settle } from "../helpers/testUtils";

function harness() {
  const server = createCatalogFakeCommands({ beats: fakeBeats(12) });
  const started: number[] = []; // messageId de cada lectura, en orden
  const waiting: Array<() => void> = []; let hold = true;
  const direct = { ...server.directPort, async read(ref, o) {
    started.push(Number(ref.messageId));
    if (hold) await new Promise<void>((r) => waiting.push(r));
    return server.directPort.read(ref, o);
  } } as DirectPort;
  let n = 0;
  const client = createCatalogMediaClient({ direct, fetchImpl: server.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }), accountId: () => "acc-1", artworkConcurrency: 1, createObjectURL: () => `blob:fake/${++n}`, revokeObjectURL: () => {} });
  const release = () => { hold = false; for (const r of waiting.splice(0)) r(); };
  /** messageId de la primera parte de cada archivo, para leer `started` como beats. */
  const firstMessage = async (beat: string) => Number((await client.access(`f-${beat}`)).encryption.parts[0].messageId);
  return { server, client, started, release, firstMessage };
}
const ref = (beat: string) => ({ fileId: `f-${beat}`, revision: "1" });

describe("cola de portadas", () => {
  it("con el turno ocupado: lo montado después pasa antes y lo que ya no se ve se descarta (sin descargarlo)", async () => {
    const h = harness();
    const ids = ["g1", "g2", "g3", "g4", "g5"];
    const first = new Map<number, string>(); for (const id of ids) first.set(await h.firstMessage(id), id);
    const mounts = new Map(ids.map((id) => [id, new AbortController()]));
    const mounted = (id: string) => ({ signal: mounts.get(id)!.signal });

    // Un render: g1 ocupa el único turno; g2 y g3 esperan.
    const p1 = h.client.loadArtwork(ref("g1"), "g1", mounted("g1"));
    const p2 = h.client.loadArtwork(ref("g2"), "g2", mounted("g2"));
    const p3 = h.client.loadArtwork(ref("g3"), "g3", mounted("g3"));
    await settle(10);
    expect(h.client.metrics).toMatchObject({ artworkRunning: 1, artworkQueued: 2 });
    // Desplazamiento: g3 sale de la pantalla (se aborta su señal) y entran g4 y g5 (render posterior).
    mounts.get("g3")!.abort();
    await expect(p3).rejects.toMatchObject({ name: "AbortError" });
    expect(h.client.metrics).toMatchObject({ artworkDropped: 1, artworkQueued: 1 }); // sale de la cola en el acto
    const p4 = h.client.loadArtwork(ref("g4"), "g4", mounted("g4"));
    const p5 = h.client.loadArtwork(ref("g5"), "g5", mounted("g5"));
    h.release();

    const [u1, u2, u4, u5] = await Promise.all([p1, p2, p4, p5]);
    expect(new Set([u1, u2, u4, u5]).size).toBe(4);
    const order = h.started.filter((m) => first.has(m)).map((m) => first.get(m));
    expect(order).toEqual(["g1", "g4", "g5", "g2"]);
    expect(h.client.metrics).toMatchObject({ artworkDropped: 1, artworkRunning: 0, artworkQueued: 0 });

    // Al volver a la pantalla se pide de nuevo (otra señal) y llega.
    expect(await h.client.loadArtwork(ref("g3"), "g3", { signal: new AbortController().signal })).toMatch(/^blob:fake\//);
  });

  it("dos tarjetas con la misma portada: se descarta solo cuando las dos dejan de esperarla; sin señal (otros consumidores) nunca", async () => {
    const h = harness();
    await h.firstMessage("g6");
    const busy = h.client.loadArtwork(ref("g6"), "g6"); // ocupa el turno
    await settle(10);
    const a = new AbortController(); const b = new AbortController();
    const pa = h.client.loadArtwork(ref("g7"), "g7", { signal: a.signal });
    const pb = h.client.loadArtwork(ref("g7"), "g7", { signal: b.signal });
    const always = h.client.loadArtwork(ref("g8"), "g8");
    await settle(10);
    a.abort(); await settle(); expect(h.client.metrics).toMatchObject({ artworkQueued: 2, artworkDropped: 0 });
    b.abort(); await expect(Promise.all([pa, pb])).rejects.toMatchObject({ name: "AbortError" });
    expect(h.client.metrics).toMatchObject({ artworkQueued: 1, artworkDropped: 1 });
    h.release();
    await expect(Promise.all([busy, always])).resolves.toHaveLength(2);
    const aborted = new AbortController(); aborted.abort();
    await expect(h.client.loadArtwork(ref("g9"), "g9", { signal: aborted.signal })).rejects.toMatchObject({ name: "AbortError" }); // ya abortada: ni se pide
  });
});

describe("tarjetas de la Gallery", () => {
  const dto = (id: string, over: Partial<CatalogBeatDto> = {}): CatalogBeatDto => ({ id, version: "1", state: "ACTIVE", name: `Beat ${id}`, bpm: "120", key: "cm", tags: ["trap"], rating: 0, color: null, color2: null, artwork: { fileId: `art-${id}`, revision: "1" }, playback: null, hasArtwork: true, hasWav: false, hasStems: false, hasProject: false, fileCount: 1, ...over } as CatalogBeatDto);
  const view = (cards: ReturnType<typeof createKnownGalleryCards>, artworkUrls: Record<string, string> = {}) => cards.forRender({ artworkUrls, playingId: null, getSeededArtwork: () => undefined });

  it("una portada cancelada (AbortError) no se marca como fallida; un fallo real sí", async () => {
    const cards = createKnownGalleryCards();
    view(cards).toBeat(dto("a")); view(cards).toBeat(dto("b"));
    const reject = { a: Object.assign(new Error("gone"), { name: "AbortError" }), b: { code: "MEDIA_UNAVAILABLE" } } as Record<string, unknown>;
    let urls: Record<string, string> = {};
    const load = cards.bindArtworkLoader({ loadArtwork: async (_ref, id) => { throw reject[id]; } }, (update) => { urls = update(urls); });
    load("a", 0); load("b", 1);
    await settle(10);
    expect(urls).toEqual({ "art-b": "" });
  });

  it("cada montaje lleva su señal: desmontar la aborta; volver a montar con otra portada aborta la anterior; la misma portada sigue", () => {
    const cards = createKnownGalleryCards();
    view(cards).toBeat(dto("a"));
    const signals: AbortSignal[] = [];
    const load = cards.bindArtworkLoader({ loadArtwork: (_ref, _id, o) => { signals.push(o!.signal!); return new Promise<string>(() => {}); } }, () => {});
    load("a", 0); expect(signals[0].aborted).toBe(false);
    load("a", 0); expect(signals.map((s) => s.aborted)).toEqual([true, false]); // la nueva petición ya está hecha cuando se aborta la anterior
    cards.onUnmountCard("a"); expect(signals[1].aborted).toBe(true);
  });

  it("el mismo DTO devuelve el mismo objeto Beat (la tarjeta con memo no se vuelve a dibujar); otro DTO o la portada, uno nuevo", () => {
    const cards = createKnownGalleryCards();
    const a = dto("a");
    const first = view(cards).toBeat(a);
    expect(view(cards).toBeat(a)).toBe(first); // el almacén entrega el mismo objeto si no cambió (catalogQueryStore)
    const renamed = dto("a", { name: "Otro" });
    expect(view(cards).toBeat(renamed)).not.toBe(first); expect(view(cards).toBeat(renamed).name).toBe("Otro");
    const withCover = view(cards, { "art-a": "blob:cover" }).toBeat(renamed);
    expect(withCover).not.toBe(first); expect(withCover.image_base64).toBe("blob:cover");
    expect(view(cards, { "art-a": "blob:cover" }).toBeat(renamed)).toBe(withCover);
  });
});
