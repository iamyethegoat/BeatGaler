// The layer of everything that opens over the Gallery (beat object, edit several beats, add beat, download, rename tag, Quick Pack):
// the design system's Overlay inside its own `bg-root`, so an object looks the same wherever it is mounted (Gallery, guest
// gallery, a portal). `kind` only decides the stacking order (objects.css).
import type { ReactNode } from "react";
import { Overlay } from "../design-system/components";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "./objects.css";

export type ObjectLayerKind = "beat" | "meta" | "add" | "rename" | "download" | "share" | "social";
const stay = () => {};

export function ObjectLayer({ kind, onClose, dismissable = true, children }: {
  kind: ObjectLayerKind; onClose: () => void; /** false: Escape and a click outside do nothing (an import under review, a running operation). */ dismissable?: boolean; children: ReactNode;
}) {
  return <div className="bg-root bgo-layer" data-kind={kind}><Overlay onClose={dismissable ? onClose : stay}>{children}</Overlay></div>;
}
