import { Button, Chip, GlassObject, Overlay } from "../../design-system/components";
import type { PublicBeat } from "./publicProfileApi";

export interface VisitorActions {
  signedIn: boolean;
  canDownload?: (beat: PublicBeat) => boolean;
  onDownload?: (beat: PublicBeat) => Promise<void>;
  canSaveCopy?: (beat: PublicBeat) => boolean;
  onSaveCopy?: (beat: PublicBeat) => Promise<void>;
  onPlay?: (beat: PublicBeat) => void;
  onReport?: (beat: PublicBeat) => void;
}

export function visitorSaveAction(actions: VisitorActions, beat: PublicBeat, isOwner: boolean) {
  const { signedIn, onSaveCopy, canSaveCopy } = actions;
  if (isOwner || !signedIn || !onSaveCopy || !canSaveCopy?.(beat)) return undefined;
  return () => onSaveCopy(beat);
}

export function VisitorBeatObject({ beat, cover, onClose, onPlay, onDownload, onSaveCopy, onReport, notice, saving }: {
  beat: PublicBeat; cover?: string; notice?: string; saving?: boolean; onClose: () => void; onPlay?: () => void; onDownload?: () => void; onSaveCopy?: () => Promise<void>; onReport?: () => void;
}) {
  return <Overlay onClose={onClose}>
    <GlassObject size="large" labelledBy="public-beat-heading" tint={cover} onClose={onClose} style={{ width: 860 }}>
      <div className="vx-beat">
        <div>
          {cover && <img className="vx-beat-cover" src={cover} alt="" />}
          <div className="vx-acts">
            <Button size={36} variant="primary" icon="play" disabled={!onPlay} onClick={onPlay}>Play</Button>
            {onDownload && <Button size={36} icon="download" label="Download" onClick={onDownload} />}
            {onSaveCopy && <Button size={36} disabled={saving} onClick={onSaveCopy}>Save a copy</Button>}
            {onReport && <Button size={36} onClick={onReport}>Report</Button>}
          </div>
        </div>
        <div>
          {notice && <p role="status">{notice}</p>}
          <h2 id="public-beat-heading">{beat.name}</h2>
          <div className="vx-by">{beat.owner.handle}</div>
          <div className="vx-facts">
            {beat.bpm !== null && <div><small>BPM</small><b>{beat.bpm}</b></div>}
            {beat.key && <div><small>Key</small><b>{beat.key}</b></div>}
          </div>
          <div className="vx-chips">{beat.tags.map(tag => <Chip key={tag}>{tag.toLowerCase()}</Chip>)}</div>
        </div>
      </div>
    </GlassObject>
  </Overlay>;
}
