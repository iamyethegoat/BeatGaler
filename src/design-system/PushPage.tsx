// A full-screen page of the phone presentation: it comes in from the right over the Gallery and goes back with «Back» or Escape.
// Pages stack: each one covers the one before. Looks and movement: phone.css.
import { useEffect, useRef, type ReactNode } from "react";
import { Button, useEscape } from "./components";
import { usePhoneLayer } from "./phoneLayers";

/** The pages on screen, the last one on top: Escape goes back one page, not all of them. */
const stack: object[] = [];

export function PushPage({ title, onBack, children }: { title?: string; onBack: () => void; children: ReactNode }) {
  const page = useRef<HTMLDivElement>(null);
  const self = useRef({});
  useEffect(() => { stack.push(self.current); return () => { stack.splice(stack.indexOf(self.current), 1); }; }, []);
  useEscape(() => { if (stack[stack.length - 1] === self.current) onBack(); });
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
