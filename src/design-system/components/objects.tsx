// What opens over the page: the glass object and the veil it stands on.
import { useRef, type CSSProperties, type ReactNode } from "react";
import { usePhoneSheet } from "../phoneLayers";
import { useEscape } from "../useDismiss";
import { Close } from "./buttons";

/* Glass object: everything that opens. Three widths; an optional veil of the cover's colour (never in the Publisher). */
export function GlassObject({ size = "medium", title, labelledBy, tint, onClose, children, style }: {
  size?: "small" | "medium" | "large"; title?: string;
  /** Id of the heading that names the object, when it draws its own instead of `title`. */ labelledBy?: string;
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

/** The object over the page: a light veil that closes it when clicked, and Escape. On a phone it is a sheet: it rises from the
 *  bottom and is pulled down to close (phoneLayers.ts, phone.css). */
export function Overlay({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const scrim = useRef<HTMLDivElement>(null);
  useEscape(scrim, onClose);
  usePhoneSheet(scrim, onClose);
  return <div ref={scrim} className="bg-scrim" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>{children}</div>;
}
