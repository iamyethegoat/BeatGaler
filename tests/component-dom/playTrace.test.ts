import { afterEach, describe, expect, it, vi } from "vitest";
import { observePlayStep, playTrace } from "../../src/features/playback/playTrace";
globalThis.__BG_DIAG__ = true; // D11: estas pruebas leen las trazas, apagadas por defecto

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("playTrace", () => {
  it("correlates different realm origins without subtracting their local clocks", () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubGlobal("performance", { timeOrigin: 10_000, now: () => 1_200 });
    playTrace("MAIN");
    vi.stubGlobal("performance", { timeOrigin: 11_000, now: () => 250 });
    playTrace("WORKER");
    const entries = log.mock.calls.map(([line]) => JSON.parse(String(line).slice("[play-trace] ".length)));
    expect(entries[1].ts_ms - entries[0].ts_ms).toBe(50);
    expect(entries[1].t_ms - entries[0].t_ms).toBe(-950);
  });

  it("keeps operation results and exact errors when diagnostics fail", async () => {
    vi.spyOn(console, "info").mockImplementation(() => { throw new Error("logger failed"); });
    const result = {};
    await expect(observePlayStep("SUCCESS", async () => result)).resolves.toBe(result);
    const error = new Error("private-error-payload");
    await expect(observePlayStep("FAILURE", async () => { throw error; })).rejects.toBe(error);
  });
});
