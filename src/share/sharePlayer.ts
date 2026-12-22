import type { RepeatMode } from "../features/library/catalog/catalogPlaybackSession";
// Ola 3 (W3) — Reproductor de la página del visitante (enlace individual o Quick Pack). Sin sesión ni IndexedDB: concesiones y bytes, en memoria.
//  - MP3 con `MediaSource` o, en iPhone (iOS ≥ 17.1), `ManagedMediaSource`, que Safari solo abre con `disableRemotePlayback`: los trozos en
//    claro se añaden en orden con `feedStream`, como en la galería del dueño.
//  - Sin ninguno (navegadores dentro de apps) o si el archivo no es MP3: arranque por tramos. Suena un Blob de los primeros ~512 KiB y, con el
//    archivo entero (verificado), se cambia `src` conservando la posición; si el tramo se acaba antes, espera al archivo sin pasar de canción.
//  - `play()` es síncrono: se llama dentro del manejador del toque. Con la cabecera ya precargada (`prepare`) fija `src` y llama a
//    `audio.play()` antes de cualquier espera; sin ella, `audio.play()` igualmente (desbloquea el audio en iOS) y la fuente llega después.
//  - Media Session: título, propietario y portada; play/pausa, anterior/siguiente y saltos desde la pantalla de bloqueo.
//  - La concesión (`access`) y el lector de bytes en claro (`read`, rangos en límites de trozo) los inyecta el transporte del visitante.
import { PREFIX_BYTES, createMseSink, feedStream, mp3MediaSource, type MediaSourceCtor, type StreamSink } from "../features/library/catalog/catalogStreamSource";
import { PLAIN_CHUNK_BYTES } from "../features/library/catalog/catalogFileCipher";
import { createMp3DurationProbe } from "../features/audio/mp3PlayablePrefix";

/** Tramo inicial sin MSE: 8 trozos en claro (≈512 KiB), en límite de trozo para no pedir dos veces ningún byte cifrado. */
export const STAGED_HEAD_BYTES = 8 * PLAIN_CHUNK_BYTES;

/** Lo que el reproductor usa de una concesión (`MediaAccess` público, §3.3). */
export interface ShareAudioAccess { plainSize: number; plainSha256: string | null; mime: string | null; filename?: string | null }
export interface ShareTrack { beatId: string; title: string; artist: string | null; artworkUrl?: string | null }
export type ShareAudioMode = "mse" | "managed" | "staged";
export interface SharePlayerState {
  index: number; mode: ShareAudioMode | null;
  /** El tramo inicial se acabó antes que la descarga: suena en cuanto llega el archivo entero. */ waiting: boolean;
  error: string | null;
}
export interface MediaSessionPort { session: MediaSession; Metadata: typeof MediaMetadata }

export interface SharePlayerOptions<A extends ShareAudioAccess> {
  audio: HTMLAudioElement;
  tracks: readonly ShareTrack[];
  access: (beatId: string, signal: AbortSignal) => Promise<A>;
  read: (access: A, offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array>;
  /** Por defecto `mp3MediaSource()`; null = arranque por tramos. */
  mediaSource?: { ctor: MediaSourceCtor; managed: boolean } | null;
  /** Por defecto `navigator.mediaSession`, si existe. */
  /** Public profiles browse independent beats without automatically moving to another one. */
  autoAdvance?: boolean;
  mediaSession?: MediaSessionPort | null;
  createObjectURL?: (object: Blob | MediaSource) => string;
  revokeObjectURL?: (url: string) => void;
  onChange?: (state: SharePlayerState) => void;
}
export interface SharePlayer {
  /** Síncrono: llamarlo dentro del manejador del toque. Sin índice, reanuda la actual (o empieza por la primera). */
  play(index?: number): void;
  pause(): void; toggle(): void; next(): void; prev(): void; seek(seconds: number): void;
  /** Adelanta concesión y cabecera (prefijo o tramo) para que el toque suene al momento. */
  prepare(index: number): void;
  /** Misma lista con datos nuevos (p. ej. la portada ya descifrada): refresca Media Session. */
  setTracks(tracks: readonly ShareTrack[]): void;
  setOrder(order: readonly number[] | null): void;
  setRepeat(mode: RepeatMode): void;
  /** Duración del archivo entero (en el arranque por tramos, la que declara el MP3; si no, la del audio). */
  duration(): number;
  state(): SharePlayerState;
  destroy(): void;
}

interface Head<A> { access: A; bytes: Uint8Array }
interface HeadEntry<A> { promise: Promise<Head<A>>; value?: Head<A> }
interface Current { index: number; controller: AbortController; mode: ShareAudioMode | null; sink: (StreamSink & { url: string; close(): void }) | null; urls: string[]; full: boolean; duration: number | null }

const HEADS_MAX = 3;
const nullSink: StreamSink = { append: async () => {}, end: async () => {}, fail: () => {} };
const isMp3 = (a: ShareAudioAccess) => /^audio\/(mpeg|mp3)$/i.test(a.mime ?? "") || /\.mp3$/i.test(a.filename ?? "");
const errorCode = (e: unknown) => String((e as { code?: unknown } | null)?.code ?? "MEDIA_UNAVAILABLE");
const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === "AbortError";

function defaultMediaSession(): MediaSessionPort | null {
  return typeof navigator !== "undefined" && navigator.mediaSession && typeof MediaMetadata === "function" ? { session: navigator.mediaSession, Metadata: MediaMetadata } : null;
}

export function createSharePlayer<A extends ShareAudioAccess>(o: SharePlayerOptions<A>): SharePlayer {
  const { audio } = o;
  const media = o.mediaSource !== undefined ? o.mediaSource : mp3MediaSource();
  const ms = o.mediaSession !== undefined ? o.mediaSession : defaultMediaSession();
  const createURL = o.createObjectURL ?? ((x: Blob | MediaSource) => URL.createObjectURL(x));
  const revokeURL = o.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));
  const life = new AbortController();
  let tracks = [...o.tracks];
  let order: readonly number[] | null = null;
  let repeat: RepeatMode = "off";
  const heads = new Map<string, HeadEntry<A>>(); // beatId → cabecera precargada
  let cur: Current | null = null;
  let st: SharePlayerState = { index: -1, mode: null, waiting: false, error: null };
  const set = (patch: Partial<SharePlayerState>) => { st = { ...st, ...patch }; o.onChange?.(st); };
  const modeOf = (a: A): ShareAudioMode => (media && isMp3(a) ? (media.managed ? "managed" : "mse") : "staged");
  const kick = () => { void audio.play().catch(() => {}); }; // un rechazo (sin fuente aún, o bloqueo) no es un error del reproductor

  function headEntry(index: number): HeadEntry<A> {
    const { beatId } = tracks[index];
    const known = heads.get(beatId); if (known) return known;
    const entry: HeadEntry<A> = {
      promise: (async () => {
        const access = await o.access(beatId, life.signal);
        const want = modeOf(access) === "staged" ? STAGED_HEAD_BYTES : PREFIX_BYTES;
        return { access, bytes: await o.read(access, 0, Math.min(want, access.plainSize), life.signal) };
      })(),
    };
    entry.promise.then((h) => { entry.value = h; }, () => { if (heads.get(beatId) === entry) heads.delete(beatId); });
    heads.set(beatId, entry);
    while (heads.size > HEADS_MAX) heads.delete(heads.keys().next().value as string);
    return entry;
  }

  function attach(c: Current, h: Head<A>) {
    c.mode = modeOf(h.access);
    if (c.mode === "staged") {
      const url = createURL(new Blob([h.bytes as BlobPart], { type: h.access.mime ?? "audio/mpeg" })); c.urls.push(url);
      c.full = h.bytes.byteLength === h.access.plainSize;
      if (isMp3(h.access)) c.duration = createMp3DurationProbe(h.access.plainSize)(h.bytes, 0);
      audio.src = url;
    } else {
      c.sink = createMseSink({ mediaSource: media!.ctor, createURL, revokeURL });
      if (c.mode === "managed") audio.disableRemotePlayback = true; // antes de `src`: sin esto Safari no abre ManagedMediaSource
      audio.src = c.sink.url;
    }
    set({ mode: c.mode });
  }

  /** Archivo entero del arranque por tramos: nueva fuente en la misma posición; sigue sonando si sonaba (o esperaba). */
  function swapToFull(c: Current, bytes: Uint8Array, mime: string | null) {
    if (cur !== c || c.full) return;
    const at = audio.currentTime; const resume = !audio.paused || st.waiting;
    const url = createURL(new Blob([bytes as BlobPart], { type: mime ?? "audio/mpeg" }));
    const old = c.urls.splice(0); c.urls.push(url); c.full = true;
    audio.addEventListener("loadedmetadata", () => { if (cur === c) audio.currentTime = at; }, { once: true });
    audio.src = url;
    for (const u of old) revokeURL(u);
    set({ waiting: false });
    if (resume) kick();
  }

  async function run(c: Current, entry: HeadEntry<A>) {
    try {
      const h = entry.value ?? await entry.promise;
      if (cur !== c) return;
      if (heads.get(tracks[c.index]?.beatId) === entry) heads.delete(tracks[c.index].beatId); // usada: no se guarda en memoria
      if (!c.mode) { attach(c, h); kick(); }
      const a = h.access;
      await feedStream({
        size: a.plainSize, fileSha256: a.plainSha256, prefix: h.bytes, signal: c.controller.signal,
        read: (offset, length, signal) => o.read(a, offset, length, signal),
        sink: c.sink ?? nullSink,
        durationOf: c.sink && isMp3(a) ? createMp3DurationProbe(a.plainSize) : undefined,
        onFile: c.sink ? undefined : (bytes) => swapToFull(c, bytes, a.mime),
      });
      if (cur === c && o.autoAdvance !== false) prepare(neighbor(c.index, 1));
    } catch (error) {
      if (cur !== c || isAbort(error)) return;
      if (!c.sink) { audio.pause(); audio.removeAttribute("src"); } // tramos: el MSE ya lo detiene su sumidero
      set({ error: errorCode(error), waiting: false });
    }
  }

  function stop() {
    const c = cur; if (!c) return;
    cur = null; c.controller.abort(); c.sink?.close();
    audio.pause(); audio.removeAttribute("src"); audio.load();
    for (const u of c.urls) revokeURL(u);
  }

  function metadata(t: ShareTrack) {
    if (!ms) return;
    ms.session.metadata = new ms.Metadata({ title: t.title, artist: t.artist ?? "", artwork: t.artworkUrl ? [{ src: t.artworkUrl }] : [] });
  }

  function play(index = cur?.index ?? 0) {
    const t = tracks[index]; if (!t || life.signal.aborted) return;
    if (cur && cur.index === index && !st.error) { if (!st.waiting) kick(); return; } // esperando el archivo: sonará al llegar
    stop();
    const entry = headEntry(index);
    const c: Current = { index, controller: new AbortController(), mode: null, sink: null, urls: [], full: false, duration: null };
    cur = c;
    set({ index, mode: null, waiting: false, error: null });
    metadata(t);
    if (entry.value) attach(c, entry.value);
    kick(); // síncrono, dentro del toque
    void run(c, entry);
  }
  // The beat that already plays used its head: preparing it again (a late automatic prepare after the tap) would read it twice.
  function prepare(index: number) { if (tracks[index] && !life.signal.aborted && cur?.index !== index) headEntry(index).promise.catch(() => {}); }
  function neighbor(index: number, direction: 1 | -1) {
    const position = (order ? order.indexOf(index) : index) + direction;
    const target = repeat === "all" ? (position + tracks.length) % tracks.length : position;
    return order ? order[target] ?? -1 : target;
  }
  const next = () => { if (cur && tracks.length > 1) play(neighbor(cur.index, 1)); };
  const prev = () => {
    if (!cur || tracks.length < 2) return;
    const target = neighbor(cur.index, -1);
    if (audio.currentTime > 3 || target < 0) seek(0);
    else play(target);
  };
  function seek(seconds: number) { if (cur && Number.isFinite(seconds)) audio.currentTime = Math.max(0, seconds); }

  const listeners: Array<[string, () => void]> = [
    ["ended", () => {
      if (!cur) return;
      if (cur.mode === "staged" && !cur.full) set({ waiting: true }); // el tramo acabó antes que la descarga: no es el final
      else if (repeat === "one") { seek(0); kick(); }
      else if (o.autoAdvance !== false) next();
    }],
    ["play", () => { if (ms) ms.session.playbackState = "playing"; }],
    ["pause", () => { if (ms) ms.session.playbackState = "paused"; }],
  ];
  for (const [type, fn] of listeners) audio.addEventListener(type, fn);
  const actions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
    ["play", () => play()], ["pause", () => player.pause()], ["previoustrack", prev], ["nexttrack", next],
    ["seekto", (d) => { if (d.seekTime !== undefined) seek(d.seekTime); }],
  ];
  const setActions = (on: boolean) => { for (const [action, fn] of actions) { try { ms?.session.setActionHandler(action, on ? fn : null); } catch { /* acción no admitida */ } } };
  setActions(true);

  const player: SharePlayer = {
    play, prepare, next, prev, seek,
    setOrder(value) { order = value; },
    setRepeat(mode) { repeat = mode; },
    pause: () => { audio.pause(); if (st.waiting) set({ waiting: false }); }, // pausado mientras esperaba: no reanuda solo
    toggle: () => { if (cur && !audio.paused) player.pause(); else play(); },
    setTracks(list) { tracks = [...list]; const t = cur && tracks[cur.index]; if (t) metadata(t); },
    duration: () => cur?.duration ?? (Number.isFinite(audio.duration) ? audio.duration : 0),
    state: () => st,
    destroy() {
      stop(); life.abort(); heads.clear(); setActions(false);
      for (const [type, fn] of listeners) audio.removeEventListener(type, fn);
      if (ms) { ms.session.metadata = null; ms.session.playbackState = "none"; }
    },
  };
  return player;
}
