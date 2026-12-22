// @vitest-environment jsdom
// Pendiente 12 (2026-12-19): las portadas de la fila de Quick Packs. El servidor manda con cada candidata la referencia de su portada
// (como en las carpetas), así que la portada se descifra sin leer antes el beat entero (antes: un GET /beats/:id por portada, hasta 36).
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { useBeatCovers } from "../../src/features/sharing/useBeatCovers";

vi.mock("../../src/lib/proceduralBeatBackground", () => ({ getProceduralBeatBackgroundDataUrl: (beatId: string) => `data:image/png;base64,PROC-${beatId}` }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useBeatCovers", () => {
  it("decrypts the covers the server named without reading their beats", async () => {
    const getBeat = vi.fn(async (id: string) => ({ id, artwork: { fileId: `f-${id}`, revision: "1" } }) as never);
    const loadArtwork = vi.fn(async (ref: { fileId: string }) => `blob:${ref.fileId}`);
    const refs = new Map([["a", { fileId: "fa", revision: "2" }], ["b", null]]);
    let covers: ReturnType<typeof useBeatCovers> | null = null;
    function Probe() { covers = useBeatCovers(["a", "b", "c"], { getBeat, loadArtwork, refs }); return null; }
    const root = createRoot(document.createElement("div"));
    await act(async () => { root.render(<Probe />); });
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(covers!.coverOf("a")).toBe("blob:fa");
    expect(covers!.coverOf("b")).toBe("data:image/png;base64,PROC-b"); // no cover: its generated background
    expect(covers!.coverOf("c")).toBe("blob:f-c");
    expect(getBeat.mock.calls.map(([id]) => id)).toEqual(["c"]); // only the one the server did not name
    await act(async () => root.unmount());
  });
});
