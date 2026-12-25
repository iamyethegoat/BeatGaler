// Navegación URL: parser bgPage conservado, parámetros nuevos, historial acotado con debounce.
import { describe, expect, it, vi } from "vitest";
import { anchorOfHistoryState, buildGalleryUrl, createHistoryWriter, parseLegacyBgPage, readNavigationState, HISTORY_LIMIT } from "../../src/features/library/catalog/catalogNavigation";

describe("catalogNavigation", () => {
  it("B02: parser legacy bgPage = Number del primer parámetro; inválido/negativo/fracción → 0; no seguro → LEGACY_OFFSET_INVALID; cursor/filtros + bgPage → INPUT_INVALID", () => {
    expect(parseLegacyBgPage("")).toEqual({ kind: "none" });
    expect(parseLegacyBgPage("?bgPage=240")).toEqual({ kind: "offset", offset: 240, canonical: "240" });
    expect(parseLegacyBgPage("?bgPage=0xF0")).toEqual({ kind: "offset", offset: 240, canonical: "240" });
    expect(parseLegacyBgPage("?bgPage=1e9")).toEqual({ kind: "offset", offset: 1_000_000_000, canonical: "1000000000" });
    expect(parseLegacyBgPage("?bgPage=5&bgPage=9")).toEqual({ kind: "offset", offset: 5, canonical: "5" });
    for (const v of ["-1", "1.5", "nope", "", "Infinity", "NaN"]) expect(parseLegacyBgPage(`?bgPage=${v}`)).toEqual({ kind: "offset", offset: 0, canonical: "0" });
    expect(parseLegacyBgPage("?bgPage=9007199254740993")).toEqual({ kind: "invalid", reason: "LEGACY_OFFSET_INVALID", action: "first-page" });
    expect(parseLegacyBgPage("?bgPage=1e300")).toEqual({ kind: "invalid", reason: "LEGACY_OFFSET_INVALID", action: "first-page" });
    expect(parseLegacyBgPage("?bgPage=240&bgAnchor=abc")).toEqual({ kind: "invalid", reason: "INPUT_INVALID", action: "first-page" });
    expect(parseLegacyBgPage("?bgPage=240&bgQ=trap")).toEqual({ kind: "invalid", reason: "INPUT_INVALID", action: "first-page" });
  });

  it("estado de navegación: defaults, enums validados y conjuntos repetibles; la URL construida es estable y sin bgPage", () => {
    const s = readNavigationState("?bgSort=name&bgQ=tr%20ap&bgInclude=Trap&bgInclude=Dark&bgExclude=demo&bgMode=all&bgState=TRASH&bgAnchor=tok.sig&bgPage=3&utm=x");
    expect(s).toEqual({ filters: { state: "TRASH", q: "tr ap", includeTags: ["Trap", "Dark"], excludeTags: ["demo"], includeMode: "all" }, sort: "name", order: "asc", anchor: "tok.sig" });
    expect(readNavigationState("?bgSort=zzz&bgMode=weird&bgState=PURGED")).toEqual({ filters: { state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any" }, sort: "rating", order: "asc", anchor: null });
    const url = new URL(buildGalleryUrl("https://beatgaler.invalid/?bgPage=3&utm=x", s));
    expect(url.pathname).toBe("/gallery");
    expect(url.searchParams.has("bgPage")).toBe(false);
    expect(url.searchParams.get("utm")).toBe("x");
    expect(url.searchParams.getAll("bgInclude")).toEqual(["Trap", "Dark"]);
    expect(url.searchParams.has("bgAnchor")).toBe(false); // E-URL: el ancla (largo) ya no va en la URL
    expect(readNavigationState(url.search)).toEqual({ ...s, anchor: null });
    expect(readNavigationState(url.search, { catalog: true, anchor: "tok.sig" })).toEqual(s); // se lee de history.state
    expect(anchorOfHistoryState({ anchor: 5 })).toBeNull(); expect(anchorOfHistoryState(null)).toBeNull();
    // defaults no se escriben
    const plain = new URL(buildGalleryUrl("https://beatgaler.invalid/gallery", { filters: { state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any" }, sort: "rating", order: "asc", anchor: null }));
    expect(plain.search).toBe("");
  });

  it("dirección del orden: bgOrder=desc se lee y se escribe; cualquier otro valor es el orden propio del sort y no se escribe", () => {
    expect(readNavigationState("?bgSort=name&bgOrder=desc")).toMatchObject({ sort: "name", order: "desc" });
    expect(readNavigationState("?bgOrder=desc")).toMatchObject({ sort: "rating", order: "desc" });
    for (const search of ["?bgSort=name", "?bgSort=name&bgOrder=asc", "?bgSort=name&bgOrder=DESC", "?bgSort=name&bgOrder="]) expect(readNavigationState(search).order).toBe("asc");
    const filters = { state: "ACTIVE" as const, q: "", includeTags: [], excludeTags: [], includeMode: "any" as const };
    const down = buildGalleryUrl("https://beatgaler.invalid/gallery?bgOrder=asc&utm=x", { filters, sort: "bpm", order: "desc", anchor: null });
    expect(new URL(down).search).toBe("?utm=x&bgSort=bpm&bgOrder=desc");
    expect(readNavigationState(new URL(down).search)).toEqual({ filters, sort: "bpm", order: "desc", anchor: null });
    expect(new URL(buildGalleryUrl(down, { filters, sort: "bpm", order: "asc", anchor: null })).search).toBe("?utm=x&bgSort=bpm");
  });

  it("historial: replaceState con debounce 300 ms (una escritura por ráfaga), pushState para cambios deliberados, historial acotado a 16", () => {
    vi.useFakeTimers();
    const calls: Array<[string, string]> = [];
    let href = "https://beatgaler.invalid/gallery";
    const states: unknown[] = [];
    const history = { replaceState: (d: unknown, _u: string, url?: string | null) => { states.push(d); calls.push(["replace", String(url)]); href = String(url); }, pushState: (_d: unknown, _u: string, url?: string | null) => { calls.push(["push", String(url)]); href = String(url); } };
    const w = createHistoryWriter({ history, currentHref: () => href, setTimeoutImpl: (fn, ms) => setTimeout(fn, ms) as unknown as number, clearTimeoutImpl: (id) => clearTimeout(id) });
    const base = { filters: { state: "ACTIVE" as const, q: "", includeTags: [], excludeTags: [], includeMode: "any" as const }, sort: "rating" as const, order: "asc" as const };
    for (let i = 0; i < 10; i++) w.replaceAnchor({ ...base, anchor: `a${i}` });
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(299); expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([["replace", "https://beatgaler.invalid/gallery"]]); // URL limpia: el ancla va solo en history.state
    expect(states).toEqual([{ catalog: true, anchor: "a9" }]);
    w.replaceAnchor({ ...base, anchor: "a9" }); vi.advanceTimersByTime(300); expect(calls.length).toBe(1); // mismo ancla y URL: sin escritura
    for (let i = 0; i < 20; i++) w.pushQuery({ ...base, filters: { ...base.filters, q: `q${i}` }, anchor: "ignored" });
    expect(calls.filter((c) => c[0] === "push").length).toBe(20);
    expect(w.entries().length).toBe(HISTORY_LIMIT);
    expect(calls[calls.length - 1][1]).not.toContain("bgAnchor");
    w.replaceAnchor({ ...base, anchor: "late" }); w.cancelPending(); vi.advanceTimersByTime(400);
    expect(w.counters()).toEqual({ replaceCount: 1, pushCount: 20, pendingReplace: false });
    vi.useRealTimers();
  });
});
