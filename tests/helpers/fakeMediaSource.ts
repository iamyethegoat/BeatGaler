// MediaSource y ManagedMediaSource en memoria para las pruebas de streaming (visitante y galería del dueño): guardan lo añadido en orden.

class FakeSourceBuffer extends EventTarget {
  updating = false;
  constructor(private readonly log: Uint8Array[]) { super(); }
  appendBuffer(b: Uint8Array) { this.log.push(new Uint8Array(b).slice()); this.updating = true; setTimeout(() => { this.updating = false; this.dispatchEvent(new Event("updateend")); }, 0); }
}
export class FakeMediaSource extends EventTarget {
  static isTypeSupported = (type: string) => type === "audio/mpeg";
  readonly requiresDisableRemotePlayback: boolean = false;
  readyState: "closed" | "open" | "ended" = "closed"; duration = NaN; appended: Uint8Array[] = []; ended = false;
  /** Todo lo añadido, en orden. */
  all() { const o = new Uint8Array(this.appended.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of this.appended) { o.set(p, at); at += p.length; } return o; }
  addSourceBuffer() { return new FakeSourceBuffer(this.appended); }
  endOfStream() { this.readyState = "ended"; this.ended = true; }
  /** Como Safari: ManagedMediaSource no se abre en un audio sin `disableRemotePlayback`. */
  attach(audio: { disableRemotePlayback?: boolean }) { if (this.requiresDisableRemotePlayback && !audio.disableRemotePlayback) return; queueMicrotask(() => { this.readyState = "open"; this.dispatchEvent(new Event("sourceopen")); }); }
}
export class FakeManagedMediaSource extends FakeMediaSource { override readonly requiresDisableRemotePlayback = true; }
