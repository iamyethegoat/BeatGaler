// @vitest-environment node
// Sesión musical: orden de lo que suena (cola prioritaria en Next/ended; Previous con la canción pasada del 5 % hace seek(0) sin consumir; filtros/sort no
// tocan el audio actual; currentBeat fuera del query → primero/último; query vacío no interrumpe), Shuffle sin RNG en cliente con ronda del
// servidor (sin repetición, retry del mismo comando tras fallo de transporte, play directo consume, ronda completa/repeat, filtros → ronda
// nueva, revisión → reconstrucción preservando consumidos), fuente arrendada con refcount `player` (la evicción del grid no la libera),
// teardown por cuenta.
import { describe, expect, it, vi } from "vitest";
import { createCatalogApi, type CatalogQueryFilters } from "../../src/features/library/catalog/catalogApi";
import { createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import { createCatalogPlaybackSession, type PlaybackApi, type PlaybackQuery } from "../../src/features/library/catalog/catalogPlaybackSession";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";

function harness(opts: Parameters<typeof createCatalogFakeCommands>[0] = {}) {
  const server = createCatalogFakeCommands({ beats: fakeBeats(12), rng: (() => { let s = 7; return () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; }; })(), ...opts });
  let fetchFail = false; let fetchCalls = 0;
  const fetchImpl: typeof fetch = async (i, init) => { fetchCalls++; if (fetchFail && String(i).includes("/next")) { fetchFail = false; throw new TypeError("network down"); } return server.fetchImpl(i, init); };
  const common = { fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }) };
  const cmd = createCatalogApi(common); void cmd;
  const api: PlaybackApi = {
    async startRound(input) { const r = await fetchImpl("https://cloud.invalid/api/catalog/v1/playback/rounds", { method: "POST", headers: { "X-Catalog-Era": "e", "X-Catalog-Epoch": "1", "Content-Type": "application/json" }, body: JSON.stringify(input) }); const b = await r.json(); if (!r.ok) throw Object.assign(new Error(b.error), { code: b.code, status: r.status, detail: b.detail ?? {} }); return b; },
    async nextInRound(input) { const r = await fetchImpl(`https://cloud.invalid/api/catalog/v1/playback/rounds/${input.roundId}/next`, { method: "POST", headers: { "X-Catalog-Era": "e", "X-Catalog-Epoch": "1", "Content-Type": "application/json" }, body: JSON.stringify(input) }); const b = await r.json(); if (!r.ok) { const { CatalogApiError } = await import("../../src/features/library/catalog/catalogApi"); throw new CatalogApiError(r.status, b.code, b.error, b.detail ?? {}); } return b; },
    async consumeInRound(input) { const r = await fetchImpl(`https://cloud.invalid/api/catalog/v1/playback/rounds/${input.roundId}/consume`, { method: "POST", headers: { "X-Catalog-Era": "e", "X-Catalog-Epoch": "1", "Content-Type": "application/json" }, body: JSON.stringify(input) }); const b = await r.json(); if (!r.ok) { const { CatalogApiError } = await import("../../src/features/library/catalog/catalogApi"); throw new CatalogApiError(r.status, b.code, b.error, b.detail ?? {}); } return b; },
    async releaseRound(roundId) { await fetchImpl(`https://cloud.invalid/api/catalog/v1/playback/rounds/${roundId}/release`, { method: "POST", headers: { "X-Catalog-Era": "e", "X-Catalog-Epoch": "1", "Content-Type": "application/json" }, body: "{}" }); },
    async neighbor(input) { const p = new URLSearchParams({ direction: input.direction, sort: input.sort, order: input.order }); if (input.beatId) p.set("beatId", input.beatId); const r = await fetchImpl(`https://cloud.invalid/api/catalog/v1/query-sets/${input.setId}/neighbor?${p}`, { method: "GET", headers: {} }); return r.json(); },
  };
  const media = createCatalogMediaClient({ ...common, direct: server.directPort, accountId: () => "acc-1", createObjectURL: () => `blob:${Math.random()}`, revokeObjectURL: () => {} });
  const sets = new Map<string, Promise<{ setId: string; memberCount: number }>>();
  const resolveSet = (q: PlaybackQuery) => { const k = JSON.stringify([q.filters, q.revision]); if (!sets.has(k)) sets.set(k, (async () => { const r = await fetchImpl("https://cloud.invalid/api/catalog/v1/query-sets", { method: "POST", headers: { "X-Catalog-Era": "e", "X-Catalog-Epoch": "1", "Content-Type": "application/json" }, body: JSON.stringify({ query: { ...q.filters, sort: q.sort }, consumer: { id: "p", kind: "SHUFFLE" } }) }); const b = await r.json(); return { setId: b.setId, memberCount: b.memberCount }; })()); return sets.get(k)!; };
  let account = "acc-1"; const released: string[] = [];
  const session = createCatalogPlaybackSession({ api, resolveSet, resolveFile: async (beatId) => (server.beats.has(beatId) ? { fileId: `f-${beatId}`, version: String(server.beats.get(beatId)!.version) } : null), acquireSource: async (fileId) => { const l = await media.acquire(fileId, "player"); return { ...l, release() { released.push(fileId); l.release(); } }; }, accountId: () => account, consumerId: "p", idempotencyKey: () => `k-${Math.random().toString(36).slice(2)}` });
  const seeks: string[] = []; session.onEvent((e) => { if (e.kind === "seek0") seeks.push(e.beatId!); });
  const query = (over: Partial<CatalogQueryFilters> = {}, sort: PlaybackQuery["sort"] = "manual", order: PlaybackQuery["order"] = "asc"): PlaybackQuery => ({ filters: { state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any", ...over }, sort, order, revision: server.revision() });
  return { server, session, media, query, released, seeks, setFetchFail: (v: boolean) => { fetchFail = v; }, fetchCalls: () => fetchCalls, setAccount: (a: string) => { account = a; } };
}

describe("catalogPlaybackSession (V06)", () => {
  it("I2 secuencial: Next/Previous por el orden del conjunto; fuera del query → primero/último; bordes; cola prioritaria; Previous pasado el 5 % hace seek(0) sin consumir cola", async () => {
    const h = harness();
    await h.session.setQuery(h.query());
    await h.session.play({ beatId: "g3", version: "1", fileId: null });
    expect(h.session.getSnapshot().current?.beatId).toBe("g3"); expect(h.session.getSnapshot().source?.url).toMatch(/^blob:/);
    expect((await h.session.next())?.beatId).toBe("g4"); expect((await h.session.previous())?.beatId).toBe("g3");
    expect((await h.session.previous(0.5))?.beatId).toBe("g3"); expect(h.seeks).toEqual(["g3"]); // seek(0)
    h.session.enqueue({ beatId: "g9", version: "1", fileId: null }); h.session.enqueue({ beatId: "g1", version: "1", fileId: null });
    expect((await h.session.next())?.beatId).toBe("g9"); expect(h.session.getSnapshot().queue.map((t) => t.beatId)).toEqual(["g1"]);
    expect((await h.session.previous(0.9))?.beatId).toBe("g9"); expect(h.seeks).toEqual(["g3", "g9"]); expect(h.session.getSnapshot().queue.length).toBe(1, "Previous no consume la cola");
    expect((await h.session.ended())?.beatId).toBe("g1");
    // fuera del query vigente: filtro que excluye g1 → Next empieza por el primero del nuevo query; el audio actual no cambió al filtrar
    await h.session.setQuery(h.query({ includeTags: ["even"] }));
    expect(h.session.getSnapshot().current?.beatId).toBe("g1");
    expect((await h.session.next())?.beatId).toBe("g0");
    await h.session.play({ beatId: "g10", version: "1", fileId: null });
    expect(await h.session.next({ reason: "ended" })).toBeNull(); expect(h.session.getSnapshot().status).toBe("ended"); // borde final, repeat off
    h.session.setRepeat("all"); expect((await h.session.next({ reason: "ended" }))?.beatId).toBe("g0");
    // query vacío no interrumpe la canción actual ni inventa resultados
    await h.session.setQuery(h.query({ q: "zzz-no-match" }));
    expect(await h.session.next()).toBeNull(); expect(h.session.getSnapshot().current?.beatId).toBe("g0");
  });

  it("dirección del orden: Next/Previous siguen la secuencia que muestra la Gallery (desc = espejo); fuera del query → primero/último mostrados; bordes y repeat-all; cambiar la dirección no toca la canción", async () => {
    const h = harness();
    await h.session.setQuery(h.query({}, "manual", "desc"));
    await h.session.play({ beatId: "g3", version: "1", fileId: null });
    expect((await h.session.next())?.beatId).toBe("g2"); expect((await h.session.next())?.beatId).toBe("g1");
    expect((await h.session.previous())?.beatId).toBe("g2");
    // de vuelta al orden propio con la misma canción: el siguiente comando usa la secuencia vigente
    await h.session.setQuery(h.query({}, "manual", "asc"));
    expect(h.session.getSnapshot().current?.beatId).toBe("g2");
    expect((await h.session.next())?.beatId).toBe("g3");
    // bordes en la secuencia mostrada: en desc el último mostrado es g0 y el primero g11
    await h.session.setQuery(h.query({}, "manual", "desc"));
    await h.session.play({ beatId: "g0", version: "1", fileId: null });
    expect(await h.session.next({ reason: "ended" })).toBeNull(); expect(h.session.getSnapshot().status).toBe("ended");
    h.session.setRepeat("all"); expect((await h.session.next({ reason: "ended" }))?.beatId).toBe("g11");
    h.session.setRepeat("off");
    // canción fuera del query: Next empieza por el primero mostrado y Previous por el último
    await h.session.setQuery(h.query({ includeTags: ["even"] }, "manual", "desc"));
    await h.session.play({ beatId: "g1", version: "1", fileId: null });
    expect((await h.session.next())?.beatId).toBe("g10");
    await h.session.play({ beatId: "g1", version: "1", fileId: null });
    expect((await h.session.previous())?.beatId).toBe("g0");
    // un sort no manual también se recorre en espejo
    const byRating = [...h.server.beats.values()].sort((a, b) => b.rating - a.rating || a.rank - b.rank).map((b) => b.id);
    await h.session.setQuery(h.query({}, "rating", "desc"));
    await h.session.play({ beatId: byRating[5], version: "1", fileId: null });
    expect((await h.session.next())?.beatId).toBe(byRating[4]); expect((await h.session.previous())?.beatId).toBe(byRating[5]);
  });

  it("Shuffle: ronda del servidor sin repetición hasta completar; sort no cambia la ronda; filtros → ronda nueva; ronda completa: repeat-off detiene por ended, repeat-all abre otra; retry tras fallo de transporte repite el mismo comando", async () => {
    const h = harness();
    await h.session.setQuery(h.query({ includeTags: ["even"] })); // 6 beats
    await h.session.setShuffle(true);
    await h.session.play({ beatId: "g0", version: "1", fileId: null });
    const seen: string[] = ["g0"];
    for (let i = 0; i < 5; i++) { const t = await h.session.next(); expect(t).not.toBeNull(); seen.push(t!.beatId); }
    expect(new Set(seen).size).toBe(6, "ningún beat repetido dentro de la ronda (la actual se consumió al abrirla)");
    expect(h.session.getSnapshot().round?.remaining).toBe(0);
    h.session.setRepeat("off");
    expect(await h.session.next({ reason: "ended" })).toBeNull(); expect(h.session.getSnapshot().status).toBe("ended");
    const manual = await h.session.next(); expect(manual).not.toBeNull(); // Next manual abre otra ronda
    const round2 = h.session.getSnapshot().round!; expect(round2.remaining).toBe(4); // 6 − actual excluida − sorteado
    // sort no cambia la ronda
    await h.session.setQuery(h.query({ includeTags: ["even"] }, "name"));
    expect(h.session.getSnapshot().round?.roundId).toBe(round2.roundId);
    // fallo de transporte en next: el comando pendiente se conserva y el retry devuelve el MISMO beat sin consumir otro
    h.setFetchFail(true);
    await expect(h.session.next()).rejects.toThrow(/network down/);
    const pending = h.session.getSnapshot().lastCommand; expect(pending?.retryable).toBe(true);
    const r = await h.session.next(); expect(r).not.toBeNull();
    const srvRound = h.server.round(round2.roundId)!; expect(srvRound.remaining).toBe(3); expect(srvRound.commands.has(pending!.key)).toBe(true);
    // filtros nuevos → ronda nueva (la anterior se libera)
    await h.session.setQuery(h.query({ includeTags: ["odd"] }));
    expect(h.session.getSnapshot().round).toBeNull(); expect(h.server.round(round2.roundId)?.status).toBe("RELEASED");
    const t = await h.session.next(); expect(t).not.toBeNull(); expect(h.server.beats.get(t!.beatId)!.tags).toContain("odd");
    // repeat-all: al completar la ronda abre otra automáticamente por ended
    h.session.setRepeat("all");
    for (let i = 0; i < 20; i++) await h.session.next({ reason: "ended" });
    expect(h.session.getSnapshot().status).toBe("playing");
  });

  it("revisión nueva → ronda stale → reconstruida preservando consumidos (ningún repetido entre ambas); play directo consume el miembro; teardown libera fuente y ronda", async () => {
    const h = harness();
    await h.session.setQuery(h.query({ includeTags: ["odd"] })); // 6
    await h.session.setShuffle(true);
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) seen.add((await h.session.next())!.beatId);
    const round1 = h.session.getSnapshot().round!.roundId;
    h.server.externalEdit("g11"); // revisión nueva
    await h.session.setQuery(h.query({ includeTags: ["odd"] }));
    expect(h.session.getSnapshot().round?.stale).toBe(true);
    for (let i = 0; i < 3; i++) { const t = await h.session.next(); if (t) { expect(seen.has(t.beatId)).toBe(false); seen.add(t.beatId); } }
    expect(h.session.getSnapshot().round?.roundId).not.toBe(round1);
    expect(seen.size).toBe(6);
    // play directo de un miembro en una ronda nueva: se consume (no vuelve a salir)
    const h2 = harness(); await h2.session.setQuery(h2.query({ includeTags: ["even"] })); await h2.session.setShuffle(true);
    await h2.session.play({ beatId: "g4", version: "1", fileId: null });
    const drawn: string[] = []; for (let i = 0; i < 5; i++) drawn.push((await h2.session.next())!.beatId);
    expect(drawn).not.toContain("g4"); expect(new Set(drawn).size).toBe(5);
    const roundId = h2.session.getSnapshot().round!.roundId;
    h2.setAccount("acc-2"); await h2.session.teardown();
    expect(h2.session.getSnapshot()).toMatchObject({ current: null, round: null, queue: [], accountId: "acc-2" });
    expect(h2.released.length).toBeGreaterThan(0); expect(h2.server.round(roundId)?.status).toBe("RELEASED");
  });

  it("Shuffle: historial con cursor — Previous retrocede y Next avanza por lo que sonó antes de sortear (sin sortear ni consumir la ronda); sin historial no cambia de pista; pasado el 5 % reinicia; una canción nueva descarta lo que había por delante; la papelera la saca del historial", async () => {
    const h = harness();
    await h.session.setQuery(h.query({ includeTags: ["even"] })); // 6 beats
    await h.session.setShuffle(true);
    await h.session.play({ beatId: "g0", version: "1", fileId: null });
    const a = (await h.session.next())!.beatId; const b = (await h.session.next())!.beatId;
    const round = () => h.server.round(h.session.getSnapshot().round!.roundId)!;
    const before = { remaining: round().remaining, sequence: round().sequence };
    expect((await h.session.previous())?.beatId).toBe(a);
    expect((await h.session.previous())?.beatId).toBe("g0");
    expect(await h.session.previous()).toBeNull(); expect(h.session.getSnapshot().current?.beatId).toBe("g0");
    // tras Previous, Next vuelve a la canción de la que se salió antes de sortear
    expect((await h.session.next())?.beatId).toBe(a);
    expect((await h.session.next())?.beatId).toBe(b);
    expect({ remaining: round().remaining, sequence: round().sequence }).toEqual(before); // ni sorteo ni consumo
    const c = (await h.session.next())!.beatId;
    expect(["g0", a, b]).not.toContain(c); expect(round().remaining).toBe(before.remaining - 1);
    expect((await h.session.previous(0.5))?.beatId).toBe(c); expect(h.seeks).toEqual([c]); // seek(0)
    expect((await h.session.previous())?.beatId).toBe(b);
    // una canción nueva tras retroceder: lo que había por delante (c) sale del historial
    const d = ["g2", "g4", "g6", "g8", "g10"].find((id) => ![a, b, c].includes(id))!;
    await h.session.play({ beatId: d, version: "1", fileId: null });
    expect((await h.session.previous())?.beatId).toBe(b);
    expect((await h.session.next())?.beatId).toBe(d);
    // papelera: la actual se va y Previous vuelve a la anterior; las demás salen del historial
    h.session.confirmTrash(d); expect(h.session.getSnapshot().current).toBeNull();
    expect((await h.session.previous())?.beatId).toBe(b);
    h.session.confirmTrash(a);
    expect((await h.session.previous())?.beatId).toBe("g0");
    expect(await h.session.previous()).toBeNull();
  });
});

describe("catalogPlaybackSession: Next sin esperas", () => {
  const query: PlaybackQuery = { filters: { state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any" }, sort: "manual", order: "asc", revision: "7" };
  function make({ gated = false } = {}) {
    // Orden b0..b9; el servidor devuelve el MASTER junto al beat (sorteo y vecino).
    const neighbor = vi.fn(async ({ beatId, direction }: { beatId: string | null; direction: "next" | "previous" }) => { const i = beatId ? Number(beatId.slice(1)) : -1; const j = direction === "next" ? i + 1 : i - 1; return { beatId: `b${j}`, version: "1", fileId: `f-b${j}`, member: true, total: 10 }; });
    const draws = [{ beatId: "b7", fileId: "f-b7" as string | undefined }, { beatId: "b5", fileId: undefined }]; // el segundo, como un servidor anterior: sin MASTER
    const api = {
      neighbor, releaseRound: vi.fn(async () => ({})),
      startRound: vi.fn(async () => ({ roundId: "r1", status: "ACTIVE", remaining: 9, sequence: "0", setId: "s1" })),
      nextInRound: vi.fn(async ({ sequence }: { sequence: string }) => { const d = draws.shift()!; return { beatId: d.beatId, version: "1", fileId: d.fileId, remaining: 8, sequence: String(Number(sequence) + 1), roundComplete: false }; }),
      consumeInRound: vi.fn(async ({ sequence }: { sequence: string }) => ({ consumed: true, remaining: 8, sequence: String(Number(sequence) + 1), roundComplete: false })),
    } as unknown as PlaybackApi;
    const resolveFile = vi.fn(async (beatId: string) => ({ fileId: `f-${beatId}`, version: "1" }));
    const prefetch = vi.fn(); const acquired: string[] = []; const released: string[] = [];
    // `gated`: el audio de cada canción llega solo cuando la prueba lo abre (o lo hace fallar), como una red lenta.
    const gates = new Map<string, { open(): void; fail(): void }>();
    const session = createCatalogPlaybackSession({ api, resolveSet: async () => ({ setId: "s1", memberCount: 10 }), resolveFile, prefetch, accountId: () => "acc", consumerId: "p",
      acquireSource: async (fileId) => {
        acquired.push(fileId);
        if (gated) await new Promise<void>((open, fail) => { gates.set(fileId, { open, fail: () => fail(new Error("no audio")) }); });
        return { url: `blob:${fileId}`, cacheKey: fileId, bytes: 1, release() { released.push(fileId); } };
      } });
    return { session, neighbor, resolveFile, prefetch, acquired, released, api, open: (fileId: string) => gates.get(fileId)!.open(), fail: (fileId: string) => gates.get(fileId)!.fail() };
  }

  it("la siguiente canción secuencial se precarga al empezar la actual y Next la usa sin volver a preguntar ni pedir el detalle del beat", async () => {
    const h = make();
    await h.session.setQuery(query);
    await h.session.play({ beatId: "b1", version: "1", fileId: "f-b1" });
    await vi.waitFor(() => expect(h.prefetch).toHaveBeenCalledWith("f-b2"));
    expect(h.neighbor).toHaveBeenCalledTimes(1);
    expect((await h.session.next())?.beatId).toBe("b2");
    await vi.waitFor(() => expect(h.prefetch).toHaveBeenCalledWith("f-b3"));
    expect(h.neighbor).toHaveBeenCalledTimes(2); // la de b2 (precarga) y la de b3 (precarga); Next no preguntó
    expect(h.acquired).toEqual(["f-b1", "f-b2"]); expect(h.resolveFile).not.toHaveBeenCalled();
    // el vecino precargado deja de valer si cambia el query: Next vuelve a preguntar
    await h.session.setQuery({ ...query, sort: "name" });
    expect((await h.session.next())?.beatId).toBe("b3"); expect(h.neighbor.mock.calls[2][0]).toMatchObject({ beatId: "b2", direction: "next", sort: "name" });
    // la cabeza de la cola es la siguiente canción: se precarga al encolar
    h.session.enqueue({ beatId: "b8", version: "1", fileId: "f-b8" }); await vi.waitFor(() => expect(h.prefetch).toHaveBeenLastCalledWith("f-b8"));
    expect((await h.session.next())?.beatId).toBe("b8"); expect(h.acquired.at(-1)).toBe("f-b8");
  });

  it("Shuffle: el sorteo trae el MASTER (sin pedir el detalle del beat) y no se adelanta nada; un servidor sin MASTER se resuelve como antes", async () => {
    const h = make();
    await h.session.setQuery(query); await h.session.setShuffle(true);
    await h.session.play({ beatId: "b1", version: "1", fileId: "f-b1" });
    expect((await h.session.next())?.beatId).toBe("b7");
    expect(h.acquired).toEqual(["f-b1", "f-b7"]); expect(h.resolveFile).not.toHaveBeenCalled();
    expect(h.prefetch).not.toHaveBeenCalled(); expect(h.neighbor).not.toHaveBeenCalled();
    expect((await h.session.next())?.beatId).toBe("b5");
    expect(h.resolveFile).toHaveBeenCalledWith("b5"); expect(h.acquired.at(-1)).toBe("f-b5");
  });

  it("Shuffle: dos Anterior seguidos dan dos pasos por el historial y Next vuelve por él sin sortear", async () => {
    const h = make();
    await h.session.setQuery(query); await h.session.setShuffle(true);
    await h.session.play({ beatId: "b1", version: "1", fileId: "f-b1" });
    await h.session.next(); await h.session.next(); // b7, b5
    expect((await Promise.all([h.session.previous(), h.session.previous()])).map((t) => t?.beatId)).toEqual(["b7", "b1"]);
    expect(h.session.getSnapshot().current?.beatId).toBe("b1");
    expect((await h.session.next())?.beatId).toBe("b7"); expect((await h.session.next())?.beatId).toBe("b5");
    expect(h.api.nextInRound).toHaveBeenCalledTimes(2);
  });

  it("clics seguidos en varias tarjetas: una sola precarga, la de la canción que queda sonando", async () => {
    const h = make();
    await h.session.setQuery(query);
    for (const id of ["b1", "b4", "b6"]) await h.session.play({ beatId: id, version: "1", fileId: `f-${id}` });
    await vi.waitFor(() => expect(h.prefetch).toHaveBeenCalledWith("f-b7"));
    await new Promise((r) => setTimeout(r, 450)); // más que la espera de la precarga: no llega ninguna atrasada
    expect(h.prefetch.mock.calls).toEqual([["f-b7"]]);
    expect(h.neighbor).toHaveBeenCalledTimes(3); // el vecino (consulta ligera) se pregunta al pedir cada canción; el audio, solo el de la última
    expect(h.acquired).toEqual(["f-b1", "f-b4", "f-b6"]);
  });

  it("Next con el siguiente ya conocido: la canción mostrada cambia en el acto, sin esperar al audio; si el audio falla, vuelve la que suena", async () => {
    const h = make({ gated: true });
    await h.session.setQuery(query);
    const first = h.session.play({ beatId: "b1", version: "1", fileId: "f-b1" });
    expect(h.session.getSnapshot().pending?.beatId).toBe("b1"); // un clic en una tarjeta también se muestra ya
    h.open("f-b1"); await first;
    expect(h.session.getSnapshot()).toMatchObject({ pending: null, status: "playing", current: { beatId: "b1" } });
    await vi.waitFor(() => expect(h.neighbor).toHaveBeenCalledTimes(1)); // el vecino se pregunta sin esperar a la precarga del audio
    await Promise.resolve(); await Promise.resolve();
    expect(h.prefetch).not.toHaveBeenCalled();

    const plays: string[] = []; h.session.onEvent((e) => { if (e.kind === "play") plays.push(e.beatId!); });
    const second = h.session.next();
    await vi.waitFor(() => expect(h.session.getSnapshot().pending?.beatId).toBe("b2"));
    // el audio de b2 sigue sin llegar: lo que suena no cambió y el motor no recibió nada
    expect(h.acquired).toEqual(["f-b1", "f-b2"]);
    expect(h.session.getSnapshot()).toMatchObject({ status: "loading", current: { beatId: "b1" }, source: { url: "blob:f-b1" } });
    expect(plays).toEqual([]);
    // otro Next mientras carga parte de la mostrada (b2 → b3) y deja sin efecto la carga de b2
    const third = h.session.next();
    await vi.waitFor(() => expect(h.session.getSnapshot().pending?.beatId).toBe("b3"));
    h.open("f-b2"); expect(await second).toMatchObject({ beatId: "b2" });
    expect(h.session.getSnapshot()).toMatchObject({ pending: { beatId: "b3" }, current: { beatId: "b1" } });
    expect(h.released).toEqual(["f-b2"]); expect(plays).toEqual([]);
    h.open("f-b3"); await third;
    expect(h.session.getSnapshot()).toMatchObject({ pending: null, status: "playing", current: { beatId: "b3" }, source: { url: "blob:f-b3" } });
    expect(plays).toEqual(["b3"]);
    // Anterior desde b3 (ya pasado b2 sin sonar): por el orden, b2
    const back = h.session.previous();
    await vi.waitFor(() => expect(h.session.getSnapshot().pending?.beatId).toBe("b2"));
    h.fail("f-b2"); await back;
    expect(h.session.getSnapshot()).toMatchObject({ pending: null, status: "error", current: { beatId: "b3" } });
  });

  it("mientras otra carga: el final de la canción no adelanta nada, Anterior retrocede desde la mostrada (no reinicia la que suena) y pausar deja la carga sin efecto", async () => {
    const h = make({ gated: true });
    await h.session.setQuery(query);
    const seeks: string[] = []; h.session.onEvent((e) => { if (e.kind === "seek0") seeks.push(e.beatId!); });
    const first = h.session.play({ beatId: "b1", version: "1", fileId: "f-b1" }); h.open("f-b1"); await first;
    void h.session.next();
    await vi.waitFor(() => expect(h.session.getSnapshot().pending?.beatId).toBe("b2"));
    expect(await h.session.ended()).toBeNull();
    // b1 suena por la mitad, pero lo mostrado es b2: Anterior va a b1, no al inicio de b1 con b2 todavía por llegar
    const back = h.session.previous(.5);
    await vi.waitFor(() => expect(h.acquired).toEqual(["f-b1", "f-b2", "f-b1"]));
    expect(h.session.getSnapshot().pending?.beatId).toBe("b1"); expect(seeks).toEqual([]);
    h.open("f-b1"); await back;
    expect(h.session.getSnapshot()).toMatchObject({ pending: null, status: "playing", current: { beatId: "b1" } });
    const again = h.session.next();
    await vi.waitFor(() => expect(h.acquired).toHaveLength(4));
    expect(h.session.getSnapshot().pending?.beatId).toBe("b2");
    h.session.cancelPendingPlay(false);
    expect(h.session.getSnapshot()).toMatchObject({ pending: null, status: "playing", current: { beatId: "b1" } });
    h.open("f-b2"); await again;
    expect(h.session.getSnapshot()).toMatchObject({ pending: null, current: { beatId: "b1" } });
    expect(h.released).toEqual(["f-b1", "f-b2"]); // la fuente anterior de b1 (al recargarla) y la de b2, que llegó sin efecto
  });
});
