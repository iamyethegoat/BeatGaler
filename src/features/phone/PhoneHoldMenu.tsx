// Phone: the menu of a beat. Held, the card lifts off the Gallery over a blurred veil, as large as the menu under it leaves room for;
// from its «···» the menu hangs there and nothing lifts. A finger that moves after the lift takes the card with it: the drag asks
// for it (`takeLift`) and from then on the card follows the finger, small, until it is let go. Styles: phone-drag.css.
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BeatDragPicture } from "../library/catalog/useBeatDrag";
import "./phone-drag.css";

const PAD = 12;
/** The lifted card: a little larger than in the grid, or as small as the menu under it needs. */
const LIFT_MIN = .45, LIFT_MAX = 1.04;
const DRAG_SCALE = .78;
/** phone-drag.css: --hold-move. */
const LEAVE_MS = 320;

/** Nothing moves: the user asked for it (or the page cannot be asked). */
const still = () => typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches;
/** When what leaves has finished moving (at once, without motion). */
const afterLeaving = (done: () => void) => { if (still()) done(); else window.setTimeout(done, LEAVE_MS); };
const between = (min: number, value: number, max: number) => Math.max(min, Math.min(value, max));

let lifted: BeatDragPicture | null = null;
/** The card the open menu lifted, for the drag that starts from it; null when no card is in the air. */
export function takeLift(): BeatDragPicture | null { const picture = lifted; lifted = null; return picture; }

/** A copy of the card over the page, exactly where the card is (which hides meanwhile); it grows and shrinks around the finger. */
function liftCard(card: HTMLElement, x: number, y: number) {
  const box = card.getBoundingClientRect();
  const copy = card.cloneNode(true) as HTMLElement;
  // A cover drawn on a canvas does not come with the copy.
  const drawn = card.querySelectorAll("canvas");
  copy.querySelectorAll("canvas").forEach((canvas, at) => { if (drawn[at].width) canvas.getContext("2d")?.drawImage(drawn[at], 0, 0); });
  copy.classList.add("bg-hold-card");
  copy.setAttribute("aria-hidden", "true");
  for (const id of ["data-beat-card-id", "data-beat-slot-id"]) copy.removeAttribute(id);
  Object.assign(copy.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, transformOrigin: `${x - box.left}px ${y - box.top}px`, pointerEvents: "none" });
  document.body.append(copy);
  card.setAttribute("data-held", "");
  let following = false;
  const picture: BeatDragPicture = {
    move(toX, toY) {
      // The first step shrinks it under the finger; after that it only follows.
      if (!following) { following = true; copy.dataset.state = "shrinking"; window.setTimeout(() => { if (copy.dataset.state === "shrinking") copy.dataset.state = "following"; }, 160); }
      copy.style.transform = `translate3d(${toX - x}px, ${toY - y}px, 0) scale(${DRAG_SCALE})`;
    },
    // Dropped on a place, it shrinks into it; otherwise it flies back to its card, wherever the page has taken it.
    end(dropped) {
      const home = card.isConnected ? card.getBoundingClientRect() : box;
      copy.dataset.state = "leaving";
      copy.style.transform = dropped ? `${copy.style.transform} scale(.2)` : `translate3d(${home.left - box.left}px, ${home.top - box.top}px, 0)`;
      if (dropped) copy.style.opacity = "0";
      afterLeaving(() => { copy.remove(); card.removeAttribute("data-held"); });
    },
  };
  return { box, copy, picture };
}

export function PhoneHoldMenu({ from, point, onClose, children }: {
  /** The card that was held, or the «···» that was tapped. */ from: HTMLElement;
  /** Where the finger holds the card: it lifts. Null: the menu hangs from `from`. */ point: { x: number; y: number } | null;
  onClose: () => void; children: ReactNode;
}) {
  const veil = useRef<HTMLDivElement>(null);
  const place = useRef<HTMLDivElement>(null);
  // Only a tap that began on the veil closes: the finger that held the card lets go over it too.
  const pressed = useRef(false);
  const at = useRef({ from, point }); // as it was opened: an open menu does not move

  useLayoutEffect(() => {
    const layer = veil.current!, menu = place.current!, { from, point } = at.current;
    const edge = getComputedStyle(layer);
    const top = (parseFloat(edge.paddingTop) || 0) + PAD, bottom = window.innerHeight - (parseFloat(edge.paddingBottom) || 0) - PAD;
    const width = menu.offsetWidth, height = menu.offsetHeight;
    const box = from.getBoundingClientRect();
    // The menu keeps to the card's side of the screen; under «···» it ends where they do.
    const right = !point || box.left + box.width / 2 > window.innerWidth / 2;
    const x = right ? box.right - width : box.left;
    let y: number, origin: string;
    let lift: ReturnType<typeof liftCard> | null = null;
    if (point) {
      // The card and its menu must both fit: the card moves up and, if the menu is long, gets smaller.
      lift = liftCard(from, point.x, point.y);
      const scale = between(LIFT_MIN, (bottom - top - height - PAD) / box.height, LIFT_MAX), tall = box.height * scale;
      const cardTop = between(top, box.top, Math.max(top, bottom - tall - PAD - height)), cardLeft = right ? box.left + box.width * (1 - scale) : box.left;
      const ox = point.x - box.left, oy = point.y - box.top;
      const rest = `translate3d(${cardLeft - box.left - ox * (1 - scale)}px, ${cardTop - box.top - oy * (1 - scale)}px, 0) scale(${scale})`;
      lift.copy.getBoundingClientRect(); // it starts from its place in the grid
      lift.copy.style.transform = rest;
      lifted = lift.picture;
      y = cardTop + tall + PAD; origin = "top";
    } else {
      const below = box.bottom + 8 + height <= bottom;
      y = below ? box.bottom + 8 : box.top - 8 - height; origin = below ? "top" : "bottom";
    }
    Object.assign(menu.style, { left: `${between(PAD, x, Math.max(PAD, window.innerWidth - PAD - width))}px`, top: `${between(top, y, Math.max(top, bottom - height))}px`, transformOrigin: `${origin} ${right ? "right" : "left"}` });
    return () => {
      // Still in the air (not taken by a drag): it goes home.
      if (lift && lifted === lift.picture) { lifted = null; lift.picture.end(false); }
      if (still()) return;
      // The veil and the menu leave with their own movement although React has taken them away already.
      const parent = layer.parentNode;
      queueMicrotask(() => {
        if (!parent?.isConnected) return;
        for (const node of [layer, menu]) {
          const ghost = node.cloneNode(true) as HTMLElement;
          ghost.setAttribute("inert", ""); ghost.setAttribute("aria-hidden", "true"); ghost.dataset.leaving = "";
          parent.appendChild(ghost);
          window.setTimeout(() => ghost.remove(), LEAVE_MS);
        }
      });
    };
  }, []);

  return createPortal(<>
    <div ref={veil} className="bg-root bg-hold-veil" onPointerDown={() => { pressed.current = true; }} onClick={() => { if (pressed.current) onClose(); }} />
    <div ref={place} className="bg-root bg-hold-menu" onClick={(event) => event.stopPropagation()}>{children}</div>
  </>, document.body);
}
