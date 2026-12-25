// A full-screen page of the phone presentation: it comes in from the right over the Gallery and goes back with «Back» or Escape.
// Pages stack: each one covers the one before, and Escape goes back one page, not all of them. Looks and movement: phone.css.
import { useRef, type ReactNode } from "react";
import { Button } from "./components";
import { usePhoneLayer } from "./phoneLayers";
import { useEscape } from "./useDismiss";

export function PushPage({ title, onBack, children }: { title?: string; onBack: () => void; children: ReactNode }) {
  const page = useRef<HTMLDivElement>(null);
  useEscape(page, onBack);
  usePhoneLayer(page, "page");
  return (
    <div ref={page} className="bg-root bg-push-page" role="dialog" aria-label={title}>
      <header className="bg-push-page-head">
        <Button float icon="back" label="Back" onClick={onBack} />
        {title && <h2>{title}</h2>}
      </header>
      {children}
    </div>
  );
}
