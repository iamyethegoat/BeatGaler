// @vitest-environment node
// Ola 0 — Cola de portadas de la Gallery: concurrencia acotada; en cuanto queda un turno libre pasan antes las tarjetas montadas más
// recientemente (las que se ven tras un desplazamiento) y se descartan, sin contar como fallo, las de tarjetas que ya salieron de la pantalla.
// Sin red: doble del catálogo (fetch + puerto Direct). Etiqueta: FAKES.
import { describe, expect, it } from "vitest";
import { ARTWORK_DROPPED, createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import { createKnownGalleryCards } from "../../src/features/library/catalog/catalogGalleryCards";
import type { CatalogBeatDto } from "../../src/features/library/catalog/catalogApi";
import type { DirectPort } from "../../src/features/library/catalog/catalogDirectTypes";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";

const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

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
  const firstMessage = async (beat: string) => Number((await client.access(`f-${beat}`)).parts[0].direct!.messageId);
  return { server, client, started, release, firstMessage };
}
const ref = (beat: string) => ({ fileId: `f-${beat}`, revision: "1" });

describe("cola de portadas", () => {
  it("con el turno ocupado: lo montado después pasa antes y lo que ya no se ve se descarta (sin descargarlo)", async () => {
    const h = harness();
    const ids = ["g1", "g2", "g3", "g4", "g5"];
    const first = new Map<number, string>(); for (const id of ids) first.set(await h.firstMessage(id), id);
    const shown = new Set(ids);
    const wanted = (id: string) => ({ wanted: () => shown.has(id) });

    // Un render: g1 ocupa el único turno; g2 y g3 esperan.
    const p1 = h.client.loadArtwork(ref("g1"), "g1", wanted("g1"));
    const p2 = h.client.loadArtwork(ref("g2"), "g2", wanted("g2"));
    const p3 = h.client.loadArtwork(ref("g3"), "g3", wanted("g3"));
    await settle();
    expect(h.client.metrics).toMatchObject({ artworkRunning: 1, artworkQueued: 2 });
    // Desplazamiento: g3 sale de la pantalla y entran g4 y g5 (render posterior).
    shown.delete("g3");
    const p4 = h.client.loadArtwork(ref("g4"), "g4", wanted("g4"));
    const p5 = h.client.loadArtwork(ref("g5"), "g5", wanted("g5"));
    h.release();

    const [u1, u2, u4, u5] = await Promise.all([p1, p2, p4, p5]);
    expect(new Set([u1, u2, u4, u5]).size).toBe(4);
    await expect(p3).rejects.toMatchObject({ code: ARTWORK_DROPPED });
    const order = h.started.filter((m) => first.has(m)).map((m) => first.get(m));
    expect(order).toEqual(["g1", "g4", "g5", "g2"]);
    expect(h.client.metrics).toMatchObject({ artworkDropped: 1, artworkRunning: 0, artworkQueued: 0 });

    // Al volver a la pantalla se pide de nuevo y llega.
    shown.add("g3");
    expect(await h.client.loadArtwork(ref("g3"), "g3", wanted("g3"))).toMatch(/^blob:fake\//);
  });

  it("sin `wanted` (otros consumidores) nunca se descarta", async () => {
    const h = harness();
    const a = h.client.loadArtwork(ref("g6"), "g6");
    const b = h.client.loadArtwork(ref("g7"), "g7");
    h.release();
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
    expect(h.client.metrics.artworkDropped).toBe(0);
  });
});

describe("tarjetas de la Gallery", () => {
  const dto = (id: string, over: Partial<CatalogBeatDto> = {}): CatalogBeatDto => ({ id, version: "1", state: "ACTIVE", name: `Beat ${id}`, bpm: "120", key: "cm", tags: ["trap"], rating: 0, color: null, color2: null, artwork: { fileId: `art-${id}`, revision: "1" }, playback: null, hasArtwork: true, hasWav: false, hasStems: false, hasProject: false, fileCount: 1, ...over } as CatalogBeatDto);

  it("una portada descartada porque la tarjeta salió no se marca como fallida; un fallo real sí", async () => {
    const cards = createKnownGalleryCards();
    cards.forRender({ artworkUrls: {}, playingId: null, getSeededArtwork: () => undefined }).toBeat(dto("a"));
    cards.forRender({ artworkUrls: {}, playingId: null, getSeededArtwork: () => undefined }).toBeat(dto("b"));
    const reject = { a: { code: ARTWORK_DROPPED }, b: { code: "MEDIA_UNAVAILABLE" } } as Record<string, unknown>;
    let urls: Record<string, string> = {};
    const load = cards.bindArtworkLoader({ loadArtwork: async (_ref, id) => { throw reject[id]; } }, (update) => { urls = update(urls); });
    load("a", 0); load("b", 1);
    await settle();
    expect(urls).toEqual({ "art-b": "" });
  });

  it("el mismo contenido devuelve el mismo objeto Beat (la tarjeta con memo no se vuelve a dibujar); un cambio, uno nuevo", () => {
    const cards = createKnownGalleryCards();
    const view = (artworkUrls: Record<string, string> = {}) => cards.forRender({ artworkUrls, playingId: null, getSeededArtwork: () => undefined });
    const first = view().toBeat(dto("a"));
    expect(view().toBeat(dto("a"))).toBe(first); // DTO nuevo, mismo contenido (recarga del bloque)
    const renamed = view().toBeat(dto("a", { name: "Otro" }));
    expect(renamed).not.toBe(first); expect(renamed.name).toBe("Otro");
    const withCover = view({ "art-a": "blob:cover" }).toBeat(dto("a", { name: "Otro" }));
    expect(withCover).not.toBe(renamed); expect(withCover.image_base64).toBe("blob:cover");
    expect(view({ "art-a": "blob:cover" }).toBeat(dto("a", { name: "Otro", tags: ["trap"] }))).toBe(withCover);
  });
});
