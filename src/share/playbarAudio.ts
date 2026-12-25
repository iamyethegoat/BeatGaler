import type { AudioClock } from "../hooks/useAudio";
import { emptyBeat } from "../domain/beat";
import type { Beat } from "../types";
import type { ShareBeat } from "./shareApi";

const CLOCK_EVENTS = ["timeupdate", "durationchange", "loadedmetadata", "seeked", "emptied"] as const;

/** The playbar's clock, read from the audio element (and the player's duration, which knows the whole file while it starts in stages).
 *  The value only changes when the audio element says so (one of CLOCK_EVENTS): React reads `get` several times per render
 *  (useSyncExternalStore) and needs the same answer each time. Reading `currentTime` there instead changed the answer between two
 *  reads while a beat played (Safari's clock moves continuously), and React re-rendered without end (React error #185). */
export function audioClock(audio: HTMLAudioElement, duration: () => number): AudioClock {
  let value = { progress: 0, duration: 0 };
  const read = () => {
    const total = duration();
    const progress = total > 0 ? Math.min(1, audio.currentTime / total) : 0;
    if (progress !== value.progress || total !== value.duration) value = { progress, duration: total };
  };
  const listen = (events: readonly string[], refresh: boolean) => (listener: () => void) => {
    const handler = () => { if (refresh) read(); listener(); };
    // Catch up once when a playbar starts listening (outside render): React checks the value again right after subscribing.
    if (refresh) read();
    for (const type of events) audio.addEventListener(type, handler);
    return () => { for (const type of events) audio.removeEventListener(type, handler); };
  };
  return {
    get: () => value,
    subscribe: listen(CLOCK_EVENTS, true),
    onEnded: listen(["ended"], false),
  };
}

/** The playbar reads only these fields of a beat (name, key, BPM and its cover). */
export function playerBeat(beat: Pick<ShareBeat, "beatId" | "name" | "key" | "bpm" | "color" | "color2">, picture?: string): Beat {
  return {
    ...emptyBeat(beat.beatId, beat.name), key: beat.key ?? "", bpm: beat.bpm ? String(beat.bpm) : "",
    color: beat.color ?? "#1b1b1d", color2: beat.color2 ?? "#232325", image_base64: picture ?? null,
  };
}
