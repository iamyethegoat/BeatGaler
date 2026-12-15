import { useRef, useState, useEffect, useCallback } from "react";
import { platform } from "../platform";
import { playTrace } from "../features/playback/playTrace";
import { invalidateAllWebPlaybackIntents, invalidateWebPlaybackIntentForBeat, preparedWebPlaybackIntentIdForUrl, shouldAcceptWebPlaybackRequest } from "../features/playback/webPlaybackIntent";
import { WEB_PLAYBACK_ROUTE_RECOVERY_EVENT, type WebPlaybackRouteRecoveryDetail } from "../features/playback/webPlaybackRouteRecoveryEvents";
import { WEB_TRANSPORT_INVALIDATED_EVENT } from "../features/cloud/webTransportEvents";

let silentGestureUrl: string | null = null;

function getSilentGestureUrl(): string {
  if (silentGestureUrl) return silentGestureUrl;
  const sampleCount = 800;
  const bytes = new Uint8Array(44 + sampleCount);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) bytes[offset + index] = value.charCodeAt(index);
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + sampleCount, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  write(36, "data");
  view.setUint32(40, sampleCount, true);
  bytes.fill(128, 44);
  silentGestureUrl = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  return silentGestureUrl;
}

export interface AudioState {
  playingId: string | null;
  isPlaying: boolean;
  volume: number;
}

/** Reloj del motor: posición de la canción (cambia ~4 veces por segundo) y su final, fuera del estado de React para que solo los lea quien
 *  los usa (la barra de progreso; la sesión, al terminar la canción). */
export interface AudioClockValue { progress: number; duration: number }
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
  const primingRef = useRef(false);
  const waitingRef = useRef(false);
  const routeRecoveryBeatIdRef = useRef<string | null>(null);
  const routeRecoveryResumeTimeRef = useRef(0);
  const firstProgressIntentRef = useRef<number | null>(null);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const [state, setState] = useState<AudioState>({ playingId: null, isPlaying: false, volume: 0.75 });
  const [clock] = useState(createAudioClock);

  const getAudio = useCallback(() => {
    if (!audioRef.current) { audioRef.current = new Audio(); audioRef.current.volume = 0.75; }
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

  useEffect(() => {
    const audio = getAudio();
    const publishPlaybackState = () => {
      const beatId = currentBeatIdRef.current;
      if (!beatId) return;
      window.dispatchEvent(new CustomEvent("beatgaler:web-playback-state", { detail: { beatId, currentTime: Math.max(0, Number(audio.currentTime) || 0), playing: !audio.paused && !audio.ended, waiting: waitingRef.current } }));
    };
    const failCurrentSource = () => {
      const nextIndex = sourceIndexRef.current + 1;
      if (nextIndex < sourceUrlsRef.current.length) {
        sourceIndexRef.current = nextIndex; audio.src = sourceUrlsRef.current[nextIndex]; audio.load(); audio.play().catch(console.error); return;
      }
      const failedBeatId = currentBeatIdRef.current; console.error("Audio playback failed for all available sources.", sourceUrlsRef.current); audio.pause(); audio.removeAttribute("src"); audio.load(); platform.media.releasePlayback(failedBeatId); sourceUrlsRef.current = []; sourceIndexRef.current = 0; routeRecoveryBeatIdRef.current = null; routeRecoveryResumeTimeRef.current = 0; clock.set(0, 0); setState(s => ({ ...s, playingId: null, isPlaying: false }));
      if (!errorNotifiedRef.current) {
        errorNotifiedRef.current = true;
        if (failedBeatId) onUnavailableRef.current?.();
        window.dispatchEvent(new CustomEvent("beatgaler:audio-unavailable", { detail: { beatId: failedBeatId } }));
      }
    };
    const syncDuration = () => { const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0; clock.set(duration ? Math.max(0, Math.min(1, audio.currentTime / duration)) : 0, duration); };
    const onTimeUpdate = () => { syncDuration(); const intentId = preparedWebPlaybackIntentIdForUrl(audio.currentSrc || audio.src); if (intentId !== null && audio.currentTime > 0 && firstProgressIntentRef.current !== intentId) { firstProgressIntentRef.current = intentId; playTrace("AUDIO_FIRST_PROGRESS", { beat_id: currentBeatIdRef.current, intent_id: intentId, current_time: audio.currentTime, ready_state: audio.readyState }); } publishPlaybackState(); };
    const onLoadedMeta = syncDuration;
    const onEnded = () => { const beatId = currentBeatIdRef.current; waitingRef.current = false; clock.set(0, clock.get().duration); setState(s => (s.isPlaying ? { ...s, isPlaying: false } : s)); publishPlaybackState(); if (beatId) window.dispatchEvent(new CustomEvent("beatgaler:audio-idle", { detail: { beatId } })); clock.end(); };
    const onPlay = () => { waitingRef.current = false; playTrace("AUDIO_EVENT_PLAY", { beat_id: currentBeatIdRef.current, ready_state: audio.readyState }); setState(s => (s.isPlaying ? s : { ...s, isPlaying: true })); publishPlaybackState(); };
    const onPlaying = () => { const beatId = currentBeatIdRef.current; waitingRef.current = false; playTrace("AUDIO_EVENT_PLAYING", { beat_id: beatId, intent_id: preparedWebPlaybackIntentIdForUrl(audio.currentSrc || audio.src), ready_state: audio.readyState, current_time: audio.currentTime }); setState(s => (s.isPlaying ? s : { ...s, isPlaying: true })); publishPlaybackState(); if (beatId) window.dispatchEvent(new CustomEvent("beatgaler:audio-playing", { detail: { beatId } })); void platform.diagnostics.audioEvent("AUDIO_PLAYING", beatId, null, `readyState=${audio.readyState} currentTime=${audio.currentTime.toFixed(3)}`).catch(() => {}); };
    const onWaiting = () => { waitingRef.current = true; playTrace("AUDIO_EVENT_WAITING", { beat_id: currentBeatIdRef.current, ready_state: audio.readyState, current_time: audio.currentTime }); publishPlaybackState(); void platform.diagnostics.audioEvent("AUDIO_WAITING", currentBeatIdRef.current, null, `readyState=${audio.readyState} currentTime=${audio.currentTime.toFixed(3)}`).catch(() => {}); };
    const onCanPlay = () => { waitingRef.current = false; playTrace("AUDIO_EVENT_CANPLAY", { beat_id: currentBeatIdRef.current, intent_id: preparedWebPlaybackIntentIdForUrl(audio.currentSrc || audio.src), ready_state: audio.readyState }); publishPlaybackState(); void platform.diagnostics.audioEvent("AUDIO_CANPLAY", currentBeatIdRef.current, null, `readyState=${audio.readyState}`).catch(() => {}); };
    const onPause = () => { const beatId = currentBeatIdRef.current; waitingRef.current = false; setState(s => (s.isPlaying ? { ...s, isPlaying: false } : s)); publishPlaybackState(); if (beatId) window.dispatchEvent(new CustomEvent("beatgaler:audio-idle", { detail: { beatId } })); };
    const onError = () => {
      waitingRef.current = false; playTrace("AUDIO_EVENT_ERROR", { beat_id: currentBeatIdRef.current, media_error: audio.error?.code || null, priming: primingRef.current }); publishPlaybackState(); if (primingRef.current) return;
      const failedBeatId = currentBeatIdRef.current;
      const failedSources = sourceUrlsRef.current;
      queueMicrotask(() => {
        if (failedBeatId !== currentBeatIdRef.current || failedSources !== sourceUrlsRef.current) return;
        if (routeRecoveryBeatIdRef.current && routeRecoveryBeatIdRef.current === currentBeatIdRef.current) {
          waitingRef.current = true;
          playTrace("AUDIO_ROUTE_RECOVERY_ERROR_HELD", { beat_id: currentBeatIdRef.current });
          publishPlaybackState();
          return;
        }
        failCurrentSource();
      });
    };
    const onRouteRecovery = (event: Event) => {
      const detail = (event as CustomEvent<WebPlaybackRouteRecoveryDetail>).detail;
      const beatId = String(detail?.beatId || "").trim();
      if (!beatId || currentBeatIdRef.current !== beatId) return;
      if (detail.phase === "begin") {
        routeRecoveryBeatIdRef.current = beatId;
        routeRecoveryResumeTimeRef.current = Math.max(0, Number(audio.currentTime) || 0);
        waitingRef.current = true;
        playTrace("AUDIO_ROUTE_RECOVERY_BEGIN", { beat_id: beatId, current_time: routeRecoveryResumeTimeRef.current });
        publishPlaybackState();
        return;
      }
      if (routeRecoveryBeatIdRef.current !== beatId) return;
      if (detail.phase === "failed" || !detail.url) {
        routeRecoveryBeatIdRef.current = null;
        routeRecoveryResumeTimeRef.current = 0;
        waitingRef.current = false;
        playTrace("AUDIO_ROUTE_RECOVERY_FAILED", { beat_id: beatId });
        failCurrentSource();
        return;
      }
      const resumeTime = routeRecoveryResumeTimeRef.current;
      routeRecoveryBeatIdRef.current = null;
      routeRecoveryResumeTimeRef.current = 0;
      errorNotifiedRef.current = false;
      waitingRef.current = true;
      sourceUrlsRef.current = [detail.url];
      sourceIndexRef.current = 0;
      audio.src = detail.url;
      audio.load();
      const resumeAndPlay = () => {
        if (currentBeatIdRef.current !== beatId) return;
        if (resumeTime > 0) { try { audio.currentTime = resumeTime; } catch {} }
        void audio.play().catch(console.error);
      };
      if (resumeTime > 0 && audio.readyState < HTMLMediaElement.HAVE_METADATA) audio.addEventListener("loadedmetadata", resumeAndPlay, { once: true });
      else resumeAndPlay();
      playTrace("AUDIO_ROUTE_RECOVERY_READY", { beat_id: beatId, resume_time: resumeTime });
    };
    const onTransportInvalidated = () => {
      invalidateAllWebPlaybackIntents();
      const beatId = currentBeatIdRef.current; playTrace("AUDIO_SESSION_INVALIDATED", { beat_id: beatId }); audio.pause(); audio.removeAttribute("src"); audio.load(); sourceUrlsRef.current = []; sourceIndexRef.current = 0; currentBeatIdRef.current = null; errorNotifiedRef.current = false; primingRef.current = false; waitingRef.current = false; routeRecoveryBeatIdRef.current = null; routeRecoveryResumeTimeRef.current = 0; if (beatId) platform.media.releasePlayback(beatId); clock.set(0, 0); setState(s => ({ ...s, playingId: null, isPlaying: false }));
    };
    audio.addEventListener("timeupdate", onTimeUpdate); audio.addEventListener("loadedmetadata", onLoadedMeta); audio.addEventListener("durationchange", syncDuration); audio.addEventListener("ended", onEnded); audio.addEventListener("play", onPlay); audio.addEventListener("playing", onPlaying); audio.addEventListener("waiting", onWaiting); audio.addEventListener("canplay", onCanPlay); audio.addEventListener("pause", onPause); audio.addEventListener("error", onError); window.addEventListener(WEB_PLAYBACK_ROUTE_RECOVERY_EVENT, onRouteRecovery); window.addEventListener(WEB_TRANSPORT_INVALIDATED_EVENT, onTransportInvalidated);
    return () => { audio.removeEventListener("timeupdate", onTimeUpdate); audio.removeEventListener("loadedmetadata", onLoadedMeta); audio.removeEventListener("durationchange", syncDuration); audio.removeEventListener("ended", onEnded); audio.removeEventListener("play", onPlay); audio.removeEventListener("playing", onPlaying); audio.removeEventListener("waiting", onWaiting); audio.removeEventListener("canplay", onCanPlay); audio.removeEventListener("pause", onPause); audio.removeEventListener("error", onError); window.removeEventListener(WEB_PLAYBACK_ROUTE_RECOVERY_EVENT, onRouteRecovery); window.removeEventListener(WEB_TRANSPORT_INVALIDATED_EVENT, onTransportInvalidated); };
  }, [getAudio, clock]);

  const primeAudioEngine = useCallback(async (path: string): Promise<boolean> => {
    const source = platform.media.resolveUrl(path); if (!source) return false; const audio = getAudio(); if (audio.src === source && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return true;
    primingRef.current = true; routeRecoveryBeatIdRef.current = null; routeRecoveryResumeTimeRef.current = 0; audio.pause(); audio.preload = "auto"; audio.muted = true; currentBeatIdRef.current = null; waitingRef.current = false; void platform.diagnostics.audioEvent("AUDIO_ENGINE_PRIME_BEGIN", null, null, source).catch(() => {});
    return await new Promise<boolean>(resolve => {
      const cleanup = () => { audio.removeEventListener("canplay", onReady); audio.removeEventListener("error", onPrimeError); };
      const onReady = () => { cleanup(); primingRef.current = false; audio.muted = false; void platform.diagnostics.audioEvent("AUDIO_ENGINE_PRIME_READY", null, null, `readyState=${audio.readyState}`).catch(() => {}); resolve(true); };
      const onPrimeError = () => { cleanup(); primingRef.current = false; audio.muted = false; void platform.diagnostics.audioEvent("AUDIO_ENGINE_PRIME_ERROR", null, null, "").catch(() => {}); resolve(false); };
      audio.addEventListener("canplay", onReady, { once: true }); audio.addEventListener("error", onPrimeError, { once: true }); audio.src = source; audio.currentTime = 0; audio.load();
    });
  }, [getAudio]);

  const armPlaybackGesture = useCallback((): Promise<boolean> => {
    const audio = getAudio(); const silentUrl = getSilentGestureUrl(); primingRef.current = true; routeRecoveryBeatIdRef.current = null; routeRecoveryResumeTimeRef.current = 0; audio.pause(); audio.preload = "auto"; audio.loop = true; audio.muted = true; audio.src = silentUrl; audio.currentTime = 0; audio.load(); const attempt = audio.play();
    return Promise.resolve(attempt).then(() => true, () => false).finally(() => { if (audio.src === silentUrl) audio.pause(); audio.loop = false; audio.muted = false; primingRef.current = false; });
  }, [getAudio]);

  const play = useCallback((beatId: string, paths: string[]) => {
    const audio = getAudio(); playTrace("AUDIO_PLAY_FUNCTION_ENTER", { beat_id: beatId, ready_state: audio.readyState, paused: audio.paused }); const sources = Array.from(new Set(paths.filter(Boolean).map(path => platform.media.resolveUrl(path))));
    if (!shouldAcceptWebPlaybackRequest(beatId, sources)) { playTrace("AUDIO_SUPERSEDED_PLAY_IGNORED", { beat_id: beatId }); return; }
    if (sources.length === 0) { console.error("No audio sources available for beat", beatId); return; }
    const samePendingSource = currentBeatIdRef.current === beatId && sourceUrlsRef.current[0] === sources[0];
    if (samePendingSource && audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA && !audio.error) { void platform.diagnostics.audioEvent("AUDIO_DUPLICATE_PLAY_IGNORED", beatId, null, `readyState=${audio.readyState}`).catch(() => {}); return; }
    if (samePendingSource || state.playingId === beatId) { audio.paused ? audio.play().catch(console.error) : audio.pause(); return; }
    const previousBeatId = currentBeatIdRef.current; audio.pause(); currentBeatIdRef.current = beatId; errorNotifiedRef.current = false; primingRef.current = false; waitingRef.current = false; routeRecoveryBeatIdRef.current = null; routeRecoveryResumeTimeRef.current = 0; audio.muted = false; audio.loop = false; sourceUrlsRef.current = sources; sourceIndexRef.current = 0;
    const canReusePrimedSource = audio.src === sources[0] && audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    if (!canReusePrimedSource) { audio.src = sources[0]; audio.currentTime = 0; audio.load(); } else { audio.currentTime = 0; void platform.diagnostics.audioEvent("AUDIO_PRIMED_SOURCE_REUSED", beatId, null, `readyState=${audio.readyState}`).catch(() => {}); }
    if (previousBeatId && previousBeatId !== beatId) platform.media.releasePlayback(previousBeatId); void platform.diagnostics.audioEvent("AUDIO_SRC_SET", beatId, null, sources[0]).catch(() => {}); playTrace("AUDIO_SRC_SET", { beat_id: beatId, intent_id: preparedWebPlaybackIntentIdForUrl(sources[0]), ready_state: audio.readyState, url_scheme: String(sources[0] || "").split(":")[0] || null }); clock.set(0, 0); setState(s => ({ ...s, playingId: beatId })); playTrace("AUDIO_PLAY_PROMISE_BEGIN", { beat_id: beatId }); audio.play().then(() => playTrace("AUDIO_PLAY_PROMISE_RESOLVED", { beat_id: beatId }), error => { playTrace("AUDIO_PLAY_PROMISE_REJECTED", { beat_id: beatId, error_name: error instanceof Error ? error.name : "unknown" }); console.error(error); });
  }, [state.playingId, getAudio, clock]);

  const togglePause = useCallback(() => { const audio = getAudio(); if (audio.paused) audio.play().catch(console.error); else { invalidateWebPlaybackIntentForBeat(currentBeatIdRef.current); audio.pause(); } }, [getAudio]);
  const seek = useCallback((ratio: number) => { const audio = getAudio(); if (Number.isFinite(audio.duration) && audio.duration > 0 && Number.isFinite(ratio)) { const next = Math.max(0, Math.min(1, ratio)); audio.currentTime = next * audio.duration; clock.set(Math.max(0, Math.min(1, audio.currentTime / audio.duration)), audio.duration); const beatId = currentBeatIdRef.current; if (beatId) window.dispatchEvent(new CustomEvent("beatgaler:web-playback-state", { detail: { beatId, currentTime: audio.currentTime, playing: !audio.paused, waiting: waitingRef.current } })); } }, [getAudio, clock]);
  const setVolume = useCallback((volume: number) => { const audio = getAudio(); const next = Math.max(0, Math.min(1, volume)); audio.volume = next; setState(s => ({ ...s, volume: next })); }, [getAudio]);
  const releaseFile = useCallback(() => { const audio = getAudio(); const releasedBeatId = currentBeatIdRef.current; audio.pause(); audio.removeAttribute("src"); audio.load(); sourceUrlsRef.current = []; sourceIndexRef.current = 0; currentBeatIdRef.current = null; errorNotifiedRef.current = false; waitingRef.current = false; routeRecoveryBeatIdRef.current = null; routeRecoveryResumeTimeRef.current = 0; platform.media.releasePlayback(releasedBeatId); clock.set(0, 0); setState(s => ({ ...s, playingId: null, isPlaying: false })); }, [getAudio, clock]);
  return { state, clock: clock as AudioClock, play, primeAudioEngine, armPlaybackGesture, togglePause, seek, setVolume, releaseFile, isAudioPaused };
}
