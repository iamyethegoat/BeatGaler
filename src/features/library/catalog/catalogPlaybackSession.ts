// T14 / V06-B/C/E — Sesión musical por cuenta, independiente del grid (plan B §3; C12-r4 §2 I2 y §5; MATRIZ-V V06 §11).
//  - currentBeat, cola explícita (identidad/versión), repeat y Shuffle viven aquí, nunca en el store de ventana: la evicción de una
//    tarjeta o de un DTO no interrumpe el audio ni pierde IDs de cola. La fuente de audio se arrienda al media manager (refcount `player`).
//  - I2: cola explícita prioritaria en Next/ended; Previous con la canción pasada del 5 % (posición del motor, que la sesión no guarda) hace
//    seek(0) y no consume cola; filtros/sort/columnas no tocan los bytes actuales; el siguiente comando usa los resultados vigentes (vecino
//    de orden en el conjunto o sorteo de la ronda); currentBeat fuera del query: Next empieza por el primero y Previous por el último;
//    query vacío no interrumpe la canción.
//  - Shuffle sin RNG en el cliente (RV2): los sorteos los hace el servidor (ronda persistida). Comandos con `sequence` CAS e
//    idempotencyKey: el retry tras un fallo de transporte repite el MISMO comando (mismo beat, sin consumir otro); un fallo de medios
//    conserva el target reintentable. Filtros nuevos → ronda nueva; revisión nueva → ronda reconstruida preservando consumidos; sort no
//    cambia la ronda. Play directo/cola consumen el miembro (sin doble descuento). Al completar la ronda: repeat-off detiene el avance por
//    ended; repeat-all abre otra ronda (excluyendo la actual si N > 1); Next manual permite nueva ronda; repeat-one repite tras la cola.
//    Historial de lo que sonó (máx. 100) con cursor: en Shuffle Previous retrocede y Next avanza por él antes de sortear (tras Previous,
//    Next vuelve a la canción de la que se salió), sin sortear ni consumir la ronda.
//  - Next sin esperas: sorteo y vecino traen el MASTER (sin pedir el detalle del beat). La canción pedida se publica en `pending` en el
//    mismo instante (título y portada no esperan al audio) y los comandos siguientes parten de ella. El vecino secuencial se pregunta
//    en cuanto se pide una canción; su audio (o el de la cabeza de la cola) se precarga cuando ya suena. En Shuffle no se adelanta nada:
//    sortear consume la ronda. Startup ≤14 referencias (prefetch acotado por el llamador).
//    Teardown explícito en logout/cambio de cuenta.
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { useSyncExternalStore } from "react";
import { playbackFiltersIdentity } from "./catalogQueryIdentity";
import { CatalogApiError, type CatalogOrder, type CatalogQueryFilters, type CatalogSort } from "./catalogApi";
import type { MediaLease } from "./catalogMediaClient";
import { isSharedKey } from "./catalogSharedItems";

export interface PlaybackQuery { filters: CatalogQueryFilters; sort: CatalogSort; order: CatalogOrder; revision: string }
export interface PlaybackTarget { beatId: string; version: string | null; fileId: string | null }
export type RepeatMode = "off" | "all" | "one";
export interface RoundState { roundId: string; setId: string; remaining: number; sequence: string; complete: boolean; stale: boolean }
export interface PlaybackSnapshot {
  accountId: string;
  current: PlaybackTarget | null;
  /** La canción pedida cuyo audio aún carga: es la que se muestra ya, y de la que parten Next y Previous. */
  pending: PlaybackTarget | null;
  source: { url: string; cacheKey: string } | null;
  queue: PlaybackTarget[];
  repeat: RepeatMode;
  shuffle: boolean;
  round: RoundState | null;
  query: PlaybackQuery | null;
  status: "idle" | "loading" | "playing" | "paused" | "ended" | "error";
  lastCommand: { kind: string; key: string; retryable: boolean } | null;
  error: string | null;
}
export interface PlaybackApi {
  startRound(input: { setId: string; currentBeatId: string | null; consumerId: string; fromRoundId?: string | null }): Promise<{ roundId: string; status: string; remaining: number; sequence: string; setId: string }>;
  /** `fileId` = MASTER vigente del beat sorteado (servidores anteriores no lo envían: se resuelve aparte). */
  nextInRound(input: { roundId: string; sequence: string; idempotencyKey: string }): Promise<{ beatId: string | null; version: string | null; fileId?: string | null; remaining: number; sequence: string; roundComplete: boolean; replay?: boolean }>;
  consumeInRound(input: { roundId: string; beatId: string; sequence: string; idempotencyKey: string }): Promise<{ consumed: boolean; remaining: number; sequence: string; roundComplete: boolean }>;
  releaseRound(roundId: string): Promise<unknown>;
  neighbor(input: { setId: string; beatId: string | null; direction: "next" | "previous"; sort: CatalogSort; order: CatalogOrder }): Promise<{ beatId: string | null; version: string | null; fileId?: string | null; member: boolean; total: number; edge?: string }>;
}
export interface PlaybackSessionOptions {
  api: PlaybackApi;
  /** Conjunto READY para el query vigente (preparación visible; compartido con la selección). */
  resolveSet: (query: PlaybackQuery) => Promise<{ setId: string; memberCount: number }>;
  /** Descarta el conjunto en caché del query: el servidor lo dio por obsoleto (revisión/época nuevas) y el siguiente `resolveSet` debe crear uno nuevo. */
  invalidateSet?: (query: PlaybackQuery) => void;
  /** Referencia de audio de un beat (detalle SQL / DTO residente); null si no hay MASTER. */
  resolveFile: (beatId: string) => Promise<{ fileId: string; version: string } | null>;
  /** Media manager (T14 cliente): arrienda la URL de la fuente para el consumidor `player`. `beatId`: un beat compartido (Ola 6) se lee por su permiso. */
  acquireSource: (fileId: string, beatId: string) => Promise<MediaLease>;
  /** Prepara en segundo plano el audio de la siguiente canción conocida (sin arrendar nada); los fallos se ignoran. */
  prefetch?: (fileId: string) => void;
  accountId: () => string;
  consumerId?: string;
  idempotencyKey?: () => string;
}
const PREVIOUS_SEEK_THRESHOLD = 0.05;
/** Ola 6: un beat compartido no está en mis conjuntos; para el servidor es «ninguna canción actual». */
const mine = (beatId: string | null | undefined): string | null => (beatId && !isSharedKey(beatId) ? beatId : null);
const PREFETCH_DELAY_MS = 400; // los clics rápidos no disparan una precarga de audio por clic
const HISTORY_MAX = 100;

export function createCatalogPlaybackSession(options: PlaybackSessionOptions) {
  const { api } = options;
  const newKey = options.idempotencyKey ?? defaultIdempotencyKey;
  const consumerId = options.consumerId ?? `player-${Math.random().toString(36).slice(2, 10)}`;
  const idle = (): PlaybackSnapshot => ({ accountId: options.accountId(), current: null, pending: null, source: null, queue: [], repeat: "off", shuffle: false, round: null, query: null, status: "idle", lastCommand: null, error: null });
  let snapshot = idle();
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of listeners) l(); };
  const set = (patch: Partial<PlaybackSnapshot>) => { snapshot = { ...snapshot, ...patch }; emit(); };
  let lease: MediaLease | null = null;
  let generation = 0;
  let pendingNext: { key: string; roundId: string; sequence: string } | null = null; // mismo comando en el retry
  // Canciones que de verdad sonaron (la más reciente al final); `cursor` señala la actual. Solo los comandos lo tocan (loadSource no lo sabe).
  let history: PlaybackTarget[] = [];
  let cursor = -1;
  // Siguiente vecino ya pedido en segundo plano para la canción mostrada, el query y el repeat vigentes (Next lo usa sin volver a preguntar).
  let upcoming: { beatId: string; query: PlaybackQuery; repeat: RepeatMode; target: Promise<PlaybackTarget | null> } | null = null;
  let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  const assertGen = (g: number) => { if (g !== generation) throw Object.assign(new Error("playback session was torn down"), { code: "SESSION_TORN_DOWN" }); };
  const events: Array<(e: { kind: string; beatId: string | null }) => void> = [];
  const publish = (kind: string, beatId: string) => { for (const fn of events) fn({ kind, beatId }); };
  /** Lo que el usuario ve como canción actual: la pedida si aún carga. */
  const shown = (): PlaybackTarget | null => snapshot.pending ?? snapshot.current;
  /** Deja sin efecto la carga en curso; quien llama publica el estado que sigue. */
  function invalidatePlay(): number {
    snapshot = { ...snapshot, pending: null };
    return ++generation;
  }

  // ---- fuente de audio: arrendada al media manager; un fallo de medios conserva el target. Devuelve lo que quedó sonando (null si no). ----
  async function loadSource(target: PlaybackTarget, g: number): Promise<PlaybackTarget | null> {
    set({ pending: target, status: "loading", error: null });
    lookAhead();
    let file;
    let next: MediaLease;
    try {
      file = target.fileId ? { fileId: target.fileId, version: target.version ?? "" } : await options.resolveFile(target.beatId);
      assertGen(g);
      if (!file) throw new Error("This beat has no audio available.");
      next = await options.acquireSource(file.fileId, target.beatId);
    } catch (error) {
      if (g !== generation) return null;
      set({ current: lease ? snapshot.current : target, pending: null, status: "error", error: error instanceof CatalogApiError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error) });
      publish("unavailable", target.beatId);
      return null;
    }
    if (g !== generation) { next.release(); return null; }
    const prev = lease; lease = next; prev?.release(); // la fuente anterior se libera solo tras tener la nueva (sin huecos ni revocación por evicción)
    const current = { ...target, fileId: file.fileId, version: target.version ?? file.version };
    set({ current, pending: null, source: { url: next.url, cacheKey: next.cacheKey }, status: "playing" });
    publish("play", target.beatId);
    schedulePrefetch();
    return current;
  }
  // El conjunto de resultados está ligado a una revisión del catálogo: si otra sesión/dispositivo la sube, el servidor responde CURSOR_STALE (409).
  // Se descarta el conjunto en caché y se repite UNA vez con uno nuevo sobre la revisión vigente; cualquier otro error (o un segundo CURSOR_STALE) se propaga.
  async function withFreshSet<T>(q: PlaybackQuery, g: number, run: (setInfo: { setId: string; memberCount: number }) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const setInfo = await options.resolveSet(q); assertGen(g);
      try { return await run(setInfo); } catch (error) {
        if (attempt === 0 && error instanceof CatalogApiError && error.code === "CURSOR_STALE") { options.invalidateSet?.(q); continue; }
        throw error;
      }
    }
  }
  // ---- ronda Shuffle (servidor) ----
  async function ensureRound(g: number, { excludeCurrent = true } = {}): Promise<RoundState | null> {
    const q = snapshot.query; if (!q || q.filters.shared) return null; // Ola 6: los conjuntos son solo míos; en «Shared» no se sortea mi biblioteca
    const r = snapshot.round;
    if (r && !r.stale) return r; // completa incluida: el servidor responde beatId null y el comando decide si abre otra ronda
    return withFreshSet(q, g, async (setInfo) => {
      if (setInfo.memberCount === 0) { set({ round: null }); return null; }
      const started = await api.startRound({ setId: setInfo.setId, currentBeatId: excludeCurrent ? mine(shown()?.beatId) : null, consumerId, fromRoundId: r && r.stale ? r.roundId : null }); assertGen(g);
      const round: RoundState = { roundId: started.roundId, setId: started.setId ?? setInfo.setId, remaining: started.remaining, sequence: started.sequence, complete: started.remaining === 0, stale: false };
      set({ round });
      return round;
    });
  }
  async function drawFromRound(g: number): Promise<PlaybackTarget | null | "complete"> {
    const round = await ensureRound(g); assertGen(g); if (!round) return null;
    const cmd = pendingNext && pendingNext.roundId === round.roundId ? pendingNext : { key: newKey(), roundId: round.roundId, sequence: round.sequence };
    pendingNext = cmd; set({ lastCommand: { kind: "next", key: cmd.key, retryable: true } });
    let r;
    try { r = await api.nextInRound({ roundId: cmd.roundId, sequence: cmd.sequence, idempotencyKey: cmd.key }); } catch (error) {
      assertGen(g);
      if (error instanceof CatalogApiError && ["ROUND_STALE", "ROUND_RELEASED", "ROUND_BUILDING"].includes(error.code)) { set({ round: { ...round, stale: error.code === "ROUND_STALE" } }); pendingNext = null; if (error.code === "ROUND_STALE") return drawFromRound(g); }
      if (error instanceof CatalogApiError && error.code === "SEQUENCE_MISMATCH") { set({ round: { ...round, sequence: String(error.detail.current_sequence ?? round.sequence) } }); pendingNext = null; return drawFromRound(g); }
      throw error; // transporte: el comando pendiente se conserva para repetir el MISMO sorteo
    }
    assertGen(g); pendingNext = null;
    set({ round: { ...round, remaining: r.remaining, sequence: r.sequence, complete: r.roundComplete }, lastCommand: { kind: "next", key: cmd.key, retryable: false } });
    if (r.beatId === null) return "complete";
    return { beatId: r.beatId, version: r.version, fileId: r.fileId ?? null };
  }
  async function consumeInRound(beatId: string, g: number): Promise<void> {
    const round = snapshot.round; if (!snapshot.shuffle || !round || round.stale || round.complete || isSharedKey(beatId)) return;
    try { const r = await api.consumeInRound({ roundId: round.roundId, beatId, sequence: round.sequence, idempotencyKey: newKey() }); assertGen(g); set({ round: { ...round, remaining: r.remaining, sequence: r.sequence, complete: r.roundComplete } }); } catch (error) {
      if (g !== generation) return;
      if (error instanceof CatalogApiError && error.code === "SEQUENCE_MISMATCH") set({ round: { ...round, sequence: String(error.detail.current_sequence ?? round.sequence) } });
      else if (error instanceof CatalogApiError && error.code === "ROUND_STALE") set({ round: { ...round, stale: true } });
      else if ((error as { code?: string }).code !== "SESSION_TORN_DOWN") throw error;
    }
  }
  // ---- vecino secuencial sobre el conjunto del query vigente ----
  async function neighbor(direction: "next" | "previous", g: number): Promise<PlaybackTarget | null> {
    const q = snapshot.query; if (!q || q.filters.shared) return null; // Ola 6: «Shared» no sigue por mi biblioteca
    return withFreshSet(q, g, async (setInfo) => {
      if (setInfo.memberCount === 0) return null; // query vacío: no inventa resultados ni interrumpe la canción
      const n = await api.neighbor({ setId: setInfo.setId, beatId: mine(shown()?.beatId), direction, sort: q.sort, order: q.order }); assertGen(g);
      if (n.beatId === null) {
        if (snapshot.repeat === "all") { const wrap = await api.neighbor({ setId: setInfo.setId, beatId: null, direction, sort: q.sort, order: q.order }); assertGen(g); return wrap.beatId ? { beatId: wrap.beatId, version: wrap.version, fileId: wrap.fileId ?? null } : null; }
        return null;
      }
      return { beatId: n.beatId, version: n.version, fileId: n.fileId ?? null };
    });
  }
  // ---- adelanto: solo lo que se conoce sin consumir nada (cabeza de la cola o vecino secuencial); en Shuffle el sorteo consumiría la ronda ----
  /** Pregunta ya por el vecino de la canción mostrada (una consulta ligera): Next cambia de canción sin esperar a la red. */
  function lookAhead(): void {
    upcoming = null;
    const from = shown(); const query = snapshot.query;
    if (!options.prefetch || snapshot.shuffle || !from || !query) return; // sin precarga configurada no se adelanta nada
    const target = neighbor("next", generation);
    target.catch(() => {}); // quien lo use vuelve a preguntar
    upcoming = { beatId: from.beatId, query, repeat: snapshot.repeat, target };
  }
  /** El vecino adelantado, si sigue valiendo para la canción mostrada, el query y el repeat actuales. */
  function knownNeighbor(): Promise<PlaybackTarget | null> | null {
    const u = upcoming;
    return u && u.beatId === shown()?.beatId && u.query === snapshot.query && u.repeat === snapshot.repeat ? u.target : null;
  }
  // El audio de la siguiente se prepara cuando la canción lleva un instante sonando: con clics o Next seguidos solo la última lo precarga.
  function schedulePrefetch(): void {
    if (prefetchTimer !== null) clearTimeout(prefetchTimer);
    const g = generation;
    prefetchTimer = setTimeout(() => { prefetchTimer = null; if (g === generation) prefetchNext(); }, PREFETCH_DELAY_MS);
  }
  function prefetchNext(): void {
    const warm = options.prefetch; if (!warm) return;
    const head = snapshot.queue[0];
    if (head) { if (head.fileId && !isSharedKey(head.beatId)) warm(head.fileId); return; } // Ola 6: lo compartido no se precarga (su permiso se pide al sonar)
    if (!knownNeighbor()) lookAhead(); // cambió el query o el repeat desde que se preguntó
    knownNeighbor()?.then((t) => { if (t?.fileId) warm(t.fileId); }, () => {});
  }
  /** El vecino adelantado; si no vale o falló, se pregunta de nuevo. */
  function nextNeighbor(g: number): Promise<PlaybackTarget | null> {
    const known = knownNeighbor(); upcoming = null;
    const fresh = () => neighbor("next", g);
    return known ? known.catch(fresh) : fresh();
  }
  // ---- historial con cursor ----
  /** Canción nueva (no un paso por el historial): lo que había por delante del cursor se descarta. */
  function remember(played: PlaybackTarget | null): void {
    if (!played || history[cursor]?.beatId === played.beatId) return;
    history = [...history.slice(0, cursor + 1), played].slice(-HISTORY_MAX); cursor = history.length - 1;
  }
  /** Un paso por el historial. El cursor se mueve ya (dos clics seguidos, dos pasos); sin canción actual (se borró) el cursor ya está en la anterior. */
  async function step(delta: 1 | -1): Promise<PlaybackTarget | null> {
    const at = delta < 0 && !snapshot.current ? cursor : cursor + delta;
    const target = history[at]; if (!target) return null;
    cursor = at;
    if (target.beatId !== snapshot.current?.beatId) await loadSource(target, invalidatePlay());
    else if (snapshot.pending) { invalidatePlay(); set({ status: "playing" }); } // de vuelta en la que suena: la pedida ya no hace falta
    return target;
  }

  // ---- comandos ----
  async function play(target: PlaybackTarget): Promise<void> {
    const g = invalidatePlay();
    remember(await loadSource(target, g)); if (g !== generation) return;
    await consumeInRound(target.beatId, g); // intención explícita: puede repetir un ID ya escuchado; se retira de los candidatos
  }
  function enqueue(target: PlaybackTarget): void {
    set({ queue: [...snapshot.queue, target] });
    schedulePrefetch(); // la cabeza de la cola es la siguiente canción
  }
  function dequeue(beatId: string): void { set({ queue: snapshot.queue.filter((t) => t.beatId !== beatId) }); }
  function cancelPendingPlay(isPaused: boolean): void {
    if (!snapshot.pending) return;
    invalidatePlay();
    set({ status: lease ? (isPaused ? "paused" : "playing") : "idle" });
  }
  function confirmTrash(beatId: string): void {
    const kept = (target: PlaybackTarget) => target.beatId !== beatId;
    const queue = snapshot.queue.filter(kept);
    cursor = history.slice(0, cursor + 1).filter(kept).length - 1; history = history.filter(kept); // el cursor queda en la última que sonó y sigue
    upcoming = null;
    const cancelled = snapshot.pending?.beatId === beatId;
    if (cancelled) invalidatePlay();
    if (snapshot.current?.beatId === beatId) {
      const discarded = lease;
      lease = null;
      set({ current: null, source: null, queue, status: snapshot.pending ? "loading" : "idle", error: null });
      if (discarded) {
        publish("release", beatId);
        discarded.release();
      }
    } else {
      set({ queue, ...(cancelled ? { status: lease ? "playing" : "idle" } : {}) });
    }
  }
  async function next({ reason = "manual" }: { reason?: "manual" | "ended" } = {}): Promise<PlaybackTarget | null> {
    const g = generation;
    if (snapshot.queue.length) { const [head, ...rest] = snapshot.queue; set({ queue: rest }); await play(head); return head; }
    if (snapshot.shuffle && cursor + 1 < history.length) return step(1); // vuelve hacia la canción de la que se salió con Previous
    if (snapshot.shuffle) {
      let drawn = await drawFromRound(g); if (g !== generation) return null;
      if (drawn === "complete") {
        if (reason === "ended" && snapshot.repeat !== "all") { set({ status: "ended" }); return null; } // repeat-off: la ronda termina
        // repeat-all o Next manual: nueva ronda (excluye la actual si hay más de un miembro)
        set({ round: null });
        drawn = await drawFromRound(g); if (g !== generation) return null;
        if (drawn === "complete" || drawn === null) { set({ status: "ended" }); return null; }
      }
      if (drawn === null) { if (reason === "ended") set({ status: "ended" }); return null; }
      remember(await loadSource(drawn, invalidatePlay())); return drawn;
    }
    const n = await nextNeighbor(g); if (g !== generation) return null;
    if (!n) { if (reason === "ended") set({ status: "ended" }); return null; }
    remember(await loadSource(n, invalidatePlay())); return n;
  }
  /** `position` = avance (0–1) de la canción en el motor: solo aquí importa. Pasado el 5 %, vuelve al inicio (no consume cola ni ronda);
   *  con otra canción pedida aún cargando, el avance es de la que suena, no de la mostrada: se retrocede desde la mostrada. */
  async function previous(position = 0): Promise<PlaybackTarget | null> {
    const g = generation;
    if (snapshot.current && !snapshot.pending && position > PREVIOUS_SEEK_THRESHOLD) { publish("seek0", snapshot.current.beatId); return snapshot.current; }
    if (snapshot.shuffle) return step(-1); // sin historial no cambia de pista
    const n = await neighbor("previous", g); if (g !== generation || !n) return null;
    remember(await loadSource(n, invalidatePlay())); return n;
  }
  async function ended(): Promise<PlaybackTarget | null> {
    if (snapshot.pending) return null;
    if (snapshot.queue.length) return next({ reason: "ended" }); // la cola tiene prioridad incluso sobre repeat-one
    if (snapshot.repeat === "one" && snapshot.current) { publish("replay", snapshot.current.beatId); return snapshot.current; } // explícito: no reinicia ronda
    return next({ reason: "ended" });
  }
  function setRepeat(mode: RepeatMode): void { set({ repeat: mode }); }
  async function setShuffle(on: boolean): Promise<void> {
    if (on === snapshot.shuffle) return;
    set({ shuffle: on });
    if (!on && snapshot.round) { const r = snapshot.round; set({ round: null }); pendingNext = null; await api.releaseRound(r.roundId).catch(() => {}); }
  }
  /** Filtros nuevos → ronda nueva (el audio actual sigue). Sort o dirección → misma ronda (Shuffle no depende del orden). Revisión → ronda stale (reconstruida al siguiente sorteo). */
  async function setQuery(query: PlaybackQuery): Promise<void> {
    const prev = snapshot.query;
    const filtersChanged = !prev || playbackFiltersIdentity(prev.filters) !== playbackFiltersIdentity(query.filters);
    const revisionChanged = prev !== null && prev.revision !== query.revision;
    set({ query });
    if (filtersChanged && snapshot.round) { const r = snapshot.round; set({ round: null }); pendingNext = null; await api.releaseRound(r.roundId).catch(() => {}); }
    else if (revisionChanged && snapshot.round) set({ round: { ...snapshot.round, stale: true } });
  }
  async function teardown(): Promise<void> {
    invalidatePlay();
    const r = snapshot.round; const l = lease; lease = null; pendingNext = null; history = []; cursor = -1; upcoming = null;
    if (prefetchTimer !== null) { clearTimeout(prefetchTimer); prefetchTimer = null; }
    snapshot = idle();
    emit(); l?.release();
    if (r) await api.releaseRound(r.roundId).catch(() => {});
  }

  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    onEvent(fn: (e: { kind: string; beatId: string | null }) => void) { events.push(fn); return () => { const i = events.indexOf(fn); if (i >= 0) events.splice(i, 1); }; },
    play, enqueue, dequeue, cancelPendingPlay, confirmTrash, next, previous, ended, setRepeat, setShuffle, setQuery, teardown, consumerId,
  });
}
export type CatalogPlaybackSession = ReturnType<typeof createCatalogPlaybackSession>;
/** La canción que muestra la Playbar: la pedida desde el instante del gesto (su audio puede estar cargando); si no, la de la sesión
 *  mientras el motor suena (`enginePlayingId`: sin motor sonando ni carga no hay Playbar). */
export function shownBeatId(snapshot: PlaybackSnapshot, enginePlayingId: string | null): string | null {
  return snapshot.pending?.beatId ?? (enginePlayingId && snapshot.current ? snapshot.current.beatId : enginePlayingId);
}
export function useCatalogPlayback(session: CatalogPlaybackSession): PlaybackSnapshot { return useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot); }
