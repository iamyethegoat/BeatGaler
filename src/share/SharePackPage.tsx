// Ola 3 (W5) — La página del visitante sin cuenta: un Quick Pack (`/p/<token>`) o el enlace de un beat (`/l/<token>`). Es el prototipo móvil
// aprobado en Studio (W5a, marca arriba) portado tal cual y, en un ordenador, la página del pack de Gallery2 Visual. Piezas del sistema (Row,
// List, Button, la pila) y la playbar de la app (Gallery2) con un adaptador: sin cola, menú, añadir ni volumen.
//  - Suena con `sharePlayer` (MSE, ManagedMediaSource en iPhone o arranque por tramos); el toque llama a `play()` de forma síncrona. La cabecera
//    del primer beat se prepara al montar: tocar Play suena al momento.
//  - Portadas descifradas en memoria (`shareMedia`), pedidas cuando su fila se ve; sin portada, el fondo propio del beat (como en la galería).
//  - El dueño aparece como metadato (pack: «dueño · N beats»; enlace: «dueño · BPM · tonalidad») y como autor (ID3) del MP3 que se descarga.
//  - Descargas: solo el MP3 que el dueño permitió (`files`); «Download all» en un ZIP sin compresión, con su avance en el botón.
//  - Ocupado: «Too many people are listening right now. Trying again…» mientras el transporte espera; reintenta solo. Ningún texto nombra al
//    proveedor de almacenamiento.
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { Button, Icon, List, Row, shortKey } from "../design-system/components";
import type { AudioClock } from "../hooks/useAudio";
import { getProceduralBeatBackgroundDataUrl } from "../lib/proceduralBeatBackground";
import { saveBlobWithBrowser } from "../lib/saveBlob";
import type { Beat } from "../types";
import { beatMp3, mp3Of, packZip, ZIP_LIMIT_BYTES } from "./downloads";
import type { ShareBeat, SharePage } from "./shareApi";
import type { ShareMedia } from "./shareMedia";
import { ShareErrorBoundary } from "./ShareErrorBoundary";
import { createSharePlayer, type SharePlayer, type SharePlayerState } from "./sharePlayer";
import "./share.css";

/** The texts the visitor can read about the link itself. None names the storage provider. */
export const SHARE_TEXT = {
  unavailable: "This link isn't available.",
  failed: "Couldn't open this link.",
  busy: "Too many people are listening right now. Trying again…",
} as const;

/** What the page needs from an open link: its contents, its files and the one audio element. */
export interface ShareSession {
  page: SharePage;
  report?: { doorToken: string };
  media: ShareMedia;
  audio: HTMLAudioElement;
  /** A play counted after 1 s of audio (the server keeps one per visitor, beat and 30 min). */
  played(beatId: string): void;
  /** A downloaded MP3 (alone or in «Download all»): counted by the server, never in the way of the download. */
  downloaded(beatId: string): void;
  /** The transport is waiting because the server is busy: how long until it tries again. */
  onBusy(listener: (retryAfterMs: number) => void): () => void;
}

// The playbar (with its glass) is only seen once something plays: it is fetched right after the page is drawn, not before it, so the
// page stays light (≤ 90 KB). The sound never waits for it: it lives in `sharePlayer`.
const loadPlayer = () => import("../components/Player");
const Player = lazy(loadPlayer);
/** Report opens the main Web in another tab: this page carries no session. The fragment never travels to the server. */
function reportBeat(doorToken: string, beat: ShareBeat, owner: string | null | undefined, cover: string | null) {
  const hash = new URLSearchParams({ door: doorToken, beat: beat.beatId, title: beat.name.slice(0, 200) });
  if (owner) hash.set("by", owner.slice(0, 100));
  // A same-origin object URL is a browser-local reference, not a media credential or a copy of the cover.
  if (cover?.startsWith(`blob:${window.location.origin}/`)) hash.set("cover", cover);
  else if (beat.hasArtwork) hash.set("artwork", "1");
  window.open(`/report#${hash}`, "_blank", "noopener,noreferrer");
}

const IDLE: SharePlayerState = { index: -1, mode: null, waiting: false, error: null };
/** A cover on its way: an empty picture over the dark square of share.css. A valid 1×1 transparent GIF: Safari draws a broken-image
 *  icon for an invalid one (Chrome draws nothing). */
const PENDING_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const AUDIO_EVENTS = ["play", "pause", "playing", "ended", "emptied"] as const;
const CLOCK_EVENTS = ["timeupdate", "durationchange", "loadedmetadata", "seeked", "emptied"] as const;

const noteOf = (beat: ShareBeat) => [beat.bpm ? `${beat.bpm} BPM` : "", beat.key ? shortKey(beat.key) : ""].filter(Boolean).join(" · ");
const isPhone = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/** BeatGaler on the visitor's page: its green box and name lead to the Landing; Log in and Sign up open the app's entry. */
function ShareBrand() {
  return (
    <nav className="sm-brand" data-where="top" aria-label="BeatGaler">
      <a className="sm-brand-home" href="/" aria-label="BeatGaler home">beat galer</a>
      <span className="sm-brand-entry"><a className="bg-btn" data-variant="bare" data-size="36" href="/login">Log in</a><a className="bg-btn" data-size="36" href="/signup">Sign up</a></span>
    </nav>
  );
}

/** Loading: the page's shape before the link arrives. share.html paints the same markup before any script; the kind picks the cover. */
export function ShareSkeleton({ kind }: { kind: "pack" | "link" }) {
  return (
    <main className="sm bg-root" data-kind={kind} aria-busy="true" aria-label="Loading">
      <ShareBrand />
      <div className="sm-body">
        <header className="sm-head">
          <div className="bg-pile"><i className="sm-skel" /><i className="sm-skel" /><i className="sm-skel" /></div>
          <i className="sm-skel sm-cover" />
          <i className="sm-skel sm-skel-title" />
          <i className="sm-skel sm-skel-line" />
          <div className="sm-acts"><i className="sm-skel sm-skel-play" /><i className="sm-skel sm-skel-round" /></div>
        </header>
        <div className="bg-list">{[0, 1, 2, 3, 4].map((index) => <div key={index} className="bg-row" data-size="large"><i className="sm-skel sm-skel-art" /><div className="bg-row-text"><i className="sm-skel sm-skel-name" /><i className="sm-skel sm-skel-note" /></div></div>)}</div>
      </div>
    </main>
  );
}

/** The link is not there (wrong, off, expired or deleted: the same page), or it could not be opened. */
export function ShareGone({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <main className="sm sm-gone bg-root bg-status-center">
      <span className="sm-gone-mark"><Icon name="link" /></span>
      <p role="alert">{text}</p>
      {onRetry && <Button onClick={onRetry}>Try again</Button>}
      <ShareBrand />
    </main>
  );
}

/** The main colour of a picture, as the eye sees it (Studio's `useMainColors`, first colour): the glow behind the pack. */
function useMainColor(image: string | null | undefined): string | null {
  const [color, setColor] = useState<string | null>(null);
  useEffect(() => {
    if (!image) return;
    let alive = true;
    const picture = new Image();
    picture.onload = () => {
      const size = 24, canvas = document.createElement("canvas"); canvas.width = canvas.height = size;
      const context = canvas.getContext("2d"); if (!context || !alive) return;
      context.drawImage(picture, 0, 0, size, size);
      let data: Uint8ClampedArray; try { data = context.getImageData(0, 0, size, size).data; } catch { return; }
      const boxes = new Map<number, { count: number; r: number; g: number; b: number }>();
      for (let at = 0; at < data.length; at += 4) {
        const r = data[at], g = data[at + 1], b = data[at + 2];
        if (data[at + 3] < 128 || Math.max(r, g, b) < 48) continue;
        const key = (r >> 6) * 16 + (g >> 6) * 4 + (b >> 6), box = boxes.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
        box.count += 1; box.r += r; box.g += g; box.b += b; boxes.set(key, box);
      }
      const first = [...boxes.values()].sort((a, b) => b.count - a.count)[0];
      if (first) setColor(`rgb(${Math.round(first.r / first.count)}, ${Math.round(first.g / first.count)}, ${Math.round(first.b / first.count)})`);
    };
    picture.src = image;
    return () => { alive = false; };
  }, [image]);
  return color;
}

/** Covers: decrypted when their row comes into view (all at once where nothing can tell); without one, the beat's own background. */
function useCovers(media: ShareMedia, beats: readonly ShareBeat[], body: React.RefObject<HTMLDivElement | null>) {
  const [loaded, setLoaded] = useState<Record<string, string | null>>({});
  const asked = useRef(new Set<string>());
  useEffect(() => {
    let alive = true;
    const want = (beat: ShareBeat | undefined) => {
      if (!beat?.hasArtwork || asked.current.has(beat.beatId)) return;
      asked.current.add(beat.beatId);
      media.artworkUrl(beat.beatId).catch(() => null).then((url) => { if (alive) setLoaded((all) => ({ ...all, [beat.beatId]: url })); });
    };
    beats.slice(0, 3).forEach(want); // the pile, or the link's cover
    const rows = [...(body.current?.querySelectorAll(".bg-list > .bg-row") ?? [])];
    if (typeof IntersectionObserver !== "function" || rows.length !== beats.length) { beats.forEach(want); return () => { alive = false; }; }
    const seen = new IntersectionObserver((entries) => { for (const entry of entries) if (entry.isIntersecting) want(beats[rows.indexOf(entry.target)]); }, { rootMargin: "400px 0px" });
    rows.forEach((row) => seen.observe(row));
    return () => { alive = false; seen.disconnect(); };
  }, [media, beats, body]);
  return useMemo(() => {
    const covers: Record<string, string> = {};
    for (const beat of beats) {
      const url = loaded[beat.beatId];
      covers[beat.beatId] = url ?? (beat.hasArtwork && url === undefined ? PENDING_COVER : getProceduralBeatBackgroundDataUrl(beat.beatId) ?? PENDING_COVER);
    }
    return { covers, artwork: (beatId: string) => loaded[beatId] ?? null };
  }, [beats, loaded]);
}

/** The playbar's clock, read from the audio element (and the player's duration, which knows the whole file while it starts in stages). */
function audioClock(audio: HTMLAudioElement, duration: () => number): AudioClock {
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

export function SharePackPage({ session }: { session: ShareSession }) {
  const { page, media, audio } = session;
  const beats = page.beats;
  const pack = page.kind === "PACK";
  const body = useRef<HTMLDivElement | null>(null);
  const { covers, artwork } = useCovers(media, beats, body);
  const glow = useMainColor(loadedCover(covers[beats[0]?.beatId]));
  const [player, setPlayer] = useState<SharePlayer | null>(null);
  const [state, setState] = useState<SharePlayerState>(IDLE);
  const playing = useSyncExternalStore((listener) => {
    for (const type of AUDIO_EVENTS) audio.addEventListener(type, listener);
    return () => { for (const type of AUDIO_EVENTS) audio.removeEventListener(type, listener); };
  }, () => !audio.paused);
  const [busyUntil, setBusyUntil] = useState(0);
  const [toast, setToast] = useState<{ text: string; download?: boolean } | null>(null);
  const [zipping, setZipping] = useState<number | null>(null);
  const downloading = useRef(new Set<string>());

  // One player for the page; the first beat's head is read now, so the tap plays at once.
  useEffect(() => {
    const created = createSharePlayer({
      audio, tracks: [],
      access: (beatId, signal) => media.access(beatId, "MASTER", signal),
      read: (file, offset, length, signal) => media.read(file, offset, length, signal),
      onChange: setState,
    });
    setPlayer(created);
    void loadPlayer().catch(() => {});
    return () => { created.destroy(); media.close(); };
  }, [audio, media]);
  const tracks = useMemo(() => beats.map((beat) => ({ beatId: beat.beatId, title: beat.name, artist: page.ownerName, artworkUrl: artwork(beat.beatId) })), [beats, page.ownerName, artwork]);
  const prepared = useRef(false);
  useEffect(() => {
    if (!player) return;
    player.setTracks(tracks);
    if (!prepared.current) { prepared.current = true; player.prepare(0); }
  }, [player, tracks]);
  const clock = useMemo(() => audioClock(audio, () => player?.duration() ?? 0), [audio, player]);

  // A play counts after its first second of audio, once per beat on this page.
  useEffect(() => {
    const counted = new Set<string>();
    const tick = () => {
      const beat = beats[player?.state().index ?? -1];
      if (beat && audio.currentTime >= 1 && !counted.has(beat.beatId)) { counted.add(beat.beatId); session.played(beat.beatId); }
    };
    audio.addEventListener("timeupdate", tick);
    return () => audio.removeEventListener("timeupdate", tick);
  }, [audio, beats, player, session]);

  // Busy: the notice stays while the transport waits, and goes when it plays or stops asking.
  useEffect(() => session.onBusy((wait) => setBusyUntil(Date.now() + wait + 1_000)), [session]);
  useEffect(() => {
    if (!busyUntil) return;
    const stop = () => setBusyUntil(0);
    const timer = window.setTimeout(stop, Math.max(0, busyUntil - Date.now()));
    audio.addEventListener("playing", stop);
    return () => { window.clearTimeout(timer); audio.removeEventListener("playing", stop); };
  }, [busyUntil, audio]);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(null), 2_600); return () => window.clearTimeout(timer); }, [toast]);
  useEffect(() => { if (state.error) setToast({ text: "Couldn't play this beat." }); }, [state.error]);

  const started = state.index >= 0;
  const current = started ? beats[state.index] : undefined;
  const busy = busyUntil > 0;
  // Waiting for a busy server is not playing yet: Play stays Play, as in the approved prototype.
  const pausable = started && playing && !busy;
  /** The tap: `play()` runs inside the handler (a phone only lets a tap start the sound). */
  const playAt = (index: number) => {
    if (!player) return;
    if (index === state.index && !state.error) player.toggle(); else player.play(index);
  };
  const playButton = () => { if (!player) return; if (pausable) player.pause(); else player.play(started && !state.error ? state.index : 0); };

  const ports = { media, ownerName: page.ownerName, artworkUrl: artwork };
  const downloadBeat = (beat: ShareBeat) => {
    if (downloading.current.has(beat.beatId)) return;
    downloading.current.add(beat.beatId);
    setToast({ text: `Downloading ${beat.name}.mp3`, download: true });
    void beatMp3(beat, ports).then((got) => {
      if (!got) return;
      saveBlobWithBrowser(got.blob, got.filename);
      session.downloaded(beat.beatId);
    }, () => setToast({ text: `Couldn't download ${beat.name}.` }))
      .finally(() => downloading.current.delete(beat.beatId));
  };
  const downloadAll = () => {
    if (zipping !== null) return;
    setZipping(0);
    void packZip(page.title, beats, ports, { limitBytes: isPhone() ? ZIP_LIMIT_BYTES.phone : ZIP_LIMIT_BYTES.computer, onProgress: setZipping }).then((result) => {
      if (result.status === "done") { saveBlobWithBrowser(result.blob, result.filename); for (const beatId of result.beatIds) session.downloaded(beatId); }
      else if (result.status === "too-large") setToast({ text: "This pack is too big to download at once. Download each beat." });
    }, () => setToast({ text: `Couldn't download ${page.title}.` })).finally(() => setZipping(null));
  };
  const canDownload = (beat: ShareBeat) => page.downloads && mp3Of(beat) !== null;
  function saveButton(beat: ShareBeat) {
    const door = session.report?.doorToken, owner = page.ownerId;
    if (!door || !owner || !canDownload(beat)) return null;
    return <Button size={36} onClick={event => {
      event.stopPropagation();
      const hash = new URLSearchParams({ door, owner, beat: beat.beatId });
      window.open(`/save#${hash}`, "_blank", "noopener,noreferrer");
    }}>Save a copy</Button>;
  }
  const anyDownload = beats.some(canDownload);

  const owner = page.ownerName;
  const link = beats[0];
  return (
    <main className="sm bg-root" data-kind={pack ? "pack" : "link"} data-started={started ? "" : undefined} style={{ "--sm-glow": glow ?? "transparent" } as CSSProperties}>
      <i className="sm-glow" aria-hidden="true" />
      <ShareBrand />
      {busy && <div className="sm-toast sm-busy" role="status"><i className="sm-spin" aria-hidden="true" />{SHARE_TEXT.busy}</div>}
      <div className="sm-body" ref={body}>
        {pack ? <>
          <header className="sm-head">
            <div className="bg-pile">{beats.slice(0, 3).reverse().map((beat) => <img key={beat.beatId} src={covers[beat.beatId]} alt="" draggable={false} />)}</div>
            <h1>{page.title}</h1>
            <p>{[owner, `${beats.length} ${beats.length === 1 ? "beat" : "beats"}`].filter(Boolean).join(" · ")}</p>
            <div className="sm-acts">
              <Button variant="primary" size={48} icon={pausable ? "pause" : "play"} onClick={playButton}>{pausable ? "Pause" : "Play"}</Button>
              {anyDownload && <Button float size={48} icon="download" label="Download all" disabled={zipping !== null} onClick={downloadAll}
                data-progress={zipping !== null ? "" : undefined} style={zipping !== null ? { "--sm-progress": zipping } as CSSProperties : undefined} />}
            </div>
          </header>
          <List>
            {beats.map((beat, index) => <Row key={beat.beatId} large image={covers[beat.beatId]} title={beat.name} note={noteOf(beat)}
              current={started && state.index === index} onClick={() => playAt(index)}
              end={<>
                {canDownload(beat) && <Button variant="bare" size={44} icon="download" label={`Download ${beat.name}`} onClick={(event) => { event.stopPropagation(); downloadBeat(beat); }} />}
                {saveButton(beat)}
                {session.report && <Button variant="bare" size={36} label={`Report ${beat.name}`} onClick={(event) => { event.stopPropagation(); reportBeat(session.report!.doorToken, beat, owner, artwork(beat.beatId)); }}>Report</Button>}
              </>} />)}
          </List>
        </> : link && (
          <header className="sm-head sm-one">
            <img className="sm-cover" src={covers[link.beatId]} alt="" draggable={false} />
            <h1>{link.name}</h1>
            <p>{[owner, noteOf(link)].filter(Boolean).join(" · ")}</p>
            <div className="sm-acts">
              <Button variant="primary" size={48} icon={pausable ? "pause" : "play"} onClick={playButton}>{pausable ? "Pause" : "Play"}</Button>
              {canDownload(link) && <Button float size={48} icon="download" label="Download" onClick={() => downloadBeat(link)} />}
              {saveButton(link)}
              {session.report && <Button variant="bare" size={36} onClick={() => reportBeat(session.report!.doorToken, link, owner, artwork(link.beatId))}>Report</Button>}
            </div>
          </header>
        )}
      </div>
      {current && player && <ShareErrorBoundary><Suspense fallback={null}><Player beat={playerBeat(current, covers[current.beatId])} playing={pausable} clock={clock} volume={1}
        queue={[]} currentIndex={-1} showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off"
        onToggle={() => player.toggle()} onSeek={(ratio) => player.seek(ratio * player.duration())} onPrev={() => player.prev()} onNext={() => player.next()}
        onVolumeChange={noop} onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop}
        onAddBeat={noop} onDetail={noop} onEdit={noop} onDelete={noop} onAddToQueue={noop} /></Suspense></ShareErrorBoundary>}
      {toast && !busy && <div className="sm-toast" role="status">{toast.download && <Icon name="download" />}{toast.text}</div>}
    </main>
  );
}

const noop = () => {};
const loadedCover = (url: string | undefined) => (url && url !== PENDING_COVER ? url : null);
/** The playbar reads only these fields of a beat (name, key, BPM and its cover). */
function playerBeat(beat: ShareBeat, cover: string | undefined): Beat {
  const picture = loadedCover(cover);
  return { id: beat.beatId, name: beat.name, key: beat.key ?? "", bpm: beat.bpm ? String(beat.bpm) : "", color: beat.color ?? "#1b1b1d", color2: beat.color2 ?? "#232325", image_base64: picture } as Beat;
}
