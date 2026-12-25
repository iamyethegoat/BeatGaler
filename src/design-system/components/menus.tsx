// The menu, and the two ways it opens: from a button (MenuButton) or at a point of the screen (PointerMenu).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDismiss } from "../useDismiss";
import { Icon, type IconName } from "./icons";

/* Menu. Items always carry a symbol. `current` marks the chosen one; `trail` is a count or a direction arrow at the end.
   `disabled` draws the item switched off: it cannot be chosen and the arrow keys skip it. */
export type MenuItem =
  | { kind?: "item"; id: string; label: string; href?: string; icon?: IconName; danger?: boolean; current?: boolean; disabled?: boolean;
      trail?: ReactNode; trailTone?: "new"; flip?: boolean }
  | { kind: "separator"; id: string }
  | { kind: "header"; id: string; label: string };
/** `autoFocus`: the menu was opened with the keyboard, so its first item takes the focus. Arrows, Home and End move between items. */
export function Menu({ items, onPick, label, pop, style, autoFocus }: {
  items: readonly MenuItem[]; onPick?: (id: string) => void; label: string; pop?: boolean; style?: CSSProperties; autoFocus?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const enabled = () => Array.from(host.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []);
  useEffect(() => { if (autoFocus) enabled()[0]?.focus(); }, [autoFocus]);
  const move = (event: ReactKeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    const all = enabled();
    if (!all.length) return;
    event.preventDefault();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const last = all.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last : at < 0 ? (step > 0 ? 0 : last) : (at + step + all.length) % all.length;
    all[next].focus();
  };
  return (
    <div ref={host} className="bg-menu" role="menu" aria-label={label} data-pop={pop ? "" : undefined} style={style} onKeyDown={move}>
      {items.map((item) => item.kind === "separator" ? <hr key={item.id} /> : item.kind === "header" ? <h5 key={item.id}>{item.label}</h5> : item.href ? (
        <a role="menuitem" key={item.id} href={item.href}>{item.label}</a>
      ) : (
        <button type="button" role="menuitem" key={item.id} data-danger={item.danger ? "" : undefined} aria-current={item.current ? "true" : undefined}
          disabled={item.disabled} aria-disabled={item.disabled ? "true" : undefined} onClick={() => onPick?.(item.id)}>
          {item.icon && <Icon name={item.icon} />}{item.label}
          {item.trail !== undefined && <em data-tone={item.trailTone} data-flip={item.flip ? "" : undefined}>{item.trail}</em>}
        </button>
      ))}
    </div>
  );
}
/** A menu that opens from a button and closes on choice, outside click, Escape or any scroll of the page under it.
 *  `stay`: choosing does not close it (a sort, where the choice shows in the menu itself). */
export function MenuButton({ items, onPick, label, align = "left", stay, children }: {
  items: readonly MenuItem[]; onPick?: (id: string) => void; label: string; align?: "left" | "right"; stay?: boolean;
  children: (open: boolean, toggle: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // The side the menu hangs from: the one asked for, unless the menu would leave the window there; then the other one.
  const [side, setSide] = useState(align);
  const host = useRef<HTMLSpanElement>(null);
  // Opened with the keyboard (Enter, Space or an arrow on the button), not with the pointer.
  const byKeyboard = useRef(false);
  useLayoutEffect(() => {
    if (!open) { setSide(align); return; }
    if (side !== align) return; // Flipped once already: if neither side fits, the asked side would only come back.
    const menu = host.current?.querySelector<HTMLElement>(".bg-menu");
    if (!menu) return;
    const box = menu.getBoundingClientRect(), edge = 8;
    if (!box.width) return; // Not laid out (no layout engine): nothing to measure.
    if (side === "right" && box.left < edge) setSide("left");
    else if (side === "left" && box.right > window.innerWidth - edge) setSide("right");
  }, [open, align, side]);
  useDismiss(open, () => setOpen(false), {
    inside: () => [host.current], scroll: true,
    // Escape gives the focus back to the button when it was inside the menu.
    onEscape: () => { if (host.current?.contains(document.activeElement)) host.current.querySelector<HTMLElement>("button")?.focus(); },
  });
  return (
    <span ref={host} style={{ position: "relative", display: "inline-flex" }}
      onPointerDownCapture={() => { byKeyboard.current = false; }} onKeyDownCapture={() => { byKeyboard.current = true; }}>
      {children(open, () => setOpen((now) => !now))}
      {open && <Menu pop autoFocus={byKeyboard.current} label={label} items={items} onPick={(id) => { if (!stay) setOpen(false); onPick?.(id); }}
        style={{ top: "calc(100% + 8px)", [side]: 0, "--origin": `top ${side}` } as CSSProperties} />}
    </span>
  );
}

/** A system menu positioned at a contextual anchor above scroll containers. */
export function PointerMenu({ point, items, label, onPick, onClose }: {
  point: { x: number; y: number }; items: readonly MenuItem[]; label: string; onPick: (id: string) => void; onClose: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  useDismiss(true, onClose, { inside: () => [host.current], scroll: true });
  return createPortal(<div ref={host} className="bg-root" style={{ position: "fixed", zIndex: "var(--bg-z-pointer-menu)",
    left: Math.max(8, Math.min(point.x, window.innerWidth - 248)),
    top: Math.max(8, Math.min(point.y, window.innerHeight - items.length * 44 - 24)) }}>
    <Menu pop autoFocus label={label} items={items} onPick={id => { onClose(); onPick(id); }} />
  </div>, document.body);
}
