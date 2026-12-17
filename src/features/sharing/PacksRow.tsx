// The Quick Packs row above the Gallery, ported from Studio (Visual.tsx `.vx-packs`, approved p22): the owner's live packs
// (on and off; an expired one is gone, D5), each a pile of 64 with its title and the link's state beside the yellow link
// symbol. As in p25/p29 it sits above the header's veil, so the veil never darkens it, and it has its own barrier: with
// the first pixels of scroll it fades out, before it reaches the header's buttons, and stops taking clicks.
import { useEffect, useRef } from "react";
import { Icon } from "../../design-system/components";
import type { PackSummary } from "./sharesApi";
import "./packs.css";

const DAY = 86_400_000;
/** The row is gone after this much scroll (p29's 46px), squared so it goes quickly. */
const FADE_SCROLL = 46;

/** Whole days until the link ends, rounded up: a link that ends later today still has 1 day. */
const daysLeft = (expiresAt: string, now: number) => Math.max(1, Math.ceil((Date.parse(expiresAt) - now) / DAY));
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
/** «Link on · 7 days left», «Link on · never expires» or «Link off». */
export const packRowNote = ({ state, expiresAt }: Pick<PackSummary, "state" | "expiresAt">, now = Date.now()) =>
  state === "OFF" ? "Link off" : `Link on · ${expiresAt ? `${days(daysLeft(expiresAt, now))} left` : "never expires"}`;
/** The pack page's link line: «Link on · expires in 7 days». */
export const packStatusLine = ({ state, expiresAt }: Pick<PackSummary, "expiresAt"> & { state: string }, now = Date.now()) =>
  `${state === "ON" ? "Link on" : "Link off"} · ${expiresAt ? `expires in ${days(daysLeft(expiresAt, now))}` : "never expires"}`;
/** The pack page's activity line, «12 plays · 3 downloads · 1 save», with only the counters the server sends. */
const count = (n: number | undefined, name: string) => (n === undefined ? [] : [`${n} ${name}${n === 1 ? "" : "s"}`]);
export const packActivityLine = ({ plays, downloads, saves }: Pick<PackSummary, "plays" | "downloads" | "saves">) =>
  [...count(plays, "play"), ...count(downloads, "download"), ...count(saves, "save")].join(" · ");

/** A pack's pile: its first beat on top, as in Studio. Beats without a cover yet are left out. */
export const pileOf = (beatIds: readonly string[], coverOf: (beatId: string) => string | null) =>
  [...beatIds].reverse().map((id) => coverOf(id)).filter((cover): cover is string => Boolean(cover))
    .map((cover, index) => <img key={index} src={cover} alt="" draggable={false} />);

export function PacksRow({ packs, coverOf, onOpen }: { packs: readonly PackSummary[]; coverOf: (beatId: string) => string | null; onOpen: (packId: string) => void }) {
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
  return (
    <div ref={row} className="bgs-packs" aria-label="Quick Packs">
      <div className="bgs-packs-row">
        {packs.map((pack) => (
          <button type="button" key={pack.packId} data-pack={pack.packId} onClick={() => onOpen(pack.packId)}>
            <span className="bg-pile">{pileOf(pack.coverBeatIds, coverOf)}</span>
            <span><b>{pack.title}</b><small><Icon name="link" />{packRowNote(pack)}</small></span>
          </button>
        ))}
      </div>
    </div>
  );
}
