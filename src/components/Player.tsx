import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import ReactDOM from "react-dom";
import type { Beat } from "../types";
import { Artwork } from "./ui";
import shufflePng from "../assets/player-icons/shuffle.png";
import repeatPng from "../assets/player-icons/repeat.png";
import backwardFillPng from "../assets/player-icons/backward.fill.png";
import forwardFillPng from "../assets/player-icons/forward.fill.png";
import ellipsisPng from "../assets/player-icons/ellipsis.png";
import queuePng from "../assets/player-icons/music.note.list.png";
import playFillPng from "../assets/player-icons/play.fill.png";
import pauseFillPng from "../assets/player-icons/pause.fill.png";
import speakerFillPng from "../assets/player-icons/speaker.fill.png";
import speakerSlashFillPng from "../assets/player-icons/speaker.slash.fill.png";
import speaker1FillPng from "../assets/player-icons/speaker.1.fill.png";
import speaker2FillPng from "../assets/player-icons/speaker.2.fill.png";
import speaker3FillPng from "../assets/player-icons/speaker.3.fill.png";
import { playerMetaLabel, playerToggleTitle } from "../features/components/componentLogic";
import { Menu, type MenuItem } from "../design-system/components";
import PlaybarMaterial from "../features/playback/playbar/PlaybarMaterial";
import type { AudioClock } from "../hooks/useAudio";

import "../design-system/tokens.css";
import "../design-system/system.css";
import "./player.css";

// The playbar: the approved capsule of Studio's Gallery 2 (glass that refracts the covers behind it) on the real
// playback wiring. It exists only while a beat is loaded; every colour and size lives in player.css.

type PlaybarAction = Extract<MenuItem, { kind?: "item" }> & { run: () => void };

export interface PlayerProps {
  beat: Beat;
  playing: boolean;
  /** Asked for and not sounding yet: the toggle breathes until it does. */ loading?: boolean;
  /** Fixed position (0–1). With `clock` instead, the seek bar follows the audio engine and only it re-renders while the song advances. */
  progress?: number;
  clock?: AudioClock;
  volume: number;
  queue: Beat[];
  currentIndex: number;
  showQueue: boolean;
  canShowQueue: boolean;
  shuffleEnabled: boolean;
  repeatMode: "off" | "all" | "one";
  onToggle: () => void;
  onSeek: (ratio: number) => void;
  onPrev: () => void;
  onNext: () => void;
  onVolumeChange: (volume: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleQueue: () => void;
  onPlayQueueIndex: (index: number) => void;
  /** Off for a single beat: shuffle, previous, next, repeat and the queue. The menu, the volume and play stay. */
  controlsDisabled?: boolean;
  menuActions?: readonly PlaybarAction[];
  onAddBeat?: () => void;
  onEdit?: (beat: Beat) => void;
  onDelete?: (beat: Beat) => void;
  onAddToQueue?: (beat: Beat) => void;
}

/** The current beat's actions, opened from "More": the system's menu, anchored over the playbar. */
function ContextMenu({ anchor, actions, onClose }: {
  anchor: { right: number; top: number };
  actions: readonly PlaybarAction[];
  onClose: () => void;
}) {
  React.useEffect(() => {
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

/** The current beat's actions under "More": the ones its owner passes, or edit, queue and remove. */
export function playbarActions({ beat, menuActions, onEdit, onAddToQueue, onDelete }: Pick<PlayerProps, "beat" | "menuActions" | "onEdit" | "onAddToQueue" | "onDelete">): readonly PlaybarAction[] {
  return menuActions ?? [
    { id: "edit", label: "Edit", icon: "edit", run: () => onEdit?.(beat) },
    ...(onAddToQueue ? [{ id: "queue", label: "Add to queue", icon: "plus", run: () => onAddToQueue(beat) } as const] : []),
    { id: "remove", label: "Remove from library", icon: "trash", danger: true, run: () => onDelete?.(beat) },
  ];
}

/** A symbol of the playbar: the PNG is only a shape, coloured by the bar (white on dark glass, ink on light). */
export function PlaybarSymbol({ src, size = 20 }: { src: string; size?: number }) {
  return <img className="bg-playbar-symbol" aria-hidden src={src} alt="" width={size} height={size} draggable={false} />;
}

export function ShuffleIcon({ active }: { active: boolean }) {
  return (
    <span className="bg-playbar-mode">
      <PlaybarSymbol src={shufflePng} />
      {active && <i />}
    </span>
  );
}

export function RepeatIcon({ mode }: { mode: "off" | "all" | "one" }) {
  return (
    <span className="bg-playbar-mode">
      <PlaybarSymbol src={repeatPng} />
      {mode === "one" && <b>1</b>}
      {mode !== "off" && <i />}
    </span>
  );
}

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

const NO_CLOCK = () => () => {};

/** The seek bar: the only part of the playbar that follows the song (~4 times a second) and the pointer while dragging. */
export function PlaybarSeek({ barRef, clock, progress = 0, onSeek }: {
  barRef: React.MutableRefObject<HTMLDivElement | null>; clock?: AudioClock; progress?: number; onSeek: (ratio: number) => void;
}) {
  const position = useSyncExternalStore(clock?.subscribe ?? NO_CLOCK, () => clock?.get().progress ?? progress);
  const [isDraggingProgress, setIsDraggingProgress] = useState(false);
  const [dragProgress, setDragProgress] = useState(0);
  const activePointerIdRef = useRef<number | null>(null);
  const stopProgressDragRef = useRef<(() => void) | null>(null);
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;

  const computeSeekRatio = (clientX: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return null;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  useEffect(() => {
    return () => stopProgressDragRef.current?.();
  }, []);

  const startProgressDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
    const ratio = computeSeekRatio(e.clientX);
    if (ratio === null) return;
    const bar = e.currentTarget;
    const pointerId = e.pointerId;
    activePointerIdRef.current = pointerId;
    setDragProgress(ratio);
    setIsDraggingProgress(true);
    onSeekRef.current(ratio);

    const stop = () => {
      if (activePointerIdRef.current !== pointerId) return;
      activePointerIdRef.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      bar.removeEventListener("lostpointercapture", cancel);
      if (bar.hasPointerCapture?.(pointerId)) bar.releasePointerCapture(pointerId);
      stopProgressDragRef.current = null;
      setIsDraggingProgress(false);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      if (event.pointerType === "mouse" && event.buttons === 0) { stop(); return; }
      const next = computeSeekRatio(event.clientX);
      if (next === null) return;
      setDragProgress(next);
      onSeekRef.current(next);
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      const next = computeSeekRatio(event.clientX);
      if (next !== null) onSeekRef.current(next);
      stop();
    };
    const cancel = () => stop();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    bar.addEventListener("lostpointercapture", cancel);
    stopProgressDragRef.current = stop;
    bar.setPointerCapture?.(pointerId);
  };

  const shownProgress = `${Math.max(0, Math.min(1, isDraggingProgress ? dragProgress : position)) * 100}%`;
  return (
    <div
      ref={barRef}
      data-testid="player-scrubber"
      className="bg-playbar-seek"
      data-dragging={isDraggingProgress ? "" : undefined}
      onPointerDown={startProgressDrag}
    >
      <div>
        <div style={{ width: shownProgress }} />
        <i style={{ left: shownProgress }} />
      </div>
    </div>
  );
}

/** The beats that play next, one row each. */
export function QueueList({ queue, currentIndex, onPlay }: { queue: Beat[]; currentIndex: number; onPlay: (index: number) => void }) {
  return queue.map((item, idx) => (
    <button type="button" key={item.id} aria-current={idx === currentIndex ? "true" : undefined} onClick={() => onPlay(idx)}>
      <Artwork beat={item} size={32} />
      <span>
        <b>{item.name}</b>
        <small>{item.bpm}{item.bpm && item.key ? " • " : ""}{item.key}</small>
      </span>
    </button>
  ));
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
  const [viewportWidth, setViewportWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1100);
  // FLIP only at the mode boundary: no trailing animations during live resizing.
  const measuredWidthRef = useRef<number | null>(null);
  const seekFromRef = useRef<{ left: number; top: number; width: number } | null>(null);
  const seekAnimationRef = useRef<Animation | null>(null);
  const [showVolume, setShowVolume] = useState(false);
  const [showEmptyQueueHint, setShowEmptyQueueHint] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const queueButtonRef = useRef<HTMLButtonElement | null>(null);
  const queuePopoverRef = useRef<HTMLDivElement | null>(null);
  const volumeButtonRef = useRef<HTMLButtonElement | null>(null);
  const volumePopoverRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState<{ right: number; top: number } | null>(null);

  useLayoutEffect(() => {
    // Measure the dock itself: it has two layouts, wide and narrow (760px and under).
    const host = rootRef.current?.parentElement;
    const update = () => {
      const width = host?.getBoundingClientRect().width ?? window.innerWidth;
      const before = measuredWidthRef.current;
      if (before !== null && (before <= 760) !== (width <= 760)) {
        // Snapshot the visible bar before the breakpoint reflow, including interruptions.
        const rect = scrubberRef.current?.getBoundingClientRect();
        seekFromRef.current = rect ? { left: rect.left, top: rect.top, width: rect.width } : null;
        seekAnimationRef.current?.cancel();
        seekAnimationRef.current = null;
      }
      measuredWidthRef.current = width;
      // Only rerender when a visual breakpoint changes. CSS handles every in-between pixel.
      setViewportWidth(previous => (previous <= 760) === (width <= 760) ? previous : width);
    };
    update();
    if (host && typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(update);
      observer.observe(host);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const narrowSeekLayout = viewportWidth <= 760;
  useLayoutEffect(() => {
    const from = seekFromRef.current;
    seekFromRef.current = null;
    const seek = scrubberRef.current;
    if (!seek || !from || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const to = seek.getBoundingClientRect();
    if (!to.width || !from.width) return;
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    const scaleX = from.width / to.width;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(scaleX - 1) < 0.005) return;
    // FLIP: only transform, while the real left/right geometry already matches the canvas.
    seekAnimationRef.current = seek.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0) scaleX(${scaleX})` },
        { transform: "translate3d(0, 0, 0) scaleX(1)" },
      ],
      { duration: 180, easing: getComputedStyle(seek).getPropertyValue("--playbar-ease").trim() || "ease-out" },
    );
  }, [narrowSeekLayout]);

  useEffect(() => () => seekAnimationRef.current?.cancel(), []);

  useEffect(() => {
    const onDocMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;

      if (
        showQueue &&
        !queuePopoverRef.current?.contains(target) &&
        !queueButtonRef.current?.contains(target)
      ) {
        setShowVolume(false);
        onToggleQueue();
      }

      if (
        showVolume &&
        !volumePopoverRef.current?.contains(target) &&
        !volumeButtonRef.current?.contains(target)
      ) {
        setShowVolume(false);
      }
    };

    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [showQueue, showVolume, onToggleQueue]);

  useEffect(() => {
    if (!showEmptyQueueHint) return;
    const timer = window.setTimeout(() => setShowEmptyQueueHint(false), 1500);
    return () => window.clearTimeout(timer);
  }, [showEmptyQueueHint]);

  // Exactly two layouts: wide / narrow. No changes to controls, typography,
  // padding or volume geometry as the window gets smaller.
  const isNarrow = narrowSeekLayout;
  const queueOpen = showQueue && canShowQueue;
  const actions = playbarActions({ beat, menuActions, onEdit, onAddToQueue, onDelete });

  return (
    <div className="bg-root bg-playbar-frame">
    <div ref={rootRef} className="bg-playbar" data-layout={isNarrow ? "narrow" : "wide"}>
      <PlaybarMaterial hostRef={rootRef} />
      <div className="bg-playbar-transport">
        <button type="button" className="bg-playbar-btn" data-tone="mode" aria-pressed={shuffleEnabled} disabled={controlsDisabled} onClick={onToggleShuffle} title="Shuffle">
          <ShuffleIcon active={shuffleEnabled} />
        </button>

        <div>
          <button type="button" className="bg-playbar-btn" data-tone="step" disabled={controlsDisabled} onClick={onPrev} title="Previous">
            <PlaybarSymbol src={backwardFillPng} size={23} />
          </button>
          <button type="button" className="bg-playbar-btn" data-tone="toggle" aria-busy={loading || undefined} onClick={onToggle} title={playerToggleTitle(playing)}>
            <PlaybarSymbol src={playing ? pauseFillPng : playFillPng} size={26} />
          </button>
          <button type="button" className="bg-playbar-btn" data-tone="step" disabled={controlsDisabled} onClick={onNext} title="Next">
            <PlaybarSymbol src={forwardFillPng} size={23} />
          </button>
        </div>

        <button type="button" className="bg-playbar-btn" data-tone="mode" aria-pressed={repeatMode !== "off"} disabled={controlsDisabled} onClick={onCycleRepeat} title="Repeat">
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
        <div className="bg-playbar-volume">
          <button
            type="button"
            ref={volumeButtonRef}
            className="bg-playbar-volume-button"
            aria-expanded={showVolume}
            onClick={() => {
              if (showQueue) onToggleQueue();
              setShowVolume((v) => !v);
            }}
            title="Volume"
          >
            <span aria-hidden />
            <VolumeIcon volume={volume} />
          </button>

          {/* Always mounted: its glass is built once with the bar, so opening it shows the finished glass (it is only hidden while closed). */}
          <div ref={volumePopoverRef} className="bg-playbar-volume-popover" data-closed={showVolume ? undefined : ""} style={{ "--playbar-volume": volume } as React.CSSProperties}>
              <PlaybarMaterial hostRef={volumePopoverRef} />
              {/* Custom vertical slider: track, fill, thumb, and the real (invisible) range input over them. */}
              <div className="bg-playbar-volume-slider">
                <i /><i /><i />
                <input type="range" aria-label="Volume level" min={0} max={1} step={0.01} value={volume}
                  onChange={(e) => onVolumeChange(Number(e.target.value))} />
              </div>
            </div>
        </div>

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
