import type { CSSProperties } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Button, Chip, GlassObject } from "../../design-system/components";
import type { PublicBeat } from "./publicProfileApi";
import { BuyBeat, useForSale } from "../store/buy/BeatStore";

export interface VisitorActions {
  signedIn: boolean;
  onDownload?: (beat: PublicBeat) => Promise<void>;
  onSaveCopy?: (beat: PublicBeat) => Promise<void>;
  onPlay?: (beat: PublicBeat) => void;
  onReport?: (beat: PublicBeat) => void;
}

export function visitorSaveAction(actions: VisitorActions, beat: PublicBeat, isOwner: boolean) {
  const { signedIn, onSaveCopy } = actions;
  if (isOwner || !signedIn || !onSaveCopy) return undefined;
  return () => onSaveCopy(beat);
}

export function VisitorBeatObject({ beat, cover, backdrop, loading, tagColors, onClose, onEdit, onPlay, onDownload, onSaveCopy, onReport, saving }: {
  beat: PublicBeat; cover?: string; /** Behind the cover while it is on its way (coverBackdrop). */ backdrop?: CSSProperties; /** Asked for and not sounding yet. */ loading?: boolean; /** By normalised name. */ tagColors: Readonly<Record<string, string>>; /** The owner's own beat, opened by its link. */ onEdit?: () => void; saving?: boolean; onClose: () => void; onPlay?: () => void; onDownload?: () => void; onSaveCopy?: () => Promise<void>; onReport?: () => void;
}) {
  const forSale = useForSale(beat.beatId);
  return <ObjectLayer kind="beat" onClose={onClose}>
    <GlassObject size="large" labelledBy="public-beat-heading" tint={cover} onClose={onClose}>
      <div className="bgo-beat">
        <div className="bgo-beat-left">
          <div className="bgo-beat-cover" style={backdrop}>{cover && <img src={cover} alt="" />}</div>
          <div className="bgo-acts">
            <Button size={36} variant={forSale ? undefined : "primary"} icon="play" disabled={!onPlay} aria-busy={loading || undefined} onClick={onPlay}>Play</Button>
            {onEdit && <Button size={36} icon="edit" onClick={onEdit}>Edit</Button>}
            {onDownload && <Button size={36} icon="download" label="Download" onClick={onDownload} />}
            {onSaveCopy && <Button size={36} disabled={saving} onClick={onSaveCopy}>Save a copy</Button>}
            {onReport && <Button size={36} onClick={onReport}>Report</Button>}
          </div>
        </div>
        <div className="bgo-beat-right">
          <h2 id="public-beat-heading">{beat.name}</h2>
          <div className="bgo-by">{beat.owner.handle}</div>
          <BuyBeat beat={beat} />
          <div className="bgo-facts"><div><small>BPM</small><b>{beat.bpm ?? "—"}</b></div><div><small>Key</small><b>{beat.key || "—"}</b></div></div>
          <div className="bgo-chips">{beat.tags.length ? beat.tags.map(tag => <Chip key={tag} color={tagColors[tag.trim().toLowerCase()]}>{tag.toLowerCase()}</Chip>) : <small>No tags</small>}</div>
        </div>
      </div>
    </GlassObject>
  </ObjectLayer>;
}
