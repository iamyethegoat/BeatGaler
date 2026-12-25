// Folders and Quick Packs: the beat card with a pile of covers.
import type { ReactNode } from "react";
import { useCoverThumb } from "../../lib/coverThumbs";
import { useContextMenu } from "../useContextMenu";
import { Dot, type Visibility } from "./marks";

/** A folder's pile is as wide as a beat card. */
const PILE_CARD_PX = 150;
/** One cover of a pile, at the pile's display size (`slot`: the pile's CSS width); nothing until there is something to show. */
export function PileCover({ src, slot }: { src: string | null | undefined; slot: number }) {
  const url = useCoverThumb(src, slot);
  return url ? <img src={url} alt="" draggable={false} /> : null;
}

export function PileCard({ title, note, covers, tone, onOpen, onContext }: {
  title: string; note: ReactNode; covers: readonly (string | null)[]; tone?: Visibility;
  onOpen?: () => void; onContext?: (x: number, y: number) => void;
}) {
  const menu = useContextMenu();
  return (
    <article className="bg-card" {...menu(onContext && ((x, y) => onContext(x, y)))}>
      <button type="button" className="bg-pile" aria-label={`Open ${title}`} onClick={onOpen}>
        {covers.slice(0, 3).map((cover, index) => <PileCover key={index} src={cover} slot={PILE_CARD_PX} />)}
      </button>
      <div className="bg-card-name">
        {tone && tone !== "private" && <Dot tone={tone} />}
        <span>{title}</span>
      </div>
      <div className="bg-card-sub">{note}</div>
    </article>
  );
}
