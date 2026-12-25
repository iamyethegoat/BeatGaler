import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Button, Close, GlassObject, Menu, Overlay } from "../../src/design-system/components";
import { AuthField, AuthNote, SubmitButton } from "../../src/features/auth/entry/entryParts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(node));
  return { host, root };
}

function luminance(hex: string) {
  const rgb = hex.match(/[0-9a-f]{2}/gi)?.map(value => parseInt(value, 16) / 255) || [];
  const linear = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground: string, background: string) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const source = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");

// The shared pieces are the design system's (src/design-system) since the approved design; these are the same guarantees
// the first foundations gave (11.1), on the components that give them now.
describe("Design Foundations 11.1", () => {
  it("exposes shared button, field, icon and feedback states with accessible semantics", () => {
    const { host, root } = mount(<form>
      <SubmitButton variant="primary" busy>Saving</SubmitButton>
      <Close label="Close dialog" />
      <AuthField id="email" label="Email" hint="Used for account notices" value="" onChange={() => {}} aria-invalid />
      <AuthNote tone="error">Could not save</AuthNote>
      <Button>Plain</Button>
    </form>);

    const buttons = host.querySelectorAll<HTMLButtonElement>("button");
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[0].getAttribute("aria-busy")).toBe("true");
    expect(buttons[0].type).toBe("submit");
    expect(buttons[0].dataset.variant).toBe("primary");
    expect(buttons[0].textContent).toContain("Saving");
    expect(buttons[1].getAttribute("aria-label")).toBe("Close dialog");
    expect(buttons[1].hasAttribute("data-icon-only")).toBe(true);
    // A button never submits a form unless it is asked to.
    expect(buttons[1].type).toBe("button");
    expect(buttons[2].type).toBe("button");

    const input = host.querySelector<HTMLInputElement>("input");
    const label = host.querySelector<HTMLLabelElement>("label[for]");
    expect(label?.htmlFor).toBe(input?.id);
    expect(input?.getAttribute("aria-label")).toBe("Email");
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(input?.getAttribute("aria-describedby")).toBe(`${input?.id}-hint`);
    expect(host.querySelector(`#${input?.id}-hint`)?.textContent).toBe("Used for account notices");
    expect(host.querySelector('[role="alert"]')?.getAttribute("data-tone")).toBe("error");

    act(() => root.unmount());
    host.remove();
  });

  it("an object that opens is a named dialog and closes with Escape or a click outside, not inside", () => {
    const onClose = vi.fn();
    const { host, root } = mount(
      <Overlay onClose={onClose}>
        <GlassObject size="small" labelledBy="confirm-title" onClose={onClose}>
          <h2 id="confirm-title">Confirm change</h2>
          <button type="button">Cancel</button>
        </GlassObject>
      </Overlay>,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-labelledby")).toBe("confirm-title");
    expect(dialog.querySelector('button[aria-label="Close"]')).not.toBeNull();

    act(() => { dialog.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { host.querySelector(".bg-scrim")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
    host.remove();
    // A titled object is named by its title.
    const titled = mount(<GlassObject title="Download"><p>Files</p></GlassObject>);
    expect(titled.host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Download");
    act(() => titled.root.unmount());
    titled.host.remove();
  });

  it("a menu is walked with the arrow keys; an item that is switched off cannot be chosen and is skipped", () => {
    const onPick = vi.fn();
    const { host, root } = mount(<Menu autoFocus label="Places" onPick={onPick} items={[
      { id: "gallery", label: "Gallery" }, { id: "people", label: "People", disabled: true, trail: "Coming soon" }, { id: "s", kind: "separator" }, { id: "out", label: "Log out" },
    ]} />);
    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const key = (name: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(items[0]); // opened with the keyboard: the first item has the focus
    expect(items[1].disabled).toBe(true);
    expect(items[1].getAttribute("aria-disabled")).toBe("true");
    key("ArrowDown"); expect(document.activeElement).toBe(items[2]);
    key("ArrowDown"); expect(document.activeElement).toBe(items[0]);
    key("End"); expect(document.activeElement).toBe(items[2]);
    key("ArrowUp"); expect(document.activeElement).toBe(items[0]);
    act(() => { items[1].click(); }); expect(onPick).not.toHaveBeenCalled();
    act(() => { items[2].click(); }); expect(onPick).toHaveBeenCalledExactlyOnceWith("out");
    act(() => root.unmount());
    host.remove();
  });

  it("keeps the public pages' text tokens above WCAG AA contrast on their dark surfaces", () => {
    const css = source("src/design-system/tokens.css");
    // The tokens are white with an alpha: what is read is that white already laid over the surface.
    const over = (name: string, surface: number) => {
      const alpha = Number(css.match(new RegExp(`--${name}:\\s*rgba\\(255, 255, 255, (\\.\\d+)\\)`))![1]);
      return `#${Math.round(255 * alpha + surface * (1 - alpha)).toString(16).padStart(2, "0").repeat(3)}`;
    };
    for (const text of ["bg-text-1", "bg-text-2", "bg-text-3"]) expect(contrast(over(text, 0x10), "#101010")).toBeGreaterThanOrEqual(4.5);
  });

  it("defines the keyboard focus ring (the soft ring token), autofill that keeps the field's look, objects that fit a phone and reduced motion", () => {
    const base = source("src/styles/design-foundations.css");
    const system = source("src/design-system/system.css");
    expect(base).toContain(":focus-visible");
    expect(base).toContain("outline: 2px solid var(--bg-ring)");
    expect(system).toContain(":is(.bg-btn, .bg-switch, .bg-seg > button):focus-visible { outline: 2px solid var(--bg-ring)");
    expect(system).toContain(".bg-field > input:-webkit-autofill");
    expect(system).toContain("-webkit-text-fill-color: var(--bg-text-1)");
    // 390–430px: an object never gets wider than the screen.
    expect(system).toMatch(/\.bg-object \{[^}]*max-width: calc\(100vw - 32px\)/);
    expect(base).toContain("@media (prefers-reduced-motion: reduce)");
    expect(base).toContain("animation-duration: 0.01ms !important");
    expect(system).toContain("@media (prefers-reduced-motion: reduce)");
  });
});
