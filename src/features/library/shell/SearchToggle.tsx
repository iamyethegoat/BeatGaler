// The header's search: a button that turns into the field. With text it stays open (focus, menus, Select, Escape); empty,
// it closes on a click outside or Escape. One implementation for every page with a header (Gallery, public profile).
import { useEffect, useRef, useState } from "react";
import { Button, Field } from "../../../design-system/components";

export function SearchToggle({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const filtering = value.trim() !== "";
  const [open, setOpen] = useState(filtering);
  const field = useRef<HTMLSpanElement>(null);
  // A filter that arrives from outside (restored from the URL) opens the field.
  useEffect(() => { if (filtering) setOpen(true); }, [filtering]);
  useEffect(() => {
    if (!open || filtering) return;
    const outside = (event: PointerEvent) => { if (!field.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key); };
  }, [open, filtering]);
  return open ? <span ref={field} className="bgs-search"><Field label="Search beats" icon="search" pill float clearable autoFocus placeholder="Search" value={value} onChange={onChange} /></span>
    : <Button float icon="search" label="Search beats" onClick={() => setOpen(true)} />;
}
