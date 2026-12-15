// Monitor de rendimiento siempre activo y casi sin coste. Guarda los últimos bloqueos de la página (≥100 ms) con el contexto de ese momento y
// la latencia de las últimas reproducciones; se conserva en este navegador (también el de la visita anterior, para los bloqueos que acaban en
// una recarga). Sin botón ni ajuste (decisión del propietario): se consulta escribiendo `beatgalerreport` en la consola del navegador, que
// devuelve el informe como texto e intenta copiarlo al portapapeles. Nunca escribe en la consola por sí mismo y no nombra al proveedor de
// almacenamiento (Galer Cloud).
//  - Chrome/Edge: PerformanceObserver `long-animation-frame` (qué script ocupó el fotograma). Sin él: `longtask` (si existe) + un reloj de 1 s
//    que mide el retraso del bucle de eventos (pestaña visible).
//  - Contexto: pestaña visible, Playbar montada, memoria JS (si el navegador la da) y las fuentes registradas (medios, prefijos, MAIN…).

type Snapshot = Record<string, unknown>;
interface FreezeEvent { at: number; kind: "frame" | "task" | "drift"; ms: number; blockingMs?: number; renderMs?: number; scripts?: Array<{ invoker: string; source: string; fn: string; ms: number; layoutMs?: number }>; ctx: Snapshot }
export interface PlayRecord { at: number; beat: string; mode?: "stream" | "recent" | "full"; accessMs?: number; prefix?: "hit" | "miss" | "none"; firstAppendMs?: number; playingMs?: number; error?: string }
interface Saved { v: 1; savedAt: number; startedAt: number; events: FreezeEvent[]; plays: PlayRecord[] }

const STORAGE_KEY = "beatgaler:perf-report:v1";
const MIN_MS = 100;
const MAX_EVENTS = 50;
const MAX_PLAYS = 20;
const PERSIST_EVERY_MS = 10_000;
const DRIFT_TICK_MS = 1000;
const PROVIDER_WORDS = /telegram|mtproto|mtcute/gi;

const sources = new Map<string, () => Snapshot>();
const events: FreezeEvent[] = [];
const plays: Array<PlayRecord & { t0: number }> = [];
let previousRaw: string | null = null; // informe de la visita anterior, sin parsear hasta que se pide
let installed = false;
let dirty = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
const startedAt = Date.now();

const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const round = (ms: number) => Math.round(ms);
const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
const fileOf = (url: string) => { const clean = String(url || "").split(/[?#]/)[0]; return clean.slice(clean.lastIndexOf("/") + 1) || clean; };
const push = <T,>(list: T[], item: T, max: number) => { list.push(item); if (list.length > max) list.splice(0, list.length - max); };

/** Una fuente de contexto (p. ej. métricas del cliente de medios). Se lee solo cuando ocurre un bloqueo o al pedir el informe. */
export function registerPerfSource(name: string, read: () => Snapshot): () => void {
  sources.set(name, read);
  return () => { if (sources.get(name) === read) sources.delete(name); };
}

function context(): Snapshot {
  const out: Snapshot = { visible: visible(), playbar: typeof document !== "undefined" && Boolean(document.querySelector(".bg-playbar")) };
  const memory = (typeof performance !== "undefined" ? (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory : undefined);
  if (memory) { out.heapMB = round(memory.usedJSHeapSize / 1048576); out.heapLimitMB = round(memory.jsHeapSizeLimit / 1048576); }
  for (const [name, read] of sources) { try { out[name] = read(); } catch { /* una fuente rota no impide el informe */ } }
  return out;
}

/** Hay algo nuevo: se guarda como mucho a los 10 s (sin temporizador mientras no pasa nada). */
function markDirty(): void {
  dirty = true;
  if (installed && persistTimer === null) persistTimer = setTimeout(() => { persistTimer = null; persist(); }, PERSIST_EVERY_MS);
}

function record(event: Omit<FreezeEvent, "at" | "ctx">): void {
  if (event.ms < MIN_MS) return;
  push(events, { at: Date.now(), ...event, ctx: context() }, MAX_EVENTS);
  markDirty();
}

export interface PlayNote { set(patch: Partial<Omit<PlayRecord, "at">>): void; /** Milisegundos desde que empezó. */ elapsed(): number }
/** Empieza el registro de una reproducción (concesión, prefijo, primer trozo); el evento `playing` del audio cierra su latencia. */
export function notePlay(): PlayNote {
  const entry: PlayRecord & { t0: number } = { at: Date.now(), beat: "", t0: clock() };
  push(plays, entry, MAX_PLAYS);
  markDirty();
  return { set(patch) { Object.assign(entry, patch); markDirty(); }, elapsed: () => round(clock() - entry.t0) };
}

function onAudioPlaying(event: Event): void {
  const beatId = (event as CustomEvent<{ beatId?: string }>).detail?.beatId;
  for (let i = plays.length - 1; i >= 0; i--) {
    const p = plays[i];
    if (p.beat !== beatId) continue;
    if (p.playingMs === undefined) { p.playingMs = round(clock() - p.t0); markDirty(); }
    return;
  }
}

const publicPlays = (): PlayRecord[] => plays.map(({ t0: _t0, ...p }) => p);

function persist(): void {
  if (!dirty) return;
  dirty = false;
  try {
    const saved: Saved = { v: 1, savedAt: Date.now(), startedAt, events, plays: publicPlays() };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch { /* sin almacenamiento (privado, cuota): el informe sigue en memoria */ }
}

function observe(type: string, onEntry: (entry: PerformanceEntry) => void): boolean {
  try {
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) onEntry(entry); }).observe({ type, buffered: true } as PerformanceObserverInit);
    return true;
  } catch { return false; }
}

interface LoafScript { invoker?: string; sourceURL?: string; sourceFunctionName?: string; duration: number; forcedStyleAndLayoutDuration?: number }
interface LoafEntry extends PerformanceEntry { blockingDuration?: number; renderStart?: number; scripts?: LoafScript[] }

function onFrame(entry: PerformanceEntry): void {
  const e = entry as LoafEntry;
  if (e.duration < MIN_MS) return;
  const end = e.startTime + e.duration;
  const scripts = [...(e.scripts ?? [])].sort((a, b) => b.duration - a.duration).slice(0, 3).map((s) => ({
    invoker: String(s.invoker ?? ""), source: fileOf(String(s.sourceURL ?? "")), fn: String(s.sourceFunctionName ?? ""), ms: round(s.duration),
    ...(s.forcedStyleAndLayoutDuration ? { layoutMs: round(s.forcedStyleAndLayoutDuration) } : {}),
  }));
  record({ kind: "frame", ms: round(e.duration), blockingMs: e.blockingDuration !== undefined ? round(e.blockingDuration) : undefined, renderMs: e.renderStart ? round(end - e.renderStart) : undefined, scripts });
}

// Solo con la pestaña visible (oculta, el navegador frena los temporizadores y no hay nada que medir).
function startDriftClock(): void {
  let timer: ReturnType<typeof setTimeout> | null = null; let expected = 0;
  const schedule = () => { expected = clock() + DRIFT_TICK_MS; timer = setTimeout(tick, DRIFT_TICK_MS); };
  function tick(): void { timer = null; if (!visible()) return; record({ kind: "drift", ms: round(clock() - expected) }); schedule(); }
  const sync = () => { if (visible()) { if (timer === null) schedule(); } else if (timer !== null) { clearTimeout(timer); timer = null; } };
  if (typeof document === "undefined") return;
  document.addEventListener("visibilitychange", sync);
  sync();
}

const time = (at: number) => new Date(at).toISOString().slice(11, 23);
const ctxLine = (ctx: Snapshot) => Object.entries(ctx).map(([k, v]) => `${k}=${typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}`).join(" ");
function eventLines(list: readonly FreezeEvent[]): string[] {
  return [...list].reverse().map((e) => {
    const head = `  ${time(e.at)}  ${e.kind} ${e.ms} ms${e.blockingMs !== undefined ? ` (blocking ${e.blockingMs} ms)` : ""}${e.renderMs !== undefined ? ` render ${e.renderMs} ms` : ""}`;
    const scripts = (e.scripts ?? []).map((s) => `${s.invoker || "?"}${s.fn ? ` ${s.fn}` : ""}${s.source ? ` @${s.source}` : ""} ${s.ms} ms${s.layoutMs ? ` (layout ${s.layoutMs} ms)` : ""}`).join(" | ");
    return `${head}${scripts ? `\n      scripts: ${scripts}` : ""}\n      ${ctxLine(e.ctx)}`;
  });
}
function playLines(list: readonly PlayRecord[]): string[] {
  return [...list].reverse().map((p) => `  ${time(p.at)}  beat=${p.beat.slice(0, 12)} ${p.mode ?? "?"} access=${p.accessMs ?? "?"}ms prefix=${p.prefix ?? "?"} firstAppend=${p.firstAppendMs ?? "-"}ms playing=${p.playingMs ?? "-"}ms${p.error ? ` error=${p.error}` : ""}`);
}
/** Un apartado del informe (bloqueos o reproducciones, de esta visita o de la anterior). */
const section = <T,>(title: string, list: readonly T[], lines: (list: readonly T[]) => string[]) => [title, ...(list.length ? lines(list) : ["  none"])];
function readPrevious(): Saved | null {
  try {
    const saved = previousRaw ? (JSON.parse(previousRaw) as Saved) : null;
    return saved?.v === 1 && Array.isArray(saved.events) && Array.isArray(saved.plays) ? saved : null;
  } catch { return null; }
}

/** El informe completo (texto legible + JSON), sin el nombre del proveedor de almacenamiento. */
export function buildPerfReport(): string {
  const now = Date.now();
  const current = { startedAt, events, plays: publicPlays() };
  const previous = readPrevious();
  const lines = [
    "BeatGaler performance report",
    `generated ${new Date(now).toISOString()} · page ${typeof location !== "undefined" ? location.pathname : "?"} · open ${round((now - startedAt) / 1000)} s`,
    `browser ${typeof navigator !== "undefined" ? navigator.userAgent : "?"}`,
    `now: ${ctxLine(context())}`,
    "",
    ...section(`Freezes ≥${MIN_MS} ms, newest first (${events.length}):`, events, eventLines),
    "",
    ...section(`Plays, newest first (${plays.length}):`, current.plays, playLines),
  ];
  if (previous) lines.push("", `Previous visit (saved ${new Date(previous.savedAt).toISOString()}):`,
    ...section(`Freezes (${previous.events.length}):`, previous.events, eventLines), ...section(`Plays (${previous.plays.length}):`, previous.plays, playLines));
  lines.push("", "JSON:", JSON.stringify({ current, previous }));
  return lines.join("\n").replace(PROVIDER_WORDS, "galer-cloud");
}

/** Se instala una vez al arrancar (main.tsx). Tolera navegadores sin PerformanceObserver ni almacenamiento. */
export function installPerfMonitor(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  try { previousRaw = window.localStorage.getItem(STORAGE_KEY); } catch { previousRaw = null; }
  const types = typeof PerformanceObserver !== "undefined" ? PerformanceObserver.supportedEntryTypes ?? [] : [];
  if (!(types.includes("long-animation-frame") && observe("long-animation-frame", onFrame))) {
    if (types.includes("longtask")) observe("longtask", (e) => record({ kind: "task", ms: round(e.duration) }));
    startDriftClock();
  }
  window.addEventListener("beatgaler:audio-playing", onAudioPlaying);
  window.addEventListener("pagehide", persist);
  if (dirty) markDirty();
  Object.defineProperty(window, "beatgalerreport", {
    configurable: true, enumerable: false,
    get() {
      const text = buildPerfReport();
      try { void navigator.clipboard?.writeText(text)?.catch(() => {}); } catch { /* sin portapapeles: el texto se devuelve igual */ }
      return text;
    },
  });
}
