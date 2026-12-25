import { useRef, useState, useEffect, useCallback } from "react";
import { playTrace } from "../features/playback/playTrace";
import { WEB_TRANSPORT_INVALIDATED_EVENT } from "../features/cloud/webTransportEvents";
import { markSoundStarted } from "../features/playback/firstSound";
import { mp3MediaSource } from "../features/library/catalog/catalogStreamSource";

interface AudioState {
  playingId: string | null;
  isPlaying: boolean;
  volume: number;
}

/** Reloj del motor: posición de la canción (cambia ~4 veces por segundo) y su final, fuera del estado de React para que solo los lea quien
 *  los usa (la barra de progreso; la sesión, al terminar la canción). */
interface AudioClockValue { progress: number; duration: number }
export interface AudioClock {
  get(): AudioClockValue;
  subscribe(listener: () => void): () => void;
  /** Cada final de canción (evento `ended` del audio). */
  onEnded(listener: () => void): () => void;
}
function createAudioClock(): AudioClock & { set(progress: number, duration: number): void; end(): void } {
  let value: AudioClockValue = { progress: 0, duration: 0 };
  const listeners = new Set<() => void>();
  const endings = new Set<() => void>();
  const listen = (set: Set<() => void>) => (listener: () => void) => { set.add(listener); return () => { set.delete(listener); }; };
  return {
    get: () => value,
    subscribe: listen(listeners),
    onEnded: listen(endings),
    set(progress, duration) {
      if (progress === value.progress && duration === value.duration) return;
      value = { progress, duration };
      for (const listener of listeners) listener();
    },
    end() { for (const listener of endings) listener(); },
  };
}

export function useAudio(onUnavailable?: () => void) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const sourceUrlsRef = useRef<string[]>([]);
  const sourceIndexRef = useRef(0);
  const currentBeatIdRef = useRef<string | null>(null);
  const errorNotifiedRef = useRef(false);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const [state, setState] = useState<AudioState>({ playingId: null, isPlaying: false, volume: 0.75 });
  const [clock] = useState(createAudioClock);

  const getAudio = useCallback(() => {
    if (!audioRef.current) {
      const audio = audioRef.current = new Audio(); audio.volume = 0.75;
      if (mp3MediaSource()?.managed) audio.disableRemotePlayback = true; // iPhone: sin esto Safari no abre ManagedMediaSource (streaming de MP3)
    }
    return audioRef.current;
  }, []);
  const isAudioPaused = useCallback(() => audioRef.current?.paused ?? true, []);
  // Leaving the screen ends the playback: an audio element that is playing keeps playing with nobody holding it.
  useEffect(() => () => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause(); audio.removeAttribute("src"); audio.load();
    audioRef.current = null;
  }, []);

  /** Stops the sound and lets go of its source: nothing is playing from here on. */
  const unload = useCallback(() => {
    const audio = getAudio();
    audio.pause(); audio.removeAttribute("src"); audio.load();
    sourceUrlsRef.current = [];
    sourceIndexRef.current = 0;
    clock.set(0, 0);
    setState(s => ({ ...s, playingId: null, isPlaying: false }));
  }, [getAudio, clock]);
  const releaseFile = useCallback(() => {
    unload();
    currentBeatIdRef.current = null;
    errorNotifiedRef.current = false;
  }, [unload]);

  useEffect(() => {
    const audio = getAudio();
    const trace = (stage: string, detail = {}) => playTrace(stage, { beat_id: currentBeatIdRef.current, ready_state: audio.readyState, ...detail });
    const setPlaying = (isPlaying: boolean) => setState(s => (s.isPlaying === isPlaying ? s : { ...s, isPlaying }));
    const failCurrentSource = () => {
      const nextIndex = sourceIndexRef.current + 1;
      if (nextIndex < sourceUrlsRef.current.length) {
        sourceIndexRef.current = nextIndex;
        audio.src = sourceUrlsRef.current[nextIndex]; audio.load(); audio.play().catch(console.error);
        return;
      }
      console.error("Audio playback failed for all available sources.", sourceUrlsRef.current);
      unload();
      if (!errorNotifiedRef.current) {
        errorNotifiedRef.current = true;
        if (currentBeatIdRef.current) onUnavailableRef.current?.();
      }
    };
    const syncClock = () => {
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      clock.set(duration ? Math.max(0, Math.min(1, audio.currentTime / duration)) : 0, duration);
    };
    const onEnded = () => { clock.set(0, clock.get().duration); setPlaying(false); clock.end(); };
    const onPlay = () => { trace("AUDIO_EVENT_PLAY"); setPlaying(true); };
    const onPlaying = () => {
      const beatId = currentBeatIdRef.current;
      trace("AUDIO_EVENT_PLAYING", { current_time: audio.currentTime });
      setPlaying(true);
      if (!beatId) return;
      window.dispatchEvent(new CustomEvent("beatgaler:audio-playing", { detail: { beatId } }));
      markSoundStarted();
    };
    const onWaiting = () => trace("AUDIO_EVENT_WAITING", { current_time: audio.currentTime });
    const onCanPlay = () => trace("AUDIO_EVENT_CANPLAY");
    const onPause = () => setPlaying(false);
    const onError = () => {
      trace("AUDIO_EVENT_ERROR", { media_error: audio.error?.code || null });
      const failedBeatId = currentBeatIdRef.current;
      const failedSources = sourceUrlsRef.current;
      queueMicrotask(() => {
        if (failedBeatId !== currentBeatIdRef.current || failedSources !== sourceUrlsRef.current) return;
        failCurrentSource();
      });
    };
    const onTransportInvalidated = () => { trace("AUDIO_SESSION_INVALIDATED"); releaseFile(); };
    const events: readonly (readonly [string, () => void])[] = [
      ["timeupdate", syncClock], ["loadedmetadata", syncClock], ["durationchange", syncClock], ["ended", onEnded], ["play", onPlay],
      ["playing", onPlaying], ["waiting", onWaiting], ["canplay", onCanPlay], ["pause", onPause], ["error", onError],
    ];
    for (const [name, listener] of events) audio.addEventListener(name, listener);
    window.addEventListener(WEB_TRANSPORT_INVALIDATED_EVENT, onTransportInvalidated);
    return () => {
      for (const [name, listener] of events) audio.removeEventListener(name, listener);
      window.removeEventListener(WEB_TRANSPORT_INVALIDATED_EVENT, onTransportInvalidated);
    };
  }, [getAudio, clock, unload, releaseFile]);

  const play = useCallback((beatId: string, urls: string[]) => {
    const audio = getAudio();
    playTrace("AUDIO_PLAY_FUNCTION_ENTER", { beat_id: beatId, ready_state: audio.readyState, paused: audio.paused });
    const sources = Array.from(new Set(urls.filter(Boolean)));
    if (sources.length === 0) { console.error("No audio sources available for beat", beatId); return; }
    const samePendingSource = currentBeatIdRef.current === beatId && sourceUrlsRef.current[0] === sources[0];
    if (samePendingSource && audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA && !audio.error) return;
    if (samePendingSource || state.playingId === beatId) {
      if (audio.paused) audio.play().catch(console.error); else audio.pause();
      return;
    }
    audio.pause();
    currentBeatIdRef.current = beatId;
    errorNotifiedRef.current = false;
    sourceUrlsRef.current = sources;
    sourceIndexRef.current = 0;
    audio.src = sources[0]; audio.currentTime = 0; audio.load();
    playTrace("AUDIO_SRC_SET", { beat_id: beatId, ready_state: audio.readyState, url_scheme: sources[0].split(":")[0] || null });
    clock.set(0, 0);
    setState(s => ({ ...s, playingId: beatId }));
    playTrace("AUDIO_PLAY_PROMISE_BEGIN", { beat_id: beatId });
    audio.play().then(() => playTrace("AUDIO_PLAY_PROMISE_RESOLVED", { beat_id: beatId }), error => {
      playTrace("AUDIO_PLAY_PROMISE_REJECTED", { beat_id: beatId, error_name: error instanceof Error ? error.name : "unknown" });
      console.error(error);
    });
  }, [state.playingId, getAudio, clock]);

  const togglePause = useCallback(() => { const audio = getAudio(); if (audio.paused) audio.play().catch(console.error); else audio.pause(); }, [getAudio]);
  const seek = useCallback((ratio: number) => {
    const audio = getAudio();
    if (!Number.isFinite(audio.duration) || audio.duration <= 0 || !Number.isFinite(ratio)) return;
    audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration;
    clock.set(Math.max(0, Math.min(1, audio.currentTime / audio.duration)), audio.duration);
  }, [getAudio, clock]);
  const setVolume = useCallback((volume: number) => {
    const next = Math.max(0, Math.min(1, volume));
    getAudio().volume = next;
    setState(s => ({ ...s, volume: next }));
  }, [getAudio]);
  return { state, clock: clock as AudioClock, play, togglePause, seek, setVolume, releaseFile, isAudioPaused };
}
