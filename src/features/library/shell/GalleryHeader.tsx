// The floating header of every Gallery page (the Gallery, a visitor's gallery, a shared Quick Pack, a public profile) with the
// veil that comes in when the page scrolls under it. Its own module, with the page's styles, so a public page takes only this
// and not the Gallery's menus, Inbox and People.
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import "../../design/shared/tokens.css";
import "../../design/GALLERY/gallery.css";
import "../../design/GALLERY/product-gallery.css";
import "../../../design-system/tokens.css";
import "../../../design-system/system.css";
import "./shell.css";

/** The veil is fully in after this much scroll, so at rest nothing is covered. */
const VEIL_SCROLL = 46;

/** The floating header of a gallery page and its veil. It is fixed over the page's scroller (`[data-library-scroll]`): it
 *  leaves out the scroller's own scrollbar (so header and grid stay in line) and the veil follows the scroller's position.
 *  Both are CSS variables on the page, read by shell.css. The controls are the children. */
export function GalleryHeader({ children }: { children: ReactNode }) {
  const chromeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const page = chromeRef.current?.parentElement;
    const scroller = page?.querySelector<HTMLElement>("[data-library-scroll]");
    if (!page || !scroller) return;
    const bar = () => page.style.setProperty("--bgs-scrollbar", `${Math.max(0, scroller.offsetWidth - scroller.clientWidth)}px`);
    const veil = () => page.style.setProperty("--bgs-veil", String(Math.min(1, scroller.scrollTop / VEIL_SCROLL)));
    bar(); veil();
    window.addEventListener("resize", bar);
    scroller.addEventListener("scroll", veil, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(bar) : null;
    observer?.observe(scroller);
    return () => {
      window.removeEventListener("resize", bar); scroller.removeEventListener("scroll", veil); observer?.disconnect();
      page.style.removeProperty("--bgs-scrollbar"); page.style.removeProperty("--bgs-veil");
    };
  }, []);
  return <div ref={chromeRef} className="bg-gallery-chrome">
    <div className="bgs-veil" aria-hidden="true" />
    <header className="bgs-header"><div className="bgs-header-row">{children}</div></header>
  </div>;
}
