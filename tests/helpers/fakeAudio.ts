// Elemento <audio> de prueba para el motor real (useAudio): registra cada instancia, emite play/playing/pause como el navegador y cuenta las
// llamadas (vi.fn). La prueba mueve `currentTime`/`duration` y emite los demás eventos (timeupdate, ended, error…).
import { vi } from "vitest";

export class FakeAudio extends EventTarget {
  static instances: FakeAudio[] = [];
  src = "";
  currentSrc = "";
  currentTime = 0;
  duration = 120;
  volume = 0.75;
  muted = false;
  loop = false;
  preload = "";
  paused = true;
  ended = false;
  readyState = 4;
  error: MediaError | null = null;
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
  });
  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  });
  load = vi.fn();
  removeAttribute = vi.fn((name: string) => {
    if (name === "src") this.src = "";
  });

  constructor() {
    super();
    FakeAudio.instances.push(this);
  }
}
