// Dobles de la página del visitante (Ola 3 · W5): el audio del navegador, los archivos de un enlace (`shareMedia`) y lo que se guarda.
import { vi } from "vitest";
import type { ShareBeat, SharePage } from "../../src/share/shareApi";
import type { ShareFile, ShareMedia } from "../../src/share/shareMedia";
import type { ShareSession } from "../../src/share/SharePackPage";

/** Un <audio> en memoria: `play()` anota la fuente en el momento de llamarlo (síncrono) y emite `play`. */
export class FakeAudio extends EventTarget {
  paused = true; currentTime = 0; duration = NaN; disableRemotePlayback = false; volume = 1;
  plays: string[] = [];
  private current = "";
  get src() { return this.current; }
  set src(url: string) { this.current = url; this.paused = true; this.currentTime = 0; queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata"))); }
  removeAttribute(name: string) { if (name === "src") this.current = ""; }
  load() {}
  play() { this.plays.push(this.current); this.paused = false; this.dispatchEvent(new Event("play")); return Promise.resolve(); }
  pause() { if (this.paused) return; this.paused = true; this.dispatchEvent(new Event("pause")); }
}

/** Un MP3 sin ID3, como lo guarda la nube: unos frames de cabecera y relleno. */
export const mp3Bytes = (n = 4096, salt = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + salt * 7) & 0xff; b.set([0xff, 0xfb, 0x90, 0x00]); return b; };

export function beat(beatId: string, name: string, over: Partial<ShareBeat> = {}): ShareBeat {
  return { beatId, name, bpm: 98, key: "D minor", color: "#334", color2: "#556", hasArtwork: false, files: [], ...over };
}
export const mp3File = (plainSize = 4096) => [{ slot: "MASTER" as const, filename: "master.mp3", mime: "audio/mpeg", plainSize }];

/** Los archivos de un enlace en memoria: cada beat suena con su MP3 y, si tiene portada, la da como URL de objeto. */
export function mediaDouble(page: SharePage) {
  const data = new Map(page.beats.map((b, i) => [b.beatId, mp3Bytes(4096, i + 1)]));
  const fileOf = (beatId: string, slot: ShareFile["slot"]): ShareFile => ({
    beatId, slot, fileId: `f-${beatId}-${slot}`, revision: "1", cacheKey: `k-${beatId}:1`, filename: `${beatId}.mp3`, mime: "audio/mpeg", plainSize: data.get(beatId)!.length, plainSha256: null,
    keyId: "key", key: {} as CryptoKey, parts: [],
  });
  const media = {
    access: vi.fn(async (beatId: string, slot: ShareFile["slot"]) => fileOf(beatId, slot)),
    read: vi.fn(async (file: ShareFile, offset: number, length: number) => data.get(file.beatId)!.slice(offset, offset + length)),
    download: vi.fn(async (file: ShareFile) => new Blob([data.get(file.beatId)! as BlobPart], { type: "audio/mpeg" })),
    artworkUrl: vi.fn(async (beatId: string) => (page.beats.find((b) => b.beatId === beatId)?.hasArtwork ? `blob:art-${beatId}` : null)),
    artworkIdle: vi.fn(async (_capMs: number) => {}),
    close: vi.fn(),
  };
  return { media: media as typeof media & ShareMedia, data };
}

/** Una sesión abierta con dobles; `busy(ms)` hace lo que el transporte cuando el servidor está ocupado. */
export function sessionDouble(page: SharePage) {
  const audio = new FakeAudio();
  const { media, data } = mediaDouble(page);
  const listeners = new Set<(ms: number) => void>();
  const played = vi.fn();
  const downloaded = vi.fn();
  const session: ShareSession = {
    page, media, audio: audio as unknown as HTMLAudioElement, played, downloaded,
    onBusy: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return { session, audio, media, data, played, downloaded, busy: (ms: number) => { for (const listener of listeners) listener(ms); } };
}

/** Lo que el navegador guarda: URL de objeto → Blob, y cada descarga (nombre y bytes) al pulsar su enlace. */
export function savedFiles() {
  const objects = new Map<string, Blob>();
  const saved: Array<{ filename: string; blob: Blob }> = [];
  let n = 0;
  // jsdom no tiene URL de objeto: se ponen aquí (cada llamada las rehace con su propio registro).
  const url = URL as unknown as Record<string, unknown>;
  url.createObjectURL = (blob: Blob) => { const id = `blob:obj-${n++}`; objects.set(id, blob); return id; };
  url.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    const blob = objects.get(this.getAttribute("href") ?? "");
    if (blob && this.download) saved.push({ filename: this.download, blob });
  });
  return saved;
}
