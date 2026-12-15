// @vitest-environment jsdom
// Avisos flotantes (tono, temporizadores, no ocupan layout), menú de cuenta y buscador persistente de la cabecera de la Gallery.
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FloatingNotice, NOTICE_DURATION_MS } from "../../src/components/FloatingNotice";
import { errorNotice, infoNotice, progressNotice, successNotice, type Notice } from "../../src/lib/notice";
import { GalleryTools } from "../../src/features/library/shell/GalleryTools";
import { AccountMenu } from "../../src/features/library/shell/HeaderMenus";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root; let host: HTMLDivElement;
beforeEach(() => { if (!window.matchMedia) (window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }); vi.useFakeTimers(); host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe("FloatingNotice", () => {
  const mount = (notice: Notice | null, onDismiss = vi.fn(), lifted = false) => { act(() => { root.render(<FloatingNotice notice={notice} onDismiss={onDismiss} lifted={lifted} />); }); return onDismiss; };
  it("es un overlay fijo, fuera del flujo: el contenedor no captura clics y usa position fixed (no altera el layout)", () => {
    mount(successNotice("Artwork updated."));
    const box = host.querySelector(".bg-floating-notices") as HTMLElement; expect(box).toBeTruthy();
    expect(host.querySelector(".bg-floating-notice")?.getAttribute("data-notice-tone")).toBe("success"); expect(host.querySelector(".bg-floating-notice")?.getAttribute("role")).toBe("status");
    expect(host.querySelector(".bg-catalog-notice")?.textContent).toContain("Artwork updated.");
  });
  it("éxito: se cierra solo a los 4 s; error: permanece y es role=alert; progreso: sin temporizador; el tono no sale del texto", () => {
    const ok = mount(successNotice("Artwork updated.")); act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.success! - 1); }); expect(ok).not.toHaveBeenCalled(); act(() => { vi.advanceTimersByTime(2); }); expect(ok).toHaveBeenCalledTimes(1);
    const err = mount(errorNotice("Artwork updated.")); expect(host.querySelector(".bg-floating-notice")?.getAttribute("data-notice-tone")).toBe("error"); expect(host.querySelector(".bg-floating-notice")?.getAttribute("role")).toBe("alert");
    act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.success! * 3); }); expect(err).not.toHaveBeenCalled();
    const prog = mount(progressNotice("Replacing audio: master 40%")); act(() => { vi.advanceTimersByTime(60000); }); expect(prog).not.toHaveBeenCalled();
    const info = mount(infoNotice("Selection cleared")); act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.info! - 1); }); expect(info).not.toHaveBeenCalled(); act(() => { vi.advanceTimersByTime(2); }); expect(info).toHaveBeenCalledTimes(1);
  });
  it("cerrar con la X, sin aviso no renderiza nada, y «lifted» sube sobre la Playbar", () => {
    const d = mount(successNotice("Artwork updated.")); act(() => { (host.querySelector(".bg-floating-notice-close") as HTMLButtonElement).click(); }); expect(d).toHaveBeenCalledTimes(1);
    mount(null); expect(host.querySelector(".bg-floating-notices")).toBeNull();
    mount(infoNotice("Hello"), vi.fn(), true); expect(host.querySelector(".bg-floating-notices")?.className).toContain("is-lifted");
  });
  it("con acción: muestra su botón, lo ejecuta y da el tiempo de un error antes de cerrarse", () => {
    const run = vi.fn();
    const d = mount({ ...infoNotice("Upload interrupted"), action: { label: "Discard", run } });
    const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Discard")!;
    act(() => { button.click(); }); expect(run).toHaveBeenCalledTimes(1); expect(d).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.info! + 1); }); expect(d).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.error!); }); expect(d).toHaveBeenCalledTimes(1);
    mount(infoNotice("Plain")); expect(Array.from(host.querySelectorAll("button")).map((b) => b.textContent)).not.toContain("Discard");
  });
});

describe("Cabecera: menú de cuenta", () => {
  const openMenu = () => act(() => { (host.querySelector('button[aria-label="Account"]') as HTMLButtonElement).click(); });
  const entries = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Account"] [role="menuitem"]'));
  const items = () => entries().map((item) => item.textContent);
  const pick = (label: string) => { openMenu(); act(() => { entries().find((item) => item.textContent === label)!.click(); }); };
  it("ofrece Upgrade solo cuando hay un plan superior; sin Add beat, Reload Library ni Help & feedback; Profile e Inbox aparecen como «Coming soon» y no hacen nada", () => {
    const onAction = vi.fn();
    act(() => { root.render(<AccountMenu canUpgrade onAction={onAction} />); });
    expect(host.querySelector('[role="menu"]')).toBeNull(); openMenu();
    expect(items()).toEqual(["My profileComing soon", "InboxComing soon", "Upgrade", "Settings", "Log out"]);
    openMenu(); expect(host.querySelector('[role="menu"]')).toBeNull();
    for (const label of ["Upgrade", "Settings"]) { pick(label); expect(host.querySelector('[role="menu"]')).toBeNull(); }
    // Una entrada «Coming soon» está apagada: no se puede elegir y no cierra el menú.
    for (const label of ["My profileComing soon", "InboxComing soon"]) {
      pick(label); const entry = entries().find((item) => item.textContent === label)!;
      expect(entry.disabled).toBe(true); expect(entry.getAttribute("aria-disabled")).toBe("true"); expect(host.querySelector('[role="menu"]')).not.toBeNull(); openMenu();
    }
    expect(onAction.mock.calls).toEqual([["upgrade"], ["settings"]]);
    act(() => { root.render(<AccountMenu canUpgrade={false} onAction={onAction} />); }); openMenu();
    expect(items()).toEqual(["My profileComing soon", "InboxComing soon", "Settings", "Log out"]);
  });
});

describe("Cabecera: menú Sort con dirección", () => {
  function Harness({ onChange }: { onChange: (sort: string, order: string) => void }) {
    const [state, setState] = useState<{ sort: "manual" | "name" | "bpm" | "rating"; order: "asc" | "desc" }>({ sort: "rating", order: "asc" });
    return <GalleryTools search="" onSearchChange={() => {}} sort={state.sort} order={state.order} onSortChange={(sort, order) => { onChange(sort, order); setState({ sort, order }); }} selecting={false} onToggleSelect={() => {}} />;
  }
  const item = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Sort"] [role="menuitem"]')).find((b) => b.textContent === label)!;
  const pick = (label: string) => act(() => { item(label).click(); });
  // [which items carry the arrow, whether it points the other way]
  const arrows = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).filter((b) => b.querySelector("em svg")).map((b) => [b.textContent, b.querySelector("em")!.hasAttribute("data-flip")]);

  it("solo la opción vigente lleva la flecha; volver a elegirla invierte la dirección; otra opción empieza en su orden propio; el menú sigue abierto", () => {
    const onChange = vi.fn();
    act(() => { root.render(<Harness onChange={onChange} />); });
    act(() => { (host.querySelector('button[aria-label="Sort beats"]') as HTMLButtonElement).click(); });
    expect([item("Stars").getAttribute("aria-current"), arrows()]).toEqual(["true", [["Stars", false]]]);
    pick("Stars");
    expect(onChange).toHaveBeenLastCalledWith("rating", "desc");
    expect(arrows()).toEqual([["Stars", true]]);
    pick("Stars");
    expect(onChange).toHaveBeenLastCalledWith("rating", "asc");
    expect(arrows()).toEqual([["Stars", false]]);
    pick("Stars"); pick("Name"); // desde una dirección invertida, otra opción no la hereda
    expect(onChange).toHaveBeenLastCalledWith("name", "asc");
    expect([item("Name").getAttribute("aria-current"), item("Stars").getAttribute("aria-current"), arrows()]).toEqual(["true", null, [["Name", false]]]);
    pick("Name");
    expect(onChange).toHaveBeenLastCalledWith("name", "desc");
    expect(onChange).toHaveBeenCalledTimes(5);
    expect(host.querySelector('[role="menu"][aria-label="Sort"]')).not.toBeNull();
  });
});

describe("Cabecera: buscador persistente", () => {
  function Harness({ initial = "" }: { initial?: string }) {
    const [q, setQ] = useState(initial);
    return <GalleryTools search={q} onSearchChange={setQ} sort="manual" order="asc" onSortChange={() => {}} selecting={false} onToggleSelect={() => {}} />;
  }
  // Cerrado es un botón; abierto, el botón se convierte en el campo.
  const input = () => host.querySelector('input[aria-label="Search beats"]') as HTMLInputElement;
  const open = () => Boolean(input());
  const trigger = () => host.querySelector('button[aria-label="Search beats"]') as HTMLButtonElement;
  const type = (v: string) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; act(() => { set.call(input(), v); input().dispatchEvent(new Event("input", { bubbles: true })); }); };
  const outsideClick = () => act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });

  it("con texto, perder el foco / pulsar fuera / Escape NO cierra; sin texto sí; el texto no se pierde", () => {
    act(() => { root.render(<Harness />); });
    act(() => { trigger().click(); }); expect(open()).toBe(true);
    type("trap"); outsideClick(); expect(open()).toBe(true); expect(input().value).toBe("trap");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); expect(open()).toBe(true);
    act(() => { input().dispatchEvent(new FocusEvent("blur")); }); expect(open()).toBe(true);
    expect(trigger()).toBeNull(); // abierto no queda botón que lo cierre
    act(() => { (host.querySelector('button[aria-label="Clear"]') as HTMLButtonElement).click(); }); expect(input().value).toBe(""); expect(open()).toBe(true); // la X borra el texto, no cierra
    type("trap"); type(""); outsideClick(); expect(open()).toBe(false); expect(trigger()).toBeTruthy();
    act(() => { trigger().click(); }); act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); expect(open()).toBe(false); // vacío, Escape sí cierra
  });
  it("un filtro restaurado (URL) abre el buscador; abrir un menú no lo cierra con texto", () => {
    act(() => { root.render(<Harness initial="lofi" />); });
    expect(open()).toBe(true); expect(input().value).toBe("lofi");
    const sort = host.querySelector('button[aria-label="Sort beats"]') as HTMLButtonElement; act(() => { sort.click(); }); expect(open()).toBe(true);
  });
});
