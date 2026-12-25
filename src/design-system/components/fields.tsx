// Where something is written: the field, the price and the title that is edited in its place.
import { useLayoutEffect, useState } from "react";
import type { CSSProperties, InputHTMLAttributes, ReactNode } from "react";
import { Close } from "./buttons";
import { Icon, type IconName } from "./icons";

/* Field: sunk inside an object, glass when it floats. Any other attribute of an input (id, type, autoComplete, inputMode,
   name, required…) goes to the input; `children` sit at the end of the field (a button that continues). */
type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className" | "style" | "children">;
export function Field({ value, onChange, placeholder, icon, pill, float, clearable, label, style, children, ...input }: InputProps & {
  value: string; onChange: (value: string) => void; label: string; icon?: IconName; pill?: boolean; float?: boolean; clearable?: boolean;
  style?: CSSProperties; children?: ReactNode;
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
const PRICE_LIMIT = 10000;
export function PriceField({ value, onChange, label = "Price", disabled }: {
  value: number; onChange: (value: number) => void; label?: string; disabled?: boolean;
}) {
  const format = (amount: number) => (amount ? amount.toLocaleString("en-US") : "");
  const [text, setText] = useState(() => format(value));
  const [editing, setEditing] = useState(false);
  useLayoutEffect(() => { if (!editing) setText(format(value)); }, [value, editing]);
  const commit = () => {
    const amount = Math.min(PRICE_LIMIT, Number(text.replace(/\D/g, "")) || 0);
    setEditing(false); setText(format(amount)); onChange(amount);
  };
  return (
    <label className="bg-field" data-price="">
      <span aria-hidden="true">$</span>
      <input inputMode="numeric" value={text} placeholder="Set price" aria-label={label} disabled={disabled}
        style={text ? { width: `${text.length + 0.3}ch` } : undefined}
        onFocus={() => setEditing(true)} onBlur={commit} onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
    </label>
  );
}

/** The title of a page that one click edits: Enter or leaving it saves, Escape keeps what it was. */
export function EditableTitle({ value, onRename, label, className, maxLength, editing, selectAll }: {
  value: string; onRename: (value: string) => void; label: string; className: string; maxLength: number;
  /** It opens being edited. */ editing: boolean; /** With all its text selected. */ selectAll?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(editing ? value : null);
  if (draft === null) return <h1><button type="button" className={className} title="Rename" onClick={() => setDraft(value)}>{value}</button></h1>;
  const save = () => { const next = draft.trim(); setDraft(null); if (next && next !== value) onRename(next); };
  return (
    <h1>
      <input className={className} aria-label={label} autoFocus maxLength={maxLength} value={draft}
        onFocus={(event) => { if (selectAll) event.target.select(); }} onChange={(event) => setDraft(event.target.value)} onBlur={save}
        onKeyDown={(event) => {
          if (event.key === "Enter") save();
          else if (event.key === "Escape") { event.stopPropagation(); setDraft(null); }
        }} />
    </h1>
  );
}
