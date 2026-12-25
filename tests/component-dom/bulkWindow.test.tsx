// La ventana de la carpeta: lo que ve el dueño en cada paso y qué hace cada botón.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BulkWindow } from "../../src/features/import/bulk/BulkWindow";
import type { BulkState } from "../../src/features/import/bulk/bulkImport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const beat = (id: string) => ({ id, name: id, mp3: id, wav: null, project: null, stems: [], tags: [] });
const base: BulkState = { phase: "ready", open: true, beats: [beat("Luna"), beat("Sol")], leftOut: [{ id: "x", name: "Mar.flac", why: "Only MP3 and WAV for now", beat: null }], used: 0, added: 0, settled: 0, picked: false, detect: true, listening: 0, remaining: [], notes: [], stopping: false, full: false, error: null };
let root: Root; let host: HTMLElement;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

function mount(patch: Partial<BulkState>, maxBeats: number | null = null) {
  const bulk = { start: vi.fn(async () => {}), stop: vi.fn(), show: vi.fn(), hide: vi.fn(), remove: vi.fn(), include: vi.fn(), setDetect: vi.fn() };
  const onChooseFolder = vi.fn(), onUpgrade = vi.fn();
  act(() => root.render(<BulkWindow bulk={bulk as never} state={{ ...base, ...patch }} limits={{ maxBeats, projects: true, maxProjectBytes: null }} lifted={false} onChooseFolder={onChooseFolder} onUpgrade={onUpgrade} />));
  const press = (text: string) => act(() => { const found = [...host.querySelectorAll("button")].find((b) => b.textContent === text || b.getAttribute("aria-label") === text); if (!found) throw new Error(`no button ${text}`); found.click(); });
  return { bulk, onChooseFolder, onUpgrade, press };
}

describe("BulkWindow", () => {
  it("dice cuántos hay, deja verlos y quitarlos, y sube", () => {
    const { bulk, press } = mount({});
    expect(host.textContent).toContain("2 beats");
    press("Find BPM and key");
    expect(bulk.setDetect).toHaveBeenCalledWith(false);
    press("See the beats"); press("Leave out Luna");
    expect(bulk.remove).toHaveBeenCalledWith("Luna");
    press("Back"); press("We left out 1 file");
    expect(host.textContent).toContain("Only MP3 and WAV for now");
    press("Back"); press("Add");
    expect(bulk.start).toHaveBeenCalled();
  });
  it("si no caben no ofrece subir nada: mejorar el plan u otra carpeta", () => {
    const { press, onChooseFolder, onUpgrade } = mount({ used: 19 }, 20);
    expect(host.textContent).toContain("Not enough space");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Add")).toBe(false);
    press("Upgrade"); press("Choose another folder");
    expect(onUpgrade).toHaveBeenCalled(); expect(onChooseFolder).toHaveBeenCalled();
  });
  it("archivos elegidos en un teléfono: no habla de carpetas ni ofrece escuchar el audio", () => {
    const { bulk, press } = mount({ picked: true, used: 19 }, 20);
    expect(host.textContent).toContain("You chose 2 beats. You have room for 1.");
    expect(host.textContent).not.toMatch(/folder/i);
    press("Close");
    expect(bulk.hide).toHaveBeenCalled();
    mount({ picked: true });
    expect(host.textContent).not.toContain("Find BPM and key");
  });
  it("subiendo: avisa al cerrar la pestaña, se puede parar o seguir navegando con la píldora", () => {
    const { bulk, press } = mount({ phase: "uploading", settled: 1 });
    expect(host.textContent).toContain("2 of 2");
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    // Donde estaba «Add» no queda «Stop»: un segundo clic en el mismo sitio no detiene nada.
    expect([...host.querySelectorAll(".bgu-do button")].map((b) => b.textContent)).toEqual(["Keep browsing"]);
    press("Stop"); press("Keep browsing");
    expect(bulk.stop).toHaveBeenCalled(); expect(bulk.hide).toHaveBeenCalled();
    const away = mount({ phase: "uploading", open: false });
    away.press("Uploading 1 of 2");
    expect(away.bulk.show).toHaveBeenCalled();
  });
  it("al terminar con fallos dice cuántos y los reintenta", () => {
    const { bulk, press } = mount({ phase: "done", added: 1, remaining: [beat("Sol")], notes: [{ id: "Sol", name: "Sol", why: "This WAV can’t be opened" }] });
    expect(host.textContent).toContain("1 beat not added.");
    press("See why"); expect(host.textContent).toContain("This WAV can’t be opened");
    press("Back"); press("Try again");
    expect(bulk.start).toHaveBeenCalled();
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
  });
});
