import { useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom";
import backwardFillPng from "../assets/player-icons/backward.fill.png";
import ellipsisPng from "../assets/player-icons/ellipsis.png";
import forwardFillPng from "../assets/player-icons/forward.fill.png";
import queuePng from "../assets/player-icons/music.note.list.png";
import pauseFillPng from "../assets/player-icons/pause.fill.png";
import playFillPng from "../assets/player-icons/play.fill.png";
import { Menu } from "../design-system/components";
import { playerMetaLabel, playerToggleTitle } from "../features/components/componentLogic";
import PlaybarMaterial from "../features/playback/playbar/PlaybarMaterial";
import {
  playbarActions, PlaybarSeek, PlaybarSymbol, QueueList, RepeatIcon, ShuffleIcon, type PlaybarAction, type PlayerProps,
} from "./playbarParts";
import { PlaybarVolume } from "./PlaybarVolume";
import { Artwork } from "./ui";
import { usePlaybarLayout } from "./usePlaybarLayout";
import { usePressOutside } from "./usePressOutside";

// The playbar: the approved capsule of Studio's Gallery 2 (glass that refracts the covers behind it) on the real
// playback wiring. It exists only while a beat is loaded; every colour and size lives in player.css.

/** The current beat's actions, opened from "More": the system's menu, anchored over the playbar. */
function ContextMenu({ anchor, actions, onClose }: {
  anchor: { right: number; top: number };
  actions: readonly PlaybarAction[];
  onClose: () => void;
}) {
  useEffect(() => {
    const onAnyClick = () => onClose();
    const onAnyContext = () => onClose();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("beatcard:close-menus", onClose);
    const listen = window.setTimeout(() => window.addEventListener("click", onAnyClick), 10); // not the click that opened it
    window.addEventListener("contextmenu", onAnyContext, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(listen);
      window.removeEventListener("beatcard:close-menus", onClose);
      window.removeEventListener("click", onAnyClick);
      window.removeEventListener("contextmenu", onAnyContext, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // The system's menu: 240px wide, 44px rows, 8px padding. It opens upwards from the button, inside the window.
  const height = 16 + 44 * actions.length;
  const left = Math.max(8, Math.min(anchor.right - 240, window.innerWidth - 248));
  const top = Math.max(8, anchor.top - height - 8);

  return ReactDOM.createPortal(
    <div className="bg-root bg-playbar-menu" style={{ left, top }} onClick={e => e.stopPropagation()}>
      <Menu pop label="Current beat" items={actions} onPick={(id) => { actions.find(action => action.id === id)?.run(); onClose(); }} />
    </div>,
    document.body
  );
}

export default function Player({
  beat,
  playing,
  loading,
  progress,
  clock,
  volume,
  queue,
  currentIndex,
  showQueue,
  canShowQueue,
  shuffleEnabled,
  repeatMode,
  onToggle,
  onSeek,
  onPrev,
  onNext,
  onVolumeChange,
  onToggleShuffle,
  onCycleRepeat,
  onToggleQueue,
  onPlayQueueIndex,
  controlsDisabled = false,
  menuActions,
  onAddBeat,
  onEdit,
  onDelete,
  onAddToQueue,
}: PlayerProps) {
  const [showVolume, setShowVolume] = useState(false);
  const [showEmptyQueueHint, setShowEmptyQueueHint] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const queueButtonRef = useRef<HTMLButtonElement | null>(null);
  const queuePopoverRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState<{ right: number; top: number } | null>(null);

  const isNarrow = usePlaybarLayout(rootRef, scrubberRef);
  const closeVolume = () => setShowVolume(false);
  usePressOutside(showQueue, [queueButtonRef, queuePopoverRef], () => { closeVolume(); onToggleQueue(); });

  useEffect(() => {
    if (!showEmptyQueueHint) return;
    const timer = window.setTimeout(() => setShowEmptyQueueHint(false), 1500);
    return () => window.clearTimeout(timer);
  }, [showEmptyQueueHint]);

  const queueOpen = showQueue && canShowQueue;
  const actions = playbarActions({ beat, menuActions, onEdit, onAddToQueue, onDelete });

  return (
    <div className="bg-root bg-playbar-frame">
      <div ref={rootRef} className="bg-playbar" data-layout={isNarrow ? "narrow" : "wide"}>
        <PlaybarMaterial hostRef={rootRef} />
        <div className="bg-playbar-transport">
          <button type="button" className="bg-playbar-btn" data-tone="mode" aria-pressed={shuffleEnabled} disabled={controlsDisabled}
            onClick={onToggleShuffle} title="Shuffle">
            <ShuffleIcon active={shuffleEnabled} />
          </button>

          <div>
            <button type="button" className="bg-playbar-btn" data-tone="step" disabled={controlsDisabled} onClick={onPrev} title="Previous">
              <PlaybarSymbol src={backwardFillPng} size={23} />
            </button>
            <button type="button" className="bg-playbar-btn" data-tone="toggle" aria-busy={loading || undefined} onClick={onToggle}
              title={playerToggleTitle(playing)}>
              <PlaybarSymbol src={playing ? pauseFillPng : playFillPng} size={26} />
            </button>
            <button type="button" className="bg-playbar-btn" data-tone="step" disabled={controlsDisabled} onClick={onNext} title="Next">
              <PlaybarSymbol src={forwardFillPng} size={23} />
            </button>
          </div>

          <button type="button" className="bg-playbar-btn" data-tone="mode" aria-pressed={repeatMode !== "off"}
            disabled={controlsDisabled} onClick={onCycleRepeat} title="Repeat">
            <RepeatIcon mode={repeatMode} />
          </button>
        </div>

        {/* CENTER: keep the cover's layout slot fixed; scale/move the image together. */}
        <div className="bg-playbar-now">
          <div className={isNarrow ? "bg-playbar-cover-slot is-condensed" : "bg-playbar-cover-slot"}>
            <div><Artwork beat={beat} size={48} /></div>
          </div>
          <div className="bg-playbar-reading">
            {/* Move only the text row up, reserving a readable 11-12px gap to seek. */}
            <div className="bg-playbar-metadata-row">
              <div className={`bg-playbar-text-content${isNarrow ? " is-condensed" : ""}`}>
                <div>{beat.name}</div>
                <div>{playerMetaLabel(beat.key, beat.bpm)}</div>
              </div>
              <button
                type="button"
                className="bg-playbar-btn"
                data-tone="more"
                disabled={actions.length === 0}
                ref={moreButtonRef}
                onClick={(e) => {
                  e.stopPropagation();
                  window.dispatchEvent(new Event("beatcard:close-menus"));
                  const rect = moreButtonRef.current?.getBoundingClientRect();
                  if (!rect) return;
                  setShowVolume(false);
                  if (showQueue) onToggleQueue();
                  setMenu({ right: rect.right, top: rect.top });
                }}
                title="More"
              >
                <PlaybarSymbol src={ellipsisPng} size={18} />
              </button>
            </div>
            <PlaybarSeek barRef={scrubberRef} clock={clock} progress={progress} onSeek={onSeek} />
          </div>
        </div>

        {/* RIGHT: Auxiliary Controls */}
        <div className="bg-playbar-aux">
          {/* The way to add a beat while something plays: green, so it is seen. Only where there is a library to add to. */}
          {onAddBeat && <button type="button" className="bg-playbar-btn" data-tone="add" onClick={onAddBeat} title="Add beat">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          </button>}
          <button
            type="button"
            className="bg-playbar-btn"
            data-tone="mode"
            aria-pressed={queueOpen}
            disabled={controlsDisabled}
            ref={queueButtonRef}
            onClick={() => {
              setShowVolume(false);
              if (!canShowQueue) {
                if (showQueue) onToggleQueue();
                setShowEmptyQueueHint(true);
                return;
              }
              onToggleQueue();
            }}
            title="Queue"
          >
            <PlaybarSymbol src={queuePng} size={18} />
          </button>
          <PlaybarVolume volume={volume} open={showVolume} onOpen={(open) => { if (showQueue) onToggleQueue(); setShowVolume(open); }}
            onClose={closeVolume} onChange={onVolumeChange} />

          {showQueue && (
            <div ref={queuePopoverRef} className="bg-menu bg-playbar-queue">
              <h5>Up Next</h5>
              <QueueList queue={queue} currentIndex={currentIndex} onPlay={onPlayQueueIndex} />
            </div>
          )}

          {showEmptyQueueHint && !showQueue && <div className="bg-playbar-hint">Nothing in queue</div>}
        </div>

        {menu && (
          <ContextMenu
            anchor={menu}
            actions={actions}
            onClose={() => setMenu(null)}
          />
        )}
      </div>
    </div>
  );
}
