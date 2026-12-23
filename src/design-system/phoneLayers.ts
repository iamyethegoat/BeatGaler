// What Overlay (a sheet) and PushPage (a page) share on a phone: the Gallery steps back while one is open, and the layer
// leaves with its own movement although its owner simply stops rendering it. Styles: phone.css.
import { useLayoutEffect, type RefObject } from "react";
import { usePhone } from "../lib/phone";
import { usePointerGesture } from "./usePointerGesture";
import "./phone.css";

type Kind = "sheet" | "page";
const open: Record<Kind, number> = { sheet: 0, page: 0 };
/** phone.css: --phone-move. */
const LEAVE_MS = 500;
/** A sheet is dragged by its top edge, where the grabber is. */
const GRAB_PX = 56;
/** The sign-in card is a page of its own, not a sheet over the Gallery (phone.css says the same). */
const NOT_A_SHEET = ".bg-auth-shell *";

/** The layer React has just taken away stays as a lifeless copy, in the same place, for the time its exit takes. */
function leave(node: HTMLElement) {
  const parent = node.parentElement, home = parent?.parentElement, wrapped = parent?.childElementCount === 1;
  const scrolled = [node.scrollTop, node.firstElementChild?.scrollTop ?? 0];
  queueMicrotask(() => {
    // Gone alone, or with the wrapper its owner put around it alone (ObjectLayer); with more than that the whole screen changed.
    const [gone, from] = !node.parentNode ? [node, parent] : wrapped ? [parent, home] : [];
    if (!gone || gone.parentNode || !from?.isConnected) return;
    node.dataset.leaving = "";
    const ghost = gone.cloneNode(true) as HTMLElement;
    ghost.setAttribute("inert", "");
    ghost.setAttribute("aria-hidden", "true");
    from.appendChild(ghost);
    const copy = ghost.matches("[data-leaving]") ? ghost : ghost.querySelector<HTMLElement>("[data-leaving]")!;
    copy.scrollTop = scrolled[0];
    if (copy.firstElementChild) copy.firstElementChild.scrollTop = scrolled[1];
    window.setTimeout(() => ghost.remove(), LEAVE_MS);
  });
}

/** While mounted on a phone: the root says a sheet or a page is open; on unmount the layer animates out. */
export function usePhoneLayer(ref: RefObject<HTMLElement | null>, kind: Kind, on = true): void {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!on || !node || (kind === "sheet" && node.matches(NOT_A_SHEET))) return;
    const flag = kind === "sheet" ? "data-phone-sheet" : "data-phone-page";
    const mark = () => { document.documentElement.toggleAttribute(flag, open[kind] > 0); };
    open[kind] += 1; mark();
    return () => {
      open[kind] -= 1; mark();
      if (typeof matchMedia === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches) leave(node);
    };
  }, [ref, kind, on]);
}

/** Overlay on a phone: a sheet that follows the finger from its top edge and closes when pulled far or fast enough. */
export function usePhoneSheet(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const phone = usePhone();
  usePhoneLayer(ref, "sheet", phone);
  const parts = () => ({ scrim: ref.current!, sheet: ref.current!.firstElementChild as HTMLElement });
  const rest = () => {
    const { scrim, sheet } = parts();
    delete scrim.dataset.pulling; scrim.style.removeProperty("--sheet-pull"); sheet.style.transform = "";
  };
  usePointerGesture(ref, phone ? {
    start(event, gesture) {
      const { scrim, sheet } = parts();
      const y = sheet ? event.clientY - sheet.getBoundingClientRect().top : -1;
      if (y < 0 || y > GRAB_PX || scrim.matches(NOT_A_SHEET) || (event.target as Element).closest("button, a, input, textarea, select")) return false;
      gesture.lock = true;
    },
    // Pulling up only stretches it a little.
    move(_dx, dy) {
      const { scrim, sheet } = parts();
      scrim.dataset.pulling = "";
      scrim.style.setProperty("--sheet-pull", String(Math.min(1, Math.max(0, dy) / (sheet.offsetHeight || 1))));
      sheet.style.transform = `translateY(${dy > 0 ? dy : -Math.sqrt(-dy) * 1.5}px)`;
    },
    end(_dx, dy, _vx, vy) {
      if (dy > 0 && (dy > parts().sheet.offsetHeight * .22 || vy > .5)) {
        onClose();
        window.setTimeout(() => { if (ref.current) rest(); }); // still here: its owner refused to close
      } else rest();
    },
  } : null);
}
