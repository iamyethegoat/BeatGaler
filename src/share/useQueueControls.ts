// Shuffle, repeat, previous, next and the queue of a list played by sharePlayer: what the playbar needs to go through it. With one beat
// (or none) there is nothing to go through and those controls are off.
import { useEffect, useMemo, useState } from "react";
import type { PlayerProps } from "../components/playbarParts";
import type { SharePlayer } from "./sharePlayer";

type Controls = Pick<PlayerProps, "queue" | "currentIndex" | "showQueue" | "canShowQueue" | "controlsDisabled" | "shuffleEnabled" | "repeatMode"
  | "onPrev" | "onNext" | "onToggleShuffle" | "onCycleRepeat" | "onToggleQueue" | "onPlayQueueIndex">;

/** `beats`: the whole list, in the player's own order; `index`: the one that sounds. */
export function useQueueControls(player: SharePlayer | null | undefined, beats: PlayerProps["queue"], index: number): Controls {
  const [order, setOrder] = useState<number[] | null>(null);
  const [repeat, setRepeat] = useState<Controls["repeatMode"]>("off");
  const [showQueue, setShowQueue] = useState(false);
  const several = beats.length > 1;

  function reorder(next: number[] | null) { player?.setOrder(next); setOrder(next); }
  // Beats that arrive with the list already shuffled (its next page) go after the rest.
  useEffect(() => {
    if (order && order.length < beats.length) reorder([...order, ...beats.map((_, at) => at).slice(order.length)]);
  });
  function toggleShuffle() {
    if (order) { reorder(null); return; }
    const other = beats.flatMap((_, at) => at === index ? [] : [at]);
    for (let at = other.length - 1; at > 0; at--) {
      const pick = Math.floor(Math.random() * (at + 1));
      [other[at], other[pick]] = [other[pick], other[at]];
    }
    reorder([index, ...other]);
  }
  function cycleRepeat() {
    const mode = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
    player?.setRepeat(mode);
    setRepeat(mode);
  }
  const queue = useMemo(() => order ? order.map((at) => beats[at]) : beats, [beats, order]);
  return {
    queue, currentIndex: order?.indexOf(index) ?? index, showQueue, canShowQueue: several, controlsDisabled: !several, shuffleEnabled: order !== null, repeatMode: repeat,
    onPrev: () => player?.prev(), onNext: () => player?.next(), onToggleShuffle: toggleShuffle, onCycleRepeat: cycleRepeat,
    onToggleQueue: () => setShowQueue((open) => !open), onPlayQueueIndex: (at) => player?.play(order?.[at] ?? at),
  };
}
