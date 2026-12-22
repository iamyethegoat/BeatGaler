import { useContextMenu } from "../../../design-system/useContextMenu";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { Icon, type IconName } from "../../../design-system/components";
import { setTagColor } from "../../../lib/tagColors";
import { SYSTEM_TAG_STYLE, systemTagOf } from "../../../lib/systemTags";
type GalleryTag = string;

type Filter = "include" | "exclude";
type Spring = { x: number; velocity: number };
/** Size of the tag's menu (system menu: 240 wide), to keep it inside the window. */
const MENU_WIDTH = 240, MENU_HEIGHT = 160;
const PALETTE = [
  { name: "Red", hex: "#FF3B30" }, { name: "Orange", hex: "#FF9500" },
  { name: "Yellow", hex: "#FFCC00" }, { name: "Green", hex: "#34C759" },
  { name: "Blue", hex: "#007AFF" }, { name: "Purple", hex: "#AF52DE" },
  { name: "Gray", hex: "#8E8E93" }
] as const;

// The tag row of the Gallery header: All + tags in alphabetical order, as text. Click includes, Alt+click excludes, All clears; chosen tags move
// to the front. Right-click (long-press, Shift+F10) opens the tag's menu: colour and rename.
// DOM order follows visual order for focus and assistive technology.
// FLIP preserves the current pixel position and velocity when interrupted.
/** Ola 6: a tag the system draws (the «Shared» of the mixed Gallery): first after All, in its own colour; it can't be renamed, recoloured
 *  or removed. Click shows only its beats or everything again. */
export interface FixedTag { label: string; count: number; color: string; icon?: IconName | null; active: boolean; onToggle: () => void }
/** A system tag's mark before its name, in the "icon" style (systemTags.ts). */
const Mark = ({ icon }: { icon?: IconName | null }) => (SYSTEM_TAG_STYLE === "icon" && icon ? <Icon name={icon} /> : null);

export default function TagNavigation({ filters, onCycleTag, onClear, tagColors, onRename, tags, fixed }: {
  fixed?: FixedTag | null;
  filters: Partial<Record<GalleryTag, Filter>>;
  onCycleTag: (name: GalleryTag, exclude: boolean) => void;
  onClear: () => void;
  tagColors: Record<string, string>;
  tags: readonly string[];
  onRename: (tag: string) => void;
}) {
  const [editingTag, setEditingTag] = useState<GalleryTag | null>(null);
  const [palettePosition, setPalettePosition] = useState({ left: 0, top: 0 });
  const [edges, setEdges] = useState({ left: false, right: false });
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef(new Map<GalleryTag, HTMLButtonElement>());
  const itemRefs = useRef(new Map<GalleryTag, HTMLDivElement>());
  const beforeLayout = useRef<Map<GalleryTag, number> | null>(null);
  const springs = useRef(new Map<GalleryTag, Spring>());
  const frame = useRef<number | null>(null);
  const lastFrame = useRef(0);
  const menu = useContextMenu();
  const preserveScroll = useRef<number | null>(null);
  // T16/V09: `tags` también es dependencia; en la rama POSTGRES llegan de forma asíncrona (facetas globales) y antes quedaban fuera del memo.
  // BeatGaler's own tags first (after «Shared»), then alphabetical, whatever the case; the chosen ones go first, in the same order.
  const ordered = useMemo(() => {
    const sorted = [...tags].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    const system = sorted.filter(name => systemTagOf(name)), own = sorted.filter(name => !systemTagOf(name));
    return [...system, ...own.filter(name => filters[name] !== undefined), ...own.filter(name => filters[name] === undefined)];
  }, [filters, tags]);
  const orderKey = ordered.join("|");

  const saveLayout = () => {
    // Reordering a selected tag must not jump the horizontal viewport.
    preserveScroll.current = scrollerRef.current?.scrollLeft ?? null;
    const positions = new Map<GalleryTag, number>();
    itemRefs.current.forEach((node, name) => positions.set(name, node.getBoundingClientRect().left));
    beforeLayout.current = positions;
  };

  const stepSpring = (time: number) => {
    const dt = lastFrame.current ? Math.min((time - lastFrame.current) / 1000, 0.032) : 1 / 60;
    lastFrame.current = time;
    springs.current.forEach((spring, name) => {
      // Critically damped mass=1 / stiffness=400 / damping=40, no rubber effect.
      spring.velocity += (-400 * spring.x - 40 * spring.velocity) * dt;
      spring.x += spring.velocity * dt;
      const node = itemRefs.current.get(name);
      if (Math.abs(spring.x) < 0.35 && Math.abs(spring.velocity) < 2) {
        if (node) node.style.transform = "";
        springs.current.delete(name);
      } else if (node) {
        node.style.transform = "translate3d(" + spring.x + "px, 0, 0)";
      }
    });
    frame.current = springs.current.size ? requestAnimationFrame(stepSpring) : null;
  };

  useLayoutEffect(() => {
    const before = beforeLayout.current;
    if (!before) return;
    beforeLayout.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    const previous = springs.current;
    if (scrollerRef.current && preserveScroll.current !== null)
      scrollerRef.current.scrollLeft = preserveScroll.current;
    preserveScroll.current = null;
    itemRefs.current.forEach(node => { node.style.transform = ""; });
    const next = new Map<GalleryTag, Spring>();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) itemRefs.current.forEach((node, name) => {
      const oldLeft = before.get(name);
      if (oldLeft === undefined) return;
      const x = oldLeft - node.getBoundingClientRect().left;
      if (Math.abs(x) < 0.5 && !previous.has(name)) return;
      next.set(name, { x, velocity: previous.get(name)?.velocity ?? 0 });
      node.style.transform = "translate3d(" + x + "px, 0, 0)";
    });
    springs.current = next;
    lastFrame.current = 0;
    if (next.size) frame.current = requestAnimationFrame(stepSpring);
  }, [orderKey]);

  // Tags that do not fit: the row scrolls sideways (wheel, keys, touch) and fades at the side where there is more.
  const updateEdges = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges(current => current.left === left && current.right === right ? current : { left, right });
  }, []);
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      // Always consume wheel input, even at both ends of the horizontal track.
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * scale;
      el.scrollLeft = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, el.scrollLeft + delta));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("scroll", updateEdges, { passive: true });
    const observer = new ResizeObserver(updateEdges);
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    updateEdges();
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", updateEdges);
      observer.disconnect();
    };
  }, [updateEdges, orderKey]);

  useEffect(() => {
    if (!editingTag) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setEditingTag(null);
        buttonRefs.current.get(editingTag)?.focus({ preventScroll: true });
      }
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!paletteRef.current?.contains(target) && !buttonRefs.current.get(editingTag)?.contains(target))
        setEditingTag(null);
    };
    // Any scroll (the gallery, the tag row) moves the tag away from its menu.
    const scrolled = () => setEditingTag(null);
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", scrolled, true);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", scrolled, true);
    };
  }, [editingTag]);

  useEffect(() => {
    // Alt+T: keyboard shortcut to the tags.
    const reveal = (event: KeyboardEvent) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "t") {
        event.preventDefault();
        scrollerRef.current?.querySelector<HTMLButtonElement>(".bgs-tag")?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", reveal);
    return () => document.removeEventListener("keydown", reveal);
  }, []);

  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    itemRefs.current.forEach(node => { node.style.transform = ""; });
  }, []);

  const openPalette = (name: GalleryTag) => {
    const rect = buttonRefs.current.get(name)?.getBoundingClientRect();
    if (!rect) return;
    setPalettePosition({
      left: Math.max(12, Math.min(rect.left - 14, window.innerWidth - MENU_WIDTH - 12)),
      top: Math.max(12, Math.min(rect.bottom + 10, window.innerHeight - MENU_HEIGHT - 12))
    });
    setEditingTag(name);
  };
  const activate = (name: GalleryTag, exclude = false) => {
    saveLayout();
    onCycleTag(name, exclude);
  };
  const reset = () => { saveLayout(); onClear(); };
  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (event.target === scroller) {
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        scroller.scrollTo({ left: event.key === "Home" ? 0 : scroller.scrollWidth, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft" ||
        event.key === "PageDown" || event.key === "PageUp") {
        event.preventDefault();
        const forward = event.key === "ArrowRight" || event.key === "PageDown";
        scroller.scrollBy({ left: (forward ? 1 : -1) * (event.key.startsWith("Page") ? scroller.clientWidth * .8 : 160), behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
      return;
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const buttons = Array.from(scroller.querySelectorAll<HTMLButtonElement>(".bgs-tag"));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    buttons[(index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  };
  const allActive = !tags.some(name => filters[name] !== undefined) && !fixed?.active;
  const editingColor = editingTag ? tagColors[editingTag.trim().toLowerCase()] : undefined;

  return (
    <>
      <div ref={scrollerRef} className="bgs-tags" role="group" aria-label="Tag filters" tabIndex={0} onKeyDown={moveFocus}
        data-more-left={edges.left ? "" : undefined} data-more-right={edges.right ? "" : undefined}>
        <div ref={contentRef} className="bgs-tags-track">
          <button type="button" className="bgs-tag" data-label="All" aria-pressed={allActive} onClick={reset}>All</button>
          {fixed && <div className="bgs-tag-slot">
            <button type="button" className="bgs-tag" data-label={fixed.label} data-fixed="" data-count={fixed.count} data-state={fixed.active ? "include" : "idle"} data-tinted=""
              style={{ "--tint": fixed.color } as CSSProperties} aria-pressed={fixed.active}
              aria-label={`${fixed.label}: ${fixed.count} ${fixed.count === 1 ? "beat" : "beats"} friends share with you. Click to show only them or everything again.`}
              title={`Beats friends share with you (${fixed.count})`} onClick={() => { saveLayout(); fixed.onToggle(); }}
              onContextMenu={event => event.preventDefault()}><Mark icon={fixed.icon} />{fixed.label}</button>
          </div>}
          {ordered.map(name => {
            const state = filters[name] ?? "idle";
            const color = tagColors[name.trim().toLowerCase()];
            const system = systemTagOf(name);
            return <div key={name} ref={node => { if (node) itemRefs.current.set(name, node); else itemRefs.current.delete(name); }}
              className="bgs-tag-slot">
              <button type="button" ref={node => { if (node) buttonRefs.current.set(name, node); else buttonRefs.current.delete(name); }}
                className="bgs-tag" data-label={name} data-state={state} data-tinted={color ? "" : undefined} data-system={system ? "" : undefined}
                style={color ? { "--tint": color } as CSSProperties : undefined}
                aria-pressed={state === "include"}
                aria-label={system
                  ? `${system.label}: ${state}. BeatGaler's tag. Click to include or clear; Alt+click to exclude or clear.`
                  : name + ": " + state + ". Click to include or clear; Alt+click to exclude or clear; right-click, long-press or Shift+F10 to change color."}
                title={system ? "BeatGaler's tag · Click: include/clear · Alt+click: exclude/clear" : "Click: include/clear · Alt+click: exclude/clear · Right-click: color"}
                onClick={event => activate(name, event.altKey)}
                // A system tag keeps its colour and name: no menu.
                {...(system ? { onContextMenu: (event: ReactMouseEvent) => event.preventDefault() } : menu(() => openPalette(name)))}>
                <Mark icon={system?.icon} />{system ? system.label : name}</button>
            </div>;
          })}
        </div>
      </div>
      {editingTag && createPortal(<div ref={paletteRef} className="bg-root bg-menu bgs-tag-menu" data-pop=""
        role="group" aria-label={"Color of " + editingTag} style={palettePosition}>
        <div className="bgs-swatches">
          {PALETTE.map(option => <button type="button" key={option.hex}
            style={{ background: option.hex }} title={option.name}
            aria-label={option.name} aria-pressed={editingColor === option.hex}
            onClick={() => { setTagColor(editingTag, option.hex); setEditingTag(null); }}/>)}
        </div>
        <button type="button" onClick={() => {
          setTagColor(editingTag, null);
          // Remove only custom paint; existing inclusion/exclusion stays intact.
          setEditingTag(null);
        }}><Icon name="x" />No color</button>
        <button type="button" onClick={() => { onRename(editingTag); setEditingTag(null); }}><Icon name="edit" />Rename tag</button>
      </div>, document.body)}
    </>
  );
}
