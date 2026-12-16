// @vitest-environment node
// Ola 3 (W3) — Reproductor del visitante: ManagedMediaSource (iPhone), arranque por tramos sin MSE, play() síncrono dentro del toque y Media
// Session. Dobles: audio, MediaSource/ManagedMediaSource y Media Session en memoria (sin navegador); la concesión y el lector de bytes en claro,
// inyectados. Un iPhone real queda para la puerta G-SHARE.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 });
import { createSharePlayer, STAGED_HEAD_BYTES, type MediaSessionPort, type ShareAudioAccess, type ShareTrack } from "../../src/share/sharePlayer";
import { mp3MediaSource, type MediaSourceCtor } from "../../src/features/library/catalog/catalogStreamSource";
import { PREFIX_BYTES } from "../../src/features/library/catalog/catalogPrefixCache";
import { PLAIN_CHUNK_BYTES } from "../../src/features/library/catalog/catalogFileCipher";
import { bytesOf } from "../helpers/testUtils";
import { sameBytes } from "../helpers/bge1Fixture";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const concat = (parts: Uint8Array[]) => { const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { o.set(p, at); at += p.length; } return o; };

class FakeSourceBuffer extends EventTarget {
  updating = false;
  constructor(private readonly log: Uint8Array[]) { super(); }
  appendBuffer(b: Uint8Array) { this.log.push(new Uint8Array(b).slice()); this.updating = true; setTimeout(() => { this.updating = false; this.dispatchEvent(new Event("updateend")); }, 0); }
}
class FakeMediaSource extends EventTarget {
  static isTypeSupported = (type: string) => type === "audio/mpeg";
  readonly requiresDisableRemotePlayback: boolean = false;
  readyState: "closed" | "open" | "ended" = "closed"; duration = NaN; appended: Uint8Array[] = []; ended = false;
  addSourceBuffer() { return new FakeSourceBuffer(this.appended); }
  endOfStream() { this.readyState = "ended"; this.ended = true; }
  /** Como Safari: ManagedMediaSource no se abre en un audio sin `disableRemotePlayback`. */
  attach(audio: FakeAudio) { if (this.requiresDisableRemotePlayback && !audio.disableRemotePlayback) return; queueMicrotask(() => { this.readyState = "open"; this.dispatchEvent(new Event("sourceopen")); }); }
}
class FakeManagedMediaSource extends FakeMediaSource { override readonly requiresDisableRemotePlayback = true; }

class FakeAudio extends EventTarget {
  paused = true; currentTime = 0; duration = NaN; disableRemotePlayback = false;
  plays: Array<{ src: string }> = []; sources: Array<{ src: string; disableRemotePlayback: boolean }> = [];
  private current = "";
  constructor(private readonly objects: Map<string, Blob | FakeMediaSource>) { super(); }
  get src() { return this.current; }
  set src(url: string) {
    this.current = url; this.paused = true; this.currentTime = 0; this.sources.push({ src: url, disableRemotePlayback: this.disableRemotePlayback });
    const obj = this.objects.get(url);
    if (obj instanceof FakeMediaSource) obj.attach(this); else if (obj) queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
  }
  removeAttribute(name: string) { if (name === "src") this.current = ""; }
  load() {}
  play() { this.plays.push({ src: this.current }); this.paused = false; this.dispatchEvent(new Event("play")); return Promise.resolve(); }
  pause() { if (this.paused) return; this.paused = true; this.dispatchEvent(new Event("pause")); }
}

function setup({ files, mediaSource = null, mediaSession = null, gate }: { files: Array<{ bytes: Uint8Array; mime?: string }>; mediaSource?: { ctor: MediaSourceCtor; managed: boolean } | null; mediaSession?: MediaSessionPort | null; gate?: Promise<void> }) {
  const objects = new Map<string, Blob | FakeMediaSource>(); const revoked: string[] = []; let n = 0;
  const audio = new FakeAudio(objects);
  const reads: Array<[string, number, number]> = [];
  const accessOf = (beatId: string): ShareAudioAccess & { beatId: string } => { const f = files[Number(beatId.slice(1))]; return { beatId, plainSize: f.bytes.length, plainSha256: sha(f.bytes), mime: f.mime ?? "audio/mpeg" }; };
  const tracks: ShareTrack[] = files.map((_, i) => ({ beatId: `b${i}`, title: `Beat ${i}`, artist: "purp", artworkUrl: `blob:art-${i}` }));
  const player = createSharePlayer({
    audio: audio as unknown as HTMLAudioElement, tracks, mediaSource, mediaSession,
    access: async (beatId) => accessOf(beatId),
    read: async (a, offset, length) => {
      reads.push([a.beatId, offset, length]);
      if (gate && offset > 0) await gate; // la cabecera llega ya; el resto, cuando la prueba lo suelta
      return files[Number(a.beatId.slice(1))].bytes.slice(offset, offset + length);
    },
    createObjectURL: (x) => { const url = `blob:obj-${n++}`; objects.set(url, x as Blob | FakeMediaSource); return url; },
    revokeObjectURL: (url) => { revoked.push(url); },
  });
  /** Un toque: el manejador llama a play() y se anota lo que pasó de forma síncrona, antes de cualquier espera. */
  const tap = (index: number) => { const button = new EventTarget(); let sync = { plays: -1, src: "" }; button.addEventListener("click", () => { player.play(index); sync = { plays: audio.plays.length, src: audio.src }; }); button.dispatchEvent(new Event("click")); return sync; };
  return { audio, objects, revoked, reads, player, tap };
}
/** Las lecturas de un archivo cubren [0, size) en orden, sin solaparse, y empiezan en un límite de trozo. */
function expectContiguous(reads: Array<[string, number, number]>, beatId: string, size: number) {
  let pos = 0;
  for (const [, offset, length] of reads.filter(([id]) => id === beatId)) { expect(offset).toBe(pos); expect(offset % PLAIN_CHUNK_BYTES).toBe(0); pos += length; }
  expect(pos).toBe(size);
}
const prepared = async (reads: unknown[], count: number) => { await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(count)); await new Promise((r) => setTimeout(r, 0)); };

describe("mp3MediaSource", () => {
  it("prefiere MediaSource; sin él usa ManagedMediaSource (iPhone); sin ninguno, null", () => {
    expect(mp3MediaSource({ MediaSource: FakeMediaSource, ManagedMediaSource: FakeManagedMediaSource })).toEqual({ ctor: FakeMediaSource, managed: false });
    expect(mp3MediaSource({ ManagedMediaSource: FakeManagedMediaSource })).toEqual({ ctor: FakeManagedMediaSource, managed: true });
    expect(mp3MediaSource({ MediaSource: { isTypeSupported: () => false } })).toBeNull();
    expect(mp3MediaSource({})).toBeNull();
  });
});

describe("sharePlayer", () => {
  it("ManagedMediaSource: disableRemotePlayback antes de src, play() dentro del toque y los trozos en orden", async () => {
    const file = bytesOf(1_000_000, 3);
    const k = setup({ files: [{ bytes: file }], mediaSource: mp3MediaSource({ ManagedMediaSource: FakeManagedMediaSource }) });
    k.player.prepare(0); await prepared(k.reads, 1);
    expect(k.reads).toEqual([["b0", 0, PREFIX_BYTES]]); // antes del toque: solo el prefijo
    const sync = k.tap(0);
    expect(sync.plays).toBe(1); // audio.play() sin esperar a nada
    const mms = k.objects.get(sync.src);
    expect(mms).toBeInstanceOf(FakeManagedMediaSource); // la fuente ya estaba puesta al llamar a play()
    expect(k.audio.sources.at(-1)).toEqual({ src: sync.src, disableRemotePlayback: true });
    expect(k.player.state()).toMatchObject({ index: 0, mode: "managed", error: null });
    await vi.waitFor(() => expect((mms as FakeMediaSource).ended).toBe(true));
    const appended = (mms as FakeMediaSource).appended;
    expect(appended[0].length).toBe(PREFIX_BYTES); // el prefijo precargado va primero
    expect(sameBytes(concat(appended), file)).toBe(true);
    expectContiguous(k.reads, "b0", file.length); // ningún byte se pide dos veces
  });

  it("play() síncrono también sin cabecera precargada: desbloquea el audio en el toque y suena al llegar la fuente", async () => {
    const file = bytesOf(400_000, 4);
    const k = setup({ files: [{ bytes: file }], mediaSource: mp3MediaSource({ MediaSource: FakeMediaSource }) });
    const sync = k.tap(0);
    expect(sync).toEqual({ plays: 1, src: "" });
    await vi.waitFor(() => expect(k.audio.plays.length).toBe(2));
    const ms = k.objects.get(k.audio.plays[1].src) as FakeMediaSource;
    expect(ms).toBeInstanceOf(FakeMediaSource);
    expect(k.player.state().mode).toBe("mse");
    await vi.waitFor(() => expect(ms.ended).toBe(true));
    expect(sameBytes(concat(ms.appended), file)).toBe(true);
  });

  it("sin MSE: suena un Blob de ~512 KiB y, con el archivo entero, cambia src conservando la posición; el tramo agotado no pasa de canción", async () => {
    const file = bytesOf(1_500_000, 5);
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const k = setup({ files: [{ bytes: file }, { bytes: bytesOf(300_000, 6) }], mediaSource: null, gate });
    k.player.prepare(0); await prepared(k.reads, 1);
    expect(k.reads).toEqual([["b0", 0, STAGED_HEAD_BYTES]]);
    const sync = k.tap(0);
    expect(sync.plays).toBe(1);
    const head = k.objects.get(sync.src) as Blob;
    expect(head.size).toBe(STAGED_HEAD_BYTES);
    expect(sameBytes(new Uint8Array(await head.arrayBuffer()), file.subarray(0, STAGED_HEAD_BYTES))).toBe(true);
    expect(k.player.state().mode).toBe("staged");
    // El tramo se acaba antes que la descarga: espera, sin pasar a la siguiente canción.
    k.audio.currentTime = 7.5; k.audio.paused = true; k.audio.dispatchEvent(new Event("ended"));
    expect(k.player.state()).toMatchObject({ index: 0, waiting: true });
    release();
    await vi.waitFor(() => expect(k.audio.src).not.toBe(sync.src));
    const full = k.objects.get(k.audio.src) as Blob;
    expect(sameBytes(new Uint8Array(await full.arrayBuffer()), file)).toBe(true);
    await vi.waitFor(() => expect(k.audio.currentTime).toBe(7.5)); // misma posición en el archivo entero
    expect(k.audio.plays.at(-1)!.src).toBe(k.audio.src); // y sigue sonando
    expect(k.player.state()).toMatchObject({ index: 0, waiting: false, error: null });
    expect(k.revoked).toContain(sync.src);
    expectContiguous(k.reads, "b0", file.length);
    // Ahora sí: el final del archivo entero pasa a la siguiente.
    k.audio.dispatchEvent(new Event("ended"));
    expect(k.player.state().index).toBe(1);
  });

  it("un archivo que no es MP3 va por tramos aunque haya MSE", async () => {
    const k = setup({ files: [{ bytes: bytesOf(200_000, 7), mime: "audio/wav" }], mediaSource: mp3MediaSource({ MediaSource: FakeMediaSource }) });
    k.player.prepare(0); await prepared(k.reads, 1);
    const sync = k.tap(0);
    expect(k.objects.get(sync.src)).toBeInstanceOf(Blob);
    expect(k.player.state().mode).toBe("staged");
  });

  it("Media Session: título, propietario y portada; botones de la pantalla de bloqueo; se limpia al destruir", async () => {
    const handlers = new Map<string, MediaSessionActionHandler | null>();
    const session = { metadata: null as unknown, playbackState: "none", setActionHandler: (a: string, fn: MediaSessionActionHandler | null) => { handlers.set(a, fn); } };
    class Metadata { constructor(readonly init: MediaMetadataInit) {} }
    const k = setup({ files: [{ bytes: bytesOf(150_000, 8) }, { bytes: bytesOf(150_000, 9) }], mediaSource: null, mediaSession: { session: session as unknown as MediaSession, Metadata: Metadata as unknown as typeof MediaMetadata } });
    k.tap(0);
    expect((session.metadata as Metadata).init).toEqual({ title: "Beat 0", artist: "purp", artwork: [{ src: "blob:art-0" }] });
    expect(session.playbackState).toBe("playing");
    handlers.get("nexttrack")!({ action: "nexttrack" });
    expect(k.player.state().index).toBe(1);
    expect((session.metadata as Metadata).init.title).toBe("Beat 1");
    handlers.get("pause")!({ action: "pause" });
    expect(session.playbackState).toBe("paused");
    handlers.get("seekto")!({ action: "seekto", seekTime: 12 });
    expect(k.audio.currentTime).toBe(12);
    handlers.get("previoustrack")!({ action: "previoustrack" }); // a 12 s: vuelve al principio de la misma
    expect([k.player.state().index, k.audio.currentTime]).toEqual([1, 0]);
    k.player.setTracks([{ beatId: "b0", title: "Beat 0", artist: "purp" }, { beatId: "b1", title: "Beat 1", artist: "purp", artworkUrl: "blob:art-new" }]);
    expect((session.metadata as Metadata).init.artwork).toEqual([{ src: "blob:art-new" }]);
    k.player.destroy();
    expect([...handlers.values()].every((fn) => fn === null)).toBe(true);
    expect(session.metadata).toBeNull();
  });
});
