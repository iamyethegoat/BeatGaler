// What is pressed: Button and its X, the sliding pill and the switch.
import { useEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes, CSSProperties } from "react";
import { Icon, type IconName } from "./icons";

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
  const up = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setPressed(false), Math.max(0, PRESS_MS - (performance.now() - since.current)));
  };
  return (
    <button type="button" {...rest} className={className ? `bg-btn ${className}` : "bg-btn"} aria-label={label ?? rest["aria-label"]}
      data-variant={variant === "normal" ? undefined : variant} data-size={size === 44 ? undefined : size} data-float={float ? "" : undefined}
      data-icon-only={icon && children === undefined ? "" : undefined} data-tone={tone} data-pressed={pressed ? "" : undefined}
      onPointerDown={(event) => { down(); rest.onPointerDown?.(event); }} onPointerUp={(event) => { up(); rest.onPointerUp?.(event); }}
      onPointerLeave={(event) => { up(); rest.onPointerLeave?.(event); }}
      onPointerEnter={(event) => { if (event.buttons & 1) down(); rest.onPointerEnter?.(event); }}>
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
      {items.map((item) => (
        <button type="button" key={item.value} aria-pressed={item.value === value} onClick={() => onChange(item.value)}>{item.label}</button>
      ))}
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled }: {
  checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean;
}) {
  return (
    <button type="button" className="bg-switch" disabled={disabled} role="switch" aria-checked={checked} aria-label={label}
      onClick={() => onChange(!checked)} />
  );
}
