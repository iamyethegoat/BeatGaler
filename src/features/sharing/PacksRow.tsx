import { useContextMenu } from "../../design-system/useContextMenu";
// The Quick Packs row above the Gallery, ported from Studio (Visual.tsx `.vx-packs`, approved p22): the owner's live packs
// (on and off; an expired one is gone, D5), each a pile of 64 with its title and the link's state beside the yellow link
// symbol. As in p25/p29 it sits above the header's veil, so the veil never darkens it, and it has its own barrier: with
// the first pixels of scroll it fades out, before it reaches the header's buttons, and stops taking clicks.
import { useEffect, useRef } from "react";
import { Icon, PileCover } from "../../design-system/components";
import { pickCoverIds } from "../../design-system/pileCovers";
import type { PackSummary } from "./sharesApi";
import "./packs.css";

const DAY = 86_400_000;
/** The row is gone after this much scroll (p29's 46px), squared so it goes quickly. */
const FADE_SCROLL = 46;

type PackExpiry = Pick<PackSummary, "createdAt" | "expiresAt">;
/** Round remaining days up, capped by the original term even if the browser clock is behind Cloud. */
function remainingDays({ createdAt, expiresAt }: PackExpiry, now: number): string | null {
  if (!expiresAt) return null;
  const end = Date.parse(expiresAt);
  const remaining = Math.ceil((end - now) / DAY);
  const term = createdAt ? Math.round((end - Date.parse(createdAt)) / DAY) : remaining;
  const count = Math.max(1, Math.min(remaining, term));
  return `${count} day${count === 1 ? "" : "s"}`;
}
/** «Link on · 7 days left», «Link on · never expires» or «Link off». */
const packRowNote = (pack: PackExpiry & Pick<PackSummary, "state">, now = Date.now()) => {
  if (pack.state === "OFF") return "Link off";
  const days = remainingDays(pack, now);
  return `Link on · ${days ? `${days} left` : "never expires"}`;
};
export const packExpiryLine = (pack: PackExpiry, now = Date.now()) => {
  const days = remainingDays(pack, now);
  return days ? `expires in ${days}` : "never expires";
};
/** The pack page's link line: «Link on · expires in 7 days». */
export const packStatusLine = (pack: PackExpiry & { state: string }, now = Date.now()) =>
  `${pack.state === "ON" ? "Link on" : "Link off"} · ${packExpiryLine(pack, now)}`;
/** The pack page's activity line, «12 plays · 3 downloads · 1 save», with only the counters the server sends. */
const count = (n: number | undefined, name: string) => (n === undefined ? [] : [`${n} ${name}${n === 1 ? "" : "s"}`]);
export const packActivityLine = ({ plays, downloads, saves }: Pick<PackSummary, "plays" | "downloads" | "saves">) =>
  [...count(plays, "play"), ...count(downloads, "download"), ...count(saves, "save")].join(" · ");

/** A pack's covers: 3 of its candidates, at random for this page load (the first one on top). */
export const packCoverIds = (pack: { packId: string; coverBeatIds: readonly string[] }) => pickCoverIds(pack.coverBeatIds, pack.packId);
/** The row's piles are 64 px (packs.css). */
const ROW_PILE_PX = 64;
/** A pile of `slot` CSS pixels: the first beat on top, as in Studio. Beats whose cover is still on its way are left out. Each cover is
 *  keyed by its beat, so a cover that arrives later joins the pile without the others' <img> changing picture (and position) under it. */
export const pileOf = (beatIds: readonly string[], coverOf: (beatId: string) => string | null, slot = ROW_PILE_PX) =>
  [...beatIds].reverse().filter((id) => coverOf(id)).map((id) => <PileCover key={id} src={coverOf(id)} slot={slot} />);

export function PacksRow({ packs, coverOf, onOpen, onMenu }: { packs: readonly PackSummary[]; coverOf: (beatId: string) => string | null; onOpen: (packId: string) => void; onMenu: (pack: PackSummary, x: number, y: number) => void }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = row.current;
    const scroller = node?.closest<HTMLElement>("[data-library-scroll]");
    if (!node || !scroller) return;
    const fade = () => {
      const left = Math.max(0, 1 - scroller.scrollTop / FADE_SCROLL);
      node.style.opacity = String(left * left);
      node.style.pointerEvents = left < 0.3 ? "none" : "";
    };
    fade();
    scroller.addEventListener("scroll", fade, { passive: true });
    return () => scroller.removeEventListener("scroll", fade);
  }, []);
  const menu = useContextMenu();
  return (
    <div ref={row} className="bgs-packs" aria-label="Quick Packs">
      <div className="bgs-packs-row">
        {packs.map((pack) => (
          <button type="button" key={pack.packId} data-pack={pack.packId} onClick={() => onOpen(pack.packId)} {...menu((x, y) => onMenu(pack, x, y))}>
            <span className="bg-pile">{pileOf(packCoverIds(pack), coverOf)}</span>
            <span><b>{pack.title}</b><small><Icon name="link" />{packRowNote(pack)}</small></span>
          </button>
        ))}
      </div>
    </div>
  );
}
