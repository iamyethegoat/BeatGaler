import type { AudioClock } from "../hooks/useAudio";
import type { Beat } from "../types";
import type { ShareBeat } from "./shareApi";

const CLOCK_EVENTS = ["timeupdate", "durationchange", "loadedmetadata", "seeked", "emptied"] as const;

/** The playbar's clock, read from the audio element (and the player's duration, which knows the whole file while it starts in stages). */
export function audioClock(audio: HTMLAudioElement, duration: () => number): AudioClock {
  let value = { progress: 0, duration: 0 };
  const listen = (events: readonly string[]) => (listener: () => void) => {
    for (const type of events) audio.addEventListener(type, listener);
    return () => { for (const type of events) audio.removeEventListener(type, listener); };
  };
  return {
    get() {
      const total = duration();
      const progress = total > 0 ? Math.min(1, audio.currentTime / total) : 0;
      if (progress !== value.progress || total !== value.duration) value = { progress, duration: total };
      return value;
    },
    subscribe: listen(CLOCK_EVENTS),
    onEnded: listen(["ended"]),
  };
}

/** The playbar reads only these fields of a beat (name, key, BPM and its cover). */
export function playerBeat(beat: Pick<ShareBeat, "beatId" | "name" | "key" | "bpm" | "color" | "color2">, picture?: string): Beat {
  return { id: beat.beatId, name: beat.name, key: beat.key ?? "", bpm: beat.bpm ? String(beat.bpm) : "", color: beat.color ?? "#1b1b1d", color2: beat.color2 ?? "#232325", image_base64: picture } as Beat;
}
