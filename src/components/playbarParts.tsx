// The playbar's pieces that both players draw (the capsule of the computer, Player, and features/phone/PhonePlayer): what they are given,
// the symbols, the seek bar and the queue.
import { useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import repeatPng from "../assets/player-icons/repeat.png";
import shufflePng from "../assets/player-icons/shuffle.png";
import type { MenuItem } from "../design-system/components";
import type { AudioClock } from "../hooks/useAudio";
import type { Beat } from "../types";
import { Artwork } from "./ui";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "./player.css";

export type PlaybarAction = Extract<MenuItem, { kind?: "item" }> & { run: () => void };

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

/** The current beat's actions under "More": the ones its owner passes, or edit, queue and remove. */
export function playbarActions({ beat, menuActions, onEdit, onAddToQueue, onDelete }:
  Pick<PlayerProps, "beat" | "menuActions" | "onEdit" | "onAddToQueue" | "onDelete">): readonly PlaybarAction[] {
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

const NO_CLOCK = () => () => {};

/** The seek bar: the only part of the playbar that follows the song (~4 times a second) and the pointer while dragging. */
export function PlaybarSeek({ barRef, clock, progress = 0, onSeek }: {
  barRef: MutableRefObject<HTMLDivElement | null>; clock?: AudioClock; progress?: number; onSeek: (ratio: number) => void;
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

  const startProgressDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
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
