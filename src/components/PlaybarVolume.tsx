// The volume of the playbar: its button and the vertical slider that opens over it.
import { useRef, type CSSProperties } from "react";
import speaker1FillPng from "../assets/player-icons/speaker.1.fill.png";
import speaker2FillPng from "../assets/player-icons/speaker.2.fill.png";
import speaker3FillPng from "../assets/player-icons/speaker.3.fill.png";
import speakerFillPng from "../assets/player-icons/speaker.fill.png";
import speakerSlashFillPng from "../assets/player-icons/speaker.slash.fill.png";
import { useDismiss } from "../design-system/useDismiss";
import PlaybarMaterial from "../features/playback/playbar/PlaybarMaterial";

// 5-step order: slash -> fill -> fill1 -> fill2 -> fill3
const VOLUME_SYMBOLS = [speakerSlashFillPng, speakerFillPng, speaker1FillPng, speaker2FillPng, speaker3FillPng];

function VolumeIcon({ volume }: { volume: number }) {
  const v = Math.max(0, Math.min(1, volume));
  // 0% => slash; >0% to 24% => fill; 25% to 66.666% => fill1; 66.666% to 99.99% => fill2; 100% => fill3
  const target = v <= 0 ? 0 : v >= 1 ? 4 : v < 0.25 ? 1 : v < 2 / 3 ? 2 : 3;
  // Keep every PNG mounted: changing volume must not replace the visible img
  // or start a new image decode during the slider gesture.
  return (
    <span className="bg-playbar-volume-icon" aria-hidden="true" data-silent={v <= 0.01 ? "" : undefined}>
      {VOLUME_SYMBOLS.map((symbol, index) => (
        <img key={symbol} aria-hidden src={symbol} loading="eager" decoding="sync" draggable={false} alt=""
          data-shown={index === target ? "" : undefined} />
      ))}
    </span>
  );
}

export function PlaybarVolume({ volume, open, onOpen, onClose, onChange }: {
  volume: number; open: boolean; /** The button was pressed. */ onOpen: (open: boolean) => void; /** A press anywhere else. */ onClose: () => void;
  onChange: (volume: number) => void;
}) {
  const button = useRef<HTMLButtonElement | null>(null);
  const popover = useRef<HTMLDivElement | null>(null);
  useDismiss(open, onClose, { inside: () => [button.current, popover.current], escape: false });
  return (
    <div className="bg-playbar-volume">
      <button type="button" ref={button} className="bg-playbar-volume-button" aria-expanded={open} onClick={() => onOpen(!open)} title="Volume">
        <span aria-hidden />
        <VolumeIcon volume={volume} />
      </button>
      {/* Always mounted: its glass is built once with the bar, so opening it shows the finished glass (it is only hidden while closed). */}
      <div ref={popover} className="bg-playbar-volume-popover" data-closed={open ? undefined : ""}
        style={{ "--playbar-volume": volume } as CSSProperties}>
        <PlaybarMaterial hostRef={popover} />
        {/* Track, fill, thumb, and the real (invisible) range input over them. */}
        <div className="bg-playbar-volume-slider">
          <i /><i /><i />
          <input type="range" aria-label="Volume level" min={0} max={1} step={0.01} value={volume}
            onChange={(event) => onChange(Number(event.target.value))} />
        </div>
      </div>
    </div>
  );
}
