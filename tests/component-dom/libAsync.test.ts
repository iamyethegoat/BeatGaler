// src/lib/async — esperas cancelables, error de cancelación y recorte de cachés por orden de inserción.
import { afterEach, describe, expect, it, vi } from "vitest";
import { abortError, sleep, trimOldest } from "../../src/lib/async";

describe("lib/async", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("abortError: Error con name AbortError y mensaje por defecto o propio", () => {
    const e = abortError();
    expect(e).toBeInstanceOf(Error); expect(e.name).toBe("AbortError"); expect(e.message).toBe("The operation was aborted.");
    expect(abortError("stream cancelled").message).toBe("stream cancelled");
  });

  it("sleep: resuelve tras el plazo (un plazo negativo cuenta como 0)", async () => {
    vi.useFakeTimers();
    let done = false; const p = sleep(100).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(99); expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await p; expect(done).toBe(true);
    const neg = sleep(-5); await vi.advanceTimersByTimeAsync(0); await expect(neg).resolves.toBeUndefined();
  });

  it("sleep con señal: ya abortada rechaza sin temporizador; abortada durante la espera rechaza y lo cancela; sin abortar no deja oyente", async () => {
    vi.useFakeTimers();
    const pre = new AbortController(); pre.abort();
    await expect(sleep(1000, pre.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
    const mid = new AbortController(); const p = sleep(1000, mid.signal);
    expect(vi.getTimerCount()).toBe(1);
    mid.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
    const ok = new AbortController(); const remove = vi.spyOn(ok.signal, "removeEventListener");
    const q = sleep(10, ok.signal); await vi.advanceTimersByTimeAsync(10); await q;
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("trimOldest: quita por orden de inserción hasta el máximo; un máximo ≤ 0 vacía sin colgarse", () => {
    const m = new Map([["a", 1], ["b", 2], ["c", 3], ["d", 4]]);
    trimOldest(m, 4); expect([...m.keys()]).toEqual(["a", "b", "c", "d"]);
    m.delete("a"); m.set("a", 1); // reinsertada: pasa a ser la más reciente
    trimOldest(m, 2); expect([...m.keys()]).toEqual(["d", "a"]);
    trimOldest(m, 0); expect(m.size).toBe(0);
    const n = new Map([[1, "x"]]); trimOldest(n, -1); expect(n.size).toBe(0);
  });
});
