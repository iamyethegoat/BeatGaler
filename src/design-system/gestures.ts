// What pressing, holding and carrying share, wherever they happen.

/** Held still this long, it is a hold. */
export const HOLD_MS = 320;
/** Further than this, the press moved: it is a drag or a scroll. */
export const SLOP_PX = 8;

/** How much a list scrolls in one frame while something is carried at height `y`: nothing outside the `zone` px of its top and bottom
 *  edges; inside, `perPx` for each pixel towards the edge, up to `max`. */
export function edgeStep(y: number, { top, bottom }: { top: number; bottom: number }, { zone, perPx, max }: { zone: number; perPx: number; max: number }): number {
  const above = top + zone - y, below = y - (bottom - zone);
  return above > 0 ? -Math.min(max, above * perPx) : below > 0 ? Math.min(max, below * perPx) : 0;
}
