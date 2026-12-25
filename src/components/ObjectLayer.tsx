// The layer of everything that opens over the Gallery (beat object, edit several beats, add beat, download, rename tag, Quick Pack):
// the design system's Overlay inside its own `bg-root`, so an object looks the same wherever it is mounted (Gallery, guest
// gallery, a portal). `kind` only decides the stacking order (objects.css).
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Overlay } from "../design-system/components";
import "./objects.css";

export type ObjectLayerKind = "beat" | "meta" | "add" | "rename" | "download" | "share" | "social" | "player" | "over";
const stay = () => {};

export function ObjectLayer({ kind, onClose, dismissable = true, children }: {
  kind: ObjectLayerKind; onClose: () => void; /** false: Escape and a click outside do nothing (an import under review, a running operation). */ dismissable?: boolean; children: ReactNode;
}) {
  return <div className="bg-root bgo-layer" data-kind={kind}><Overlay onClose={dismissable ? onClose : stay}>{children}</Overlay></div>;
}

/** An object over another open object (a decision inside Edit): Escape and Enter reach it alone, so the object below neither closes
 *  nor saves; a click outside or Escape closes only this one. Mounted on the page itself, whatever object asked for it. */
export function OverLayer({ onClose, dismissable, children }: {
  onClose: () => void; /** false: a click outside does nothing, so work in progress is not lost by a slip; Escape still closes. */ dismissable?: boolean; children: ReactNode;
}) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Enter") return;
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); close.current(); }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  return createPortal(<ObjectLayer kind="over" dismissable={dismissable} onClose={() => close.current()}>{children}</ObjectLayer>, document.body);
}
