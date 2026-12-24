import { useContextMenu } from "./useContextMenu";
import { inFront, usePhoneSheet } from "./phoneLayers";
import { useCoverThumb } from "../lib/coverThumbs";
import { createPortal } from "react-dom";
// BeatGaler — base components of the unified design system (experimental; they live in Studio until approved).
// One component per function. Looks come from system.css; here is only structure and behaviour.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes, CSSProperties, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";

/* Symbols: one set, 20×20, same stroke. `play` is filled and shifted left so its weight sits in the centre. */
const ICONS = {
  play: <path transform="translate(-.9 0)" d="M6.5 4.3v11.4a.9.9 0 0 0 1.37.77l9.1-5.7a.9.9 0 0 0 0-1.54l-9.1-5.7a.9.9 0 0 0-1.37.77z" />,
  pause: <path d="M6.2 4h1.6a.8.8 0 0 1 .8.8v10.4a.8.8 0 0 1-.8.8H6.2a.8.8 0 0 1-.8-.8V4.800a.8.8 0 0 1 .8-.8zM12.2 4h1.600a.8.8 0 0 1 .8.8v10.400a.8.8 0 0 1-.8.8h-1.600a.8.8 0 0 1-.8-.8V4.800a.8.8 0 0 1 .8-.8z" />,
  x: <path strokeWidth="2.5" d="M5.5 5.500l9 9M14.500 5.500l-9 9" />,
  search: <><circle cx="9" cy="9" r="5.5" /><path d="M13.500 13.500 17 17" /></>,
  sort: <path d="M3 6h14M3 10h10M3 14h6" />,
  xlogo: <path transform="translate(2.500 2.500) scale(.625)" d="M18.244 2.25h3.308l-7.227 8.260 8.502 11.240H16.170l-5.214-6.817L4.990 21.750H1.680l7.730-8.835L1.254 2.250H8.080l4.713 6.231zm-1.161 17.520h1.833L7.084 4.126H5.117z" />,
  menu: <path d="M3.500 6h13M3.500 10h13M3.500 14h13" />,
  down: <path d="M10 4v12M5 11l5 5 5-5" />,
  plus: <path d="M10 4v12M4 10h12" />,
  check: <path d="M4.500 10.500l3.600 3.600L15.500 6.500" />,
  select: <><circle cx="10" cy="10" r="7" /><path d="M6.800 10.200l2.300 2.300 4.200-4.400" /></>,
  link: <path d="M8.500 11.500a3 3 0 0 0 4.200 0l2.600-2.600a3 3 0 0 0-4.200-4.200l-.9.9M11.500 8.500a3 3 0 0 0-4.200 0l-2.600 2.600a3 3 0 0 0 4.200 4.200l.9-.9" />,
  download: <path d="M10 3v10M6 9.500l4 4 4-4M4 17h12" />,
  youtube: <><rect x="2.500" y="5" width="15" height="10" rx="3" /><path d="M8.500 8v4l3.500-2z" fill="currentColor" /></>,
  grid: <><rect x="3" y="3" width="5.500" height="5.500" rx="1.200" /><rect x="11.500" y="3" width="5.500" height="5.500" rx="1.200" /><rect x="3" y="11.500" width="5.500" height="5.500" rx="1.200" /><rect x="11.500" y="11.500" width="5.500" height="5.500" rx="1.200" /></>,
  people: <><circle cx="7.500" cy="7" r="2.800" /><path d="M2.500 16c.4-2.800 2.400-4.300 5-4.300s4.600 1.500 5 4.300" /><circle cx="14.200" cy="7.600" r="2.100" /><path d="M14.600 11.900c1.600.3 2.700 1.600 3 3.600" /></>,
  user: <><circle cx="10" cy="7" r="3.200" /><path d="M3.800 17c.5-3.200 3-5 6.200-5s5.700 1.800 6.200 5" /></>,
  inbox: <><path d="M3 11l2.200-6.500h9.600L17 11v4.500a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><path d="M3 11h4l1 2h4l1-2h4" /></>,
  gear: <g transform="translate(1 1) scale(.75)"><circle vectorEffect="non-scaling-stroke" cx="12" cy="12" r="3" /><path vectorEffect="non-scaling-stroke" d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></g>,
  sun: <><circle cx="10" cy="10" r="2.600" /><path d="M10 2.800v2M10 15.200v2M2.800 10h2M15.200 10h2M4.900 4.900l1.400 1.400M13.700 13.700l1.400 1.400M4.900 15.100l1.400-1.400M13.700 6.300l1.400-1.400" /></>,
  edit: <path d="M4 16l.7-3.300L13.500 3.900a1.600 1.600 0 0 1 2.300 0l.3.3a1.600 1.600 0 0 1 0 2.300L7.300 15.300z" />,
  folder: <path d="M3 6a1.500 1.500 0 0 1 1.500-1.500h3l1.800 2h6.200A1.500 1.500 0 0 1 17 8v6.500a1.500 1.500 0 0 1-1.500 1.500h-11A1.500 1.500 0 0 1 3 14.500z" />,
  trash: <path d="M4 6h12M8 6V4.500h4V6M5.500 6l.7 10h7.600l.7-10" />,
  lock: <><rect x="4.500" y="9" width="11" height="8" rx="2" /><path d="M7 9V6.800a3 3 0 0 1 6 0V9" /></>,
  globe: <><circle cx="10" cy="10" r="7" /><path d="M3 10h14M10 3c2.400 2.200 2.400 11.800 0 14M10 3c-2.400 2.200-2.400 11.800 0 14" /></>,
  pack: <><rect x="3" y="6" width="14" height="10.500" rx="2" /><path d="M6.500 6V4.500a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1V6M3 10.500h14" /></>,
  out: <path d="M8 4H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3M12.500 6.500 16 10l-3.500 3.500M16 10H8" />,
  card: <><rect x="2.500" y="4.500" width="15" height="11" rx="2.200" /><path d="M2.500 8.500h15" /></>,
  tag: <><path d="M10.300 3.500H16a.5.5 0 0 1 .5.5v5.700a1.500 1.500 0 0 1-.44 1.060l-5.600 5.600a1.500 1.500 0 0 1-2.120 0L3.640 11.660a1.500 1.500 0 0 1 0-2.120l5.600-5.600a1.500 1.500 0 0 1 1.060-.44z" /><circle cx="13" cy="7" r="1.100" /></>,
  gift: <><rect x="3.500" y="9" width="13" height="7.500" rx="1.500" /><rect x="2.500" y="6" width="15" height="3" rx="1" /><path d="M10 6v10.500M10 6c-.9-2.400-3.800-3.100-4.200-1.500C5.400 6.100 8 6 10 6zm0 0c.9-2.400 3.800-3.100 4.200-1.500.4 1.600-2.200 1.500-4.200 1.500z" /></>,
  heart: <path d="M10 16.300C5.800 13.500 3 11 3 7.900 3 5.900 4.500 4.300 6.500 4.300c1.400 0 2.700.8 3.500 2 .8-1.200 2.100-2 3.500-2 2 0 3.500 1.600 3.500 3.600 0 3.100-2.800 5.600-7 8.400z" />,
  image: <><rect x="3" y="3.500" width="14" height="13" rx="2.200" /><circle cx="7.500" cy="8" r="1.400" /><path d="M3.500 14.500l4-4 3 3 2.500-2.500 3.500 3.500" /></>,
  back: <path d="M12.500 4.500 7 10l5.500 5.500" />,
  more: <><circle cx="4.500" cy="10" r="1.200" fill="currentColor" /><circle cx="10" cy="10" r="1.200" fill="currentColor" /><circle cx="15.500" cy="10" r="1.200" fill="currentColor" /></>,
} as const;
export type IconName = keyof typeof ICONS;
const SOLID: ReadonlySet<IconName> = new Set(["play", "pause", "xlogo"]);
export function Icon({ name }: { name: IconName }) {
  return <svg className="bg-icon" viewBox="0 0 20 20" aria-hidden="true" data-solid={SOLID.has(name) ? "" : undefined}>{ICONS[name]}</svg>;
}

/* Button. The press always completes, even on a very fast click; leaving with the pointer down cancels it. */
const PRESS_MS = 150;
/* `type` defaults to "button"; a form passes `type="submit"`. */
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "normal" | "primary" | "danger" | "confirm" | "ghost" | "bare";
  size?: 36 | 44 | 48;
  icon?: IconName;
  /** The button floats over the gallery: it gets glass instead of a fill. */
  float?: boolean;
  tone?: "youtube";
  /** Text for a button that only shows a symbol. */
  label?: string;
};
export function Button({ variant = "normal", size = 44, icon, float, tone, label, children, className, ...rest }: ButtonProps) {
  const [pressed, setPressed] = useState(false);
  const since = useRef(0);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const down = () => { window.clearTimeout(timer.current); since.current = performance.now(); setPressed(true); };
  const up = () => { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setPressed(false), Math.max(0, PRESS_MS - (performance.now() - since.current))); };
  return (
    <button type="button" {...rest} className={className ? `bg-btn ${className}` : "bg-btn"} aria-label={label ?? rest["aria-label"]}
      data-variant={variant === "normal" ? undefined : variant} data-size={size === 44 ? undefined : size} data-float={float ? "" : undefined}
      data-icon-only={icon && children === undefined ? "" : undefined} data-tone={tone} data-pressed={pressed ? "" : undefined}
      onPointerDown={(event) => { down(); rest.onPointerDown?.(event); }} onPointerUp={(event) => { up(); rest.onPointerUp?.(event); }}
      onPointerLeave={(event) => { up(); rest.onPointerLeave?.(event); }} onPointerEnter={(event) => { if (event.buttons & 1) down(); rest.onPointerEnter?.(event); }}>
      {icon && <Icon name={icon} />}{children}
    </button>
  );
}
/** The one way to close or remove: the same thick X everywhere. */
export const Close = ({ label = "Close", ...rest }: Omit<ButtonProps, "icon" | "children">) => <Button icon="x" label={label} {...rest} />;

/* Sliding pill: choose one of a few. */
export function Segmented<T extends string>({ options, value, onChange, size = 44, float, label }: {
  options: readonly (T | { value: T; label: string })[]; value: T; onChange: (value: T) => void; size?: 36 | 44; float?: boolean; label: string;
}) {
  const items = options.map((option) => (typeof option === "string" ? { value: option, label: option as string } : option));
  const index = Math.max(0, items.findIndex((item) => item.value === value));
  return (
    <div className="bg-seg" role="group" aria-label={label} data-size={size === 44 ? undefined : size} data-float={float ? "" : undefined}
      style={{ "--n": items.length, "--i": index } as CSSProperties}>
      <i aria-hidden="true" />
      {items.map((item) => <button type="button" key={item.value} aria-pressed={item.value === value} onClick={() => onChange(item.value)}>{item.label}</button>)}
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled }: { disabled?: boolean; checked: boolean; onChange: (checked: boolean) => void; label: string }) {
  return <button type="button" className="bg-switch" disabled={disabled} role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />;
}

/* Menu. Items always carry a symbol. `current` marks the chosen one; `trail` is a count or a direction arrow at the end.
   `disabled` draws the item switched off: it cannot be chosen and the arrow keys skip it. */
export type MenuItem =
  | { kind?: "item"; id: string; label: string; href?: string; icon?: IconName; danger?: boolean; current?: boolean; disabled?: boolean; trail?: ReactNode; trailTone?: "new"; flip?: boolean }
  | { kind: "separator"; id: string }
  | { kind: "header"; id: string; label: string };
/** `autoFocus`: the menu was opened with the keyboard, so its first item takes the focus. Arrows, Home and End move between items. */
export function Menu({ items, onPick, label, pop, style, autoFocus }: { items: readonly MenuItem[]; onPick?: (id: string) => void; label: string; pop?: boolean; style?: CSSProperties; autoFocus?: boolean }) {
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
    const next = event.key === "Home" ? 0 : event.key === "End" ? all.length - 1 : at < 0 ? (step > 0 ? 0 : all.length - 1) : (at + step + all.length) % all.length;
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
  items: readonly MenuItem[]; onPick?: (id: string) => void; label: string; align?: "left" | "right"; stay?: boolean; children: (open: boolean, toggle: () => void) => ReactNode;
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
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!host.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Escape gives the focus back to the button when it was inside the menu.
      if (host.current?.contains(document.activeElement)) host.current.querySelector<HTMLElement>("button")?.focus();
      setOpen(false);
    };
    // Scroll events do not bubble: capture hears every scroller.
    const scrolled = () => setOpen(false);
    window.addEventListener("pointerdown", outside); window.addEventListener("keydown", key); window.addEventListener("scroll", scrolled, true);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", key); window.removeEventListener("scroll", scrolled, true); };
  }, [open]);
  return (
    <span ref={host} style={{ position: "relative", display: "inline-flex" }} onPointerDownCapture={() => { byKeyboard.current = false; }} onKeyDownCapture={() => { byKeyboard.current = true; }}>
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
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!host.current?.contains(event.target as Node)) onClose(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);
  return createPortal(<div ref={host} className="bg-root" style={{ position: "fixed", zIndex: 230,
    left: Math.max(8, Math.min(point.x, window.innerWidth - 248)),
    top: Math.max(8, Math.min(point.y, window.innerHeight - items.length * 44 - 24)) }}>
    <Menu pop autoFocus label={label} items={items} onPick={id => { onClose(); onPick(id); }} />
  </div>, document.body);
}

/* Glass object: everything that opens. Three widths; an optional veil of the cover's colour (never in the Publisher). */
export function GlassObject({ size = "medium", title, labelledBy, tint, onClose, children, style }: {
  size?: "small" | "medium" | "large"; title?: string; /** Id of the heading that names the object, when it draws its own instead of `title`. */ labelledBy?: string;
  tint?: string | null; onClose?: () => void; children: ReactNode; style?: CSSProperties;
}) {
  return (
    <div className="bg-object" data-size={size} role="dialog" aria-label={title} aria-labelledby={title ? undefined : labelledBy} style={style}>
      {tint && <div className="bg-object-tint" aria-hidden="true"><i style={{ backgroundImage: `url("${tint}")` }} /></div>}
      {onClose && <Close className="bg-object-close" size={36} onClick={onClose} />}
      {title && <h2 className="bg-object-title">{title}</h2>}
      {children}
    </div>
  );
}
/** Escape closes the layer `ref` is; on a phone, only while it is the one in front (phoneLayers.ts). */
export function useEscape(ref: RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && inFront(ref.current)) onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [ref, onClose]);
}
/** The object over the page: a light veil that closes it when clicked, and Escape. On a phone it is a sheet: it rises from the
 *  bottom and is pulled down to close (phoneLayers.ts, phone.css). */
export function Overlay({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const scrim = useRef<HTMLDivElement>(null);
  useEscape(scrim, onClose);
  usePhoneSheet(scrim, onClose);
  return <div ref={scrim} className="bg-scrim" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>{children}</div>;
}

export const List = ({ children, style }: { children: ReactNode; style?: CSSProperties }) => <div className="bg-list" style={style}>{children}</div>;
/** Row: picture · text · end. `onRemove` gives it the X, which shows under the pointer. */
export function Row({ image, round, title, note, meta, metaTone, end, unread, large, hover = true, current, wrap, onRemove, onClick }: {
  image?: string | null; round?: boolean; title: ReactNode; note?: ReactNode; meta?: ReactNode; metaTone?: "money"; end?: ReactNode;
  unread?: boolean; large?: boolean; hover?: boolean; current?: boolean; /** Title and note take up to two lines each instead of one. */ wrap?: boolean; onRemove?: () => void; onClick?: () => void;
}) {
  return (
    <div className="bg-row" data-size={large ? "large" : undefined} data-hover={hover ? "" : undefined} data-wrap={wrap ? "" : undefined} aria-current={current ? "true" : undefined} onClick={onClick}>
      {unread && <i className="bg-row-dot" aria-label="Unread" />}
      {image && <img src={image} alt="" data-round={round ? "" : undefined} />}
      <div className="bg-row-text"><b>{title}</b>{note !== undefined && <small>{note}</small>}</div>
      {meta !== undefined && <span className="bg-row-meta" data-tone={metaTone}>{meta}</span>}
      {end}
      {onRemove && <Close className="bg-row-remove" variant="bare" size={36} label="Remove" onClick={(event) => { event.stopPropagation(); onRemove(); }} />}
    </div>
  );
}

/* Field: sunk inside an object, glass when it floats. Any other attribute of an input (id, type, autoComplete, inputMode,
   name, required…) goes to the input; `children` sit at the end of the field (a button that continues). */
export function Field({ value, onChange, placeholder, icon, pill, float, clearable, label, style, children, ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className" | "style" | "children"> & {
  value: string; onChange: (value: string) => void; icon?: IconName; pill?: boolean; float?: boolean; clearable?: boolean; label: string; style?: CSSProperties; children?: ReactNode;
}) {
  return (
    <label className="bg-field" data-pill={pill ? "" : undefined} data-float={float ? "" : undefined} style={style}>
      {icon && <Icon name={icon} />}
      <input {...input} value={value} placeholder={placeholder} aria-label={label} onChange={(event) => onChange(event.target.value)} />
      {clearable && value && <Close variant="bare" size={36} label="Clear" onClick={() => onChange("")} />}
      {children}
    </label>
  );
}
/** Price: green, and when the price is confirmed (Enter or leaving) the field shrinks to the size of the price. */
export const PRICE_LIMIT = 10000;
export function PriceField({ value, onChange, label = "Price", disabled }: { value: number; onChange: (value: number) => void; label?: string; disabled?: boolean }) {
  const format = (amount: number) => (amount ? amount.toLocaleString("en-US") : "");
  const [text, setText] = useState(() => format(value));
  const [editing, setEditing] = useState(false);
  useLayoutEffect(() => { if (!editing) setText(format(value)); }, [value, editing]);
  const commit = () => { const amount = Math.min(PRICE_LIMIT, Number(text.replace(/\D/g, "")) || 0); setEditing(false); setText(format(amount)); onChange(amount); };
  return (
    <label className="bg-field" data-price="">
      <span aria-hidden="true">$</span>
      <input inputMode="numeric" value={text} placeholder="Set price" aria-label={label} disabled={disabled} style={!editing && text ? { width: `${text.length + 0.3}ch` } : undefined}
        onFocus={() => setEditing(true)} onBlur={commit} onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
    </label>
  );
}

/** A tag with a colour takes a light tint of it. */
export const Chip = ({ children, small, color }: { children: ReactNode; small?: boolean; color?: string }) => <span className="bg-chip" data-size={small ? 20 : undefined} data-tinted={color ? "" : undefined} style={color ? { "--tint": color } as CSSProperties : undefined}>{children}</span>;
export type Visibility = "private" | "shared" | "public";
/** Green = public. Yellow = other people can see it (cowork, Quick Pack). Private beats carry no dot. */
export const Dot = ({ tone }: { tone: Visibility }) => <i className="bg-dot" data-tone={tone} role="img" aria-label={tone === "public" ? "Public" : tone === "shared" ? "Shared" : "Private"} />;
const STAR_PATH = "M12 3.2l2.7 5.6 6.1.8-4.4 4.3 1.1 6.1L12 17.1 6.5 20l1.1-6.1-4.4-4.3 6.1-.8z";
/** The five stars. With `onRate` each star is a button (same look): a click gives that many stars, a click on the current one clears them. */
export function Stars({ value, onRate }: { value: number; onRate?: (stars: number) => void }) {
  const full = Math.max(0, Math.min(5, Math.round(value)));
  const star = (index: number) => <svg key={index} viewBox="0 0 24 24" data-off={index >= full ? "" : undefined} aria-hidden="true"><path d={STAR_PATH} /></svg>;
  if (!onRate) return <span className="bg-stars" role="img" aria-label={`${full} of 5 stars`}>{[0, 1, 2, 3, 4].map(star)}</span>;
  return <span className="bg-stars" role="group" aria-label={`Your rating: ${full} of 5 stars`}>{[0, 1, 2, 3, 4].map((index) => (
    <button key={index} type="button" aria-label={index + 1 === full ? `Clear your ${full}-star rating` : `Rate ${index + 1} of 5 stars`} aria-pressed={index < full}
      onClick={(event) => { event.stopPropagation(); onRate(index + 1 === full ? 0 : index + 1); }}>{star(index)}</button>))}</span>;
}

/* Tags of a card never get cut: the ones that fit show their name, the rest become a dot — of the tag's colour if it has one. */
let ruler: CanvasRenderingContext2D | null | undefined;
const textWidth = (text: string) => {
  if (ruler === undefined) { ruler = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d"); if (ruler) ruler.font = "500 11px 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"; }
  return Math.ceil(ruler ? ruler.measureText(text).width : text.length * 6.2);
};
const NEUTRAL_DOT = "var(--bg-text-off)";
export function packTags(tags: readonly string[], colors: Readonly<Record<string, string>>, width = 150): { names: string[]; dots: string[] } {
  for (let named = tags.length; named >= 0; named--) {
    // One dot per colour: several hidden tags without colour share a single grey dot.
    const names = tags.slice(0, named), dots = [...new Set(tags.slice(named).map((tag) => colors[tag] ?? NEUTRAL_DOT))];
    // Chip: text + 16 of padding. Dot: 6. Gap: 5.
    const used = names.reduce((sum, tag) => sum + textWidth(tag.toLowerCase()) + 17, 0) + dots.length * 6 + Math.max(0, names.length + dots.length - 1) * 5;
    if (used <= width) return { names: [...names], dots };
  }
  return { names: [], dots: [] };
}
/** "D minor" → "Dm", "G major" → "G". */
export const shortKey = (key: string) => key.replace(/\s*minor$/i, "m").replace(/\s*major$/i, "");

/* Folders and Quick Packs: the beat card with a pile of covers. */
/** A folder's pile is as wide as a beat card. */
const PILE_CARD_PX = 150;
/** One cover of a pile, at the pile's display size (`slot`: the pile's CSS width); nothing until there is something to show. */
export function PileCover({ src, slot }: { src: string | null | undefined; slot: number }) {
  const url = useCoverThumb(src, slot);
  return url ? <img src={url} alt="" draggable={false} /> : null;
}

export function PileCard({ title, note, covers, tone, onOpen, onMore, onContext }: { onContext?: (x: number, y: number) => void; title: string; note: ReactNode; covers: readonly (string | null)[]; tone?: Visibility; onOpen?: () => void; onMore?: (anchor: HTMLElement) => void }) {
  const menu = useContextMenu();
  return (
    <article className="bg-card" {...menu(onContext && ((x, y) => onContext(x, y)))}>
      <button type="button" className="bg-pile" aria-label={`Open ${title}`} onClick={onOpen}>
        {covers.slice(0, 3).map((cover, index) => <PileCover key={index} src={cover} slot={PILE_CARD_PX} />)}
      </button>
      <div className="bg-card-name">
        {tone && tone !== "private" && <Dot tone={tone} />}
        <span>{title}</span>
        {onMore && <button type="button" className="bg-card-more" aria-label={`More options for ${title}`} onClick={(event) => onMore(event.currentTarget)}>···</button>}
      </div>
      <div className="bg-card-sub">{note}</div>
    </article>
  );
}
