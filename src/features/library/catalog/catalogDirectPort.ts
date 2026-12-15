// E70 — Direct B (Web): puerto del plano de datos navegador ↔ Telegram para el catálogo PostgreSQL.
// El puerto es la ÚNICA costura entre el catálogo y el transporte Direct legacy (Worker mtcute + clave MTProto temporal): catalogTransfer
// (envío) y catalogMediaClient (lectura) solo conocen esta interfaz; las sesiones, recuperación, versiones y confirmaciones siguen en PostgreSQL.
// El navegador nunca recibe bot_token, api_hash ni la clave permanente: solo vincula una clave temporal propia (webTempAuth.ts, sin cambios;
// su handshake corre en el Worker de datos para no bloquear la página).
import { Sha256 } from "./catalogSha256";
import {
  DIRECT_OPEN_TIMEOUT_MS,
  DirectUnavailableError,
  type DirectPort,
  type DirectReadyOptions,
  isLate,
  settleWithin,
  type DirectReadOptions,
  type DirectReadRef,
  type DirectReadResult,
  type DirectSendRequest,
  type DirectSendResult,
} from "./catalogDirectTypes";
import { DirectSendError, RESUMABLE_MIN_BYTES, type DirectFailure } from "./catalogDirectCore";
import { WebTransportWorkerClient } from "../../cloud/webTransportWorkerClient";
import { getActiveWebAccountId } from "../../auth/activeWebAccount";
import { WebTransportController, type WebTransportControlApi, type WebTransportRuntime } from "../../cloud/webTransportController";
import {
  bindWebTransportSession,
  catalogDirectControlRequest,
  renewWebTransportSession,
  type TemporarySessionOptions,
  type WebTransportSession,
  type WebTransportSessionPublic,
} from "../../cloud/webTransportSession";
import { WEB_CATALOG_READ_MAX_BYTES, type WebTransportCatalogReadInput, type WebTransportCatalogReadResult, type WebTransportCatalogSendInput, type WebTransportCatalogSendResult } from "../../cloud/webTransportWorkerProtocol";

export const DIRECT_SESSION_PATH = "/catalog/v1/direct/session";
export const DIRECT_STOP_PATH = "/catalog/v1/direct/session/stop";

/** Runtime mínimo que necesita el puerto (WebTransportWorkerClient lo implementa; los tests inyectan un doble). */
export interface DirectRuntime extends WebTransportRuntime {
  catalogSend(input: WebTransportCatalogSendInput, onProgress?: (progress: { uploadedBytes: number; totalBytes: number }) => void): Promise<WebTransportCatalogSendResult>;
  catalogRead(input: WebTransportCatalogReadInput, requestId?: ReturnType<typeof crypto.randomUUID>, onProgress?: (loadedBytes: number) => void): Promise<WebTransportCatalogReadResult>;
  cancelCatalogRead(targetRequestId: string): void;
  /** Handshake de la clave temporal fuera del hilo de la página (el Worker de datos). Sin él, corre en este hilo. */
  prepareTempAuth?: TemporarySessionOptions["prepareTempAuth"];
  /** true: el runtime calcula el SHA-256 de las lecturas con `hash` según llegan los bytes (WebTransportCatalogReadInput.hash). */
  readonly hashesReads?: boolean;
}

export interface CatalogDirectPortOptions {
  /** Capacidad anunciada por /context (capabilities.direct) y entorno con Worker+WebSocket. */
  enabled: () => boolean;
  runtime?: () => DirectRuntime;
  api?: WebTransportControlApi;
  readyTimeoutMs?: number;
  /** Tope de la espera tras aperturas fallidas seguidas (cada intento reserva sesión y vincula una clave nueva en el Cloud). */
  retryAfterFailureMs?: number;
  now?: () => number;
  /** Solo laboratorio: antelación de la renovación de clave (por defecto 120 s). */
  renewMarginS?: number;
}
export const DIRECT_DEFAULTS = Object.freeze({
  readyTimeoutMs: DIRECT_OPEN_TIMEOUT_MS,
  retryAfterFailureMs: 60_000,
  // Espera tras la 1.ª, 2.ª, 3.ª… apertura fallida seguida (con tope retryAfterFailureMs). Una apertura buena la reinicia.
  retryBackoffMs: Object.freeze([5_000, 15_000, 30_000, 60_000]),
  readChunkAttempts: 4,
  renewMarginS: 120,
});

// Errores de lectura que no cambian al repetir (objeto inexistente, no descargable, rango inválido): no se reintentan.
const PERMANENT_READ_CODES = new Set(["ROUTE_MISSING", "MEDIA_UNAVAILABLE", "TRANSFER_FAILED"]);
const isPermanentReadError = (error: unknown) => PERMANENT_READ_CODES.has(String((error as { code?: unknown } | null)?.code ?? ""));

/** API de control del catálogo: misma máquina de sesión/Worker del legacy, con rutas del catálogo y sin lease, INDEX ni activación. */
export function createCatalogControlApi({ busy, renewMarginS = DIRECT_DEFAULTS.renewMarginS, prepareTempAuth }: {
  /** Hay un envío NO reanudable (archivo pequeño) en curso. */ busy?: () => boolean;
  /** Antelación de la renovación (el LAB la sube para forzar renovaciones durante una transferencia). */ renewMarginS?: number;
  /** Dónde corre el handshake de la clave temporal (el Worker de datos en producción). */ prepareTempAuth?: TemporarySessionOptions["prepareTempAuth"];
} = {}): WebTransportControlApi {
  const startPath: TemporarySessionOptions = { startPath: DIRECT_SESSION_PATH, ...(prepareTempAuth ? { prepareTempAuth } : {}) };
  const unsupported = async (): Promise<never> => { throw new Error("Operation leases are not used by the catalog direct transport."); };
  return {
    reserve: () => catalogDirectControlRequest<WebTransportSessionPublic>(DIRECT_SESSION_PATH, {}),
    bind: (bootstrap) => bindWebTransportSession(bootstrap, startPath),
    // El bot ya es miembro del vault (es el mismo del gateway): no hay MASTER ni invitación; el Worker adquiere el peer por sí mismo.
    activate: async () => ({ activated: true as const, membership: null }),
    heartbeat: async (session: WebTransportSession) => {
      const renewBefore = session.temp_auth.expires_at - renewMarginS;
      // Renovar sustituye el cliente MTProto del Worker SIN cortes: el nuevo se conecta y verifica al lado del vigente y lo releva; las lecturas
      // en curso siguen (en el nuevo si el vínculo invalidó al anterior) y ningún envío empieza a medias. Solo se aplaza unos segundos mientras
      // hay un envío pequeño (no reanudable).
      const needsRenewal = Math.floor(Date.now() / 1000) >= renewBefore && busy?.() !== true;
      return { expired: false, credentialRefresh: needsRenewal ? await renewWebTransportSession(session, startPath) : null };
    },
    authorize: unsupported,
    begin: unsupported,
    end: async () => {},
    stop: async () => { await catalogDirectControlRequest(DIRECT_STOP_PATH, {}).catch(() => {}); },
  };
}

const abortError = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(abortError()); return; }
  const onAbort = () => { clearTimeout(timer); reject(abortError()); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, Math.max(0, ms));
  signal?.addEventListener("abort", onAbort, { once: true });
});

export function createCatalogDirectPort(options: CatalogDirectPortOptions): DirectPort {
  const readyTimeoutMs = options.readyTimeoutMs ?? DIRECT_DEFAULTS.readyTimeoutMs;
  const retryAfterFailureMs = options.retryAfterFailureMs ?? DIRECT_DEFAULTS.retryAfterFailureMs;
  const now = options.now ?? (() => Date.now());
  let runtime: DirectRuntime | null = null;
  let controller: WebTransportController | null = null;
  let opening: Promise<boolean> | null = null;
  let failedAt = 0;
  let failures = 0; // aperturas fallidas seguidas
  let closed = false;
  let smallSends = 0; // envíos no reanudables en curso (los únicos que aplazan la renovación de la clave)
  let sends = 0;

  // Chrome corta los sockets de una página que guarda para «atrás» y lo escribe en la consola con la dirección del proveedor.
  // Se cierran antes; la siguiente lectura abre una sesión nueva. Con una subida en curso no se toca nada: debe poder continuar.
  function suspend(event: PageTransitionEvent): void {
    if (!event.persisted || sends > 0 || !controller) return;
    const c = controller;
    controller = null; runtime = null; opening = null;
    c.abandon();
  }
  if (typeof window !== "undefined") window.addEventListener("pagehide", suspend);

  function build(): { controller: WebTransportController; runtime: DirectRuntime } {
    if (!runtime || !controller) {
      const make = options.runtime;
      if (!make) throw new DirectUnavailableError("UNSUPPORTED", "no direct runtime configured");
      const r = make();
      runtime = r;
      const prepareTempAuth = typeof r.prepareTempAuth === "function" ? (dcId: number) => r.prepareTempAuth!(dcId) : undefined;
      controller = new WebTransportController(r, options.api ?? createCatalogControlApi({ busy: () => smallSends > 0, renewMarginS: options.renewMarginS, prepareTempAuth }), { startupMessageIds: [] });
    }
    return { controller, runtime };
  }

  /**
   * La sesión que vale AHORA: la del controlador vivo. Si el controlador la soltó (caducidad, renovación fallida, cierre por seguridad), no se
   * sigue usando una copia vieja: la siguiente operación pasa por una apertura con plazo.
   */
  function liveSession(): WebTransportSession | null {
    return controller?.currentSession ?? null;
  }

  function cooldownRemaining(): number {
    if (!failures) return 0;
    const steps = DIRECT_DEFAULTS.retryBackoffMs;
    const wait = Math.min(retryAfterFailureMs, steps[Math.min(failures, steps.length) - 1]);
    return Math.max(0, failedAt + wait - now());
  }

  async function open(): Promise<boolean> {
    const { controller: c } = build();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DirectUnavailableError("SESSION", "direct session timed out")), readyTimeoutMs); });
      await Promise.race([c.connect(), guard]);
      if (controller !== c) return false;
      await Promise.race([c.waitForVaultPeerReady(), guard]);
      if (controller !== c || !c.currentSession) return false;
      failures = 0; failedAt = 0;
      return true;
    } catch {
      if (controller !== c) return false; // suspendida a medias: no cuenta como fallo
      failedAt = now(); failures += 1;
      // La sesión a medias no se reutiliza: el siguiente intento (tras la espera) empieza limpio. Si el cierre ordenado queda colgado (una
      // apertura que no responde), se corta el Worker en el acto: la apertura fallida termina YA y no bloquea las siguientes. Cualquier aviso
      // tardío al servidor llega antes de que acabe la espera tras el fallo (≥ 5 s), nunca encima de una sesión nueva.
      if (isLate(await settleWithin(c.disconnect().catch(() => {}), 1_000))) c.abandon();
      if (controller === c) { runtime = null; controller = null; }
      return false;
    } finally { if (timer) clearTimeout(timer); }
  }

  async function ready(signal?: AbortSignal, readyOptions?: DirectReadyOptions): Promise<boolean> {
    if (closed || !options.enabled()) return false;
    if (signal?.aborted) throw abortError();
    if (liveSession()) return true;
    const started = Date.now();
    const budget = readyOptions?.maxWaitMs;
    if (!opening) {
      const wait = cooldownRemaining();
      if (wait > 0) {
        // Tras un fallo reciente no se abre otra vez enseguida (sin tormenta de reintentos); una espera acotada que la cubre la aguarda.
        if (budget == null || wait > budget) return false;
        await sleep(wait, signal);
        if (closed || !options.enabled()) return false;
        if (liveSession()) return true;
        if (!opening && cooldownRemaining() > 0) return false;
      }
      if (!opening) opening = open().finally(() => { opening = null; });
    }
    const pending = opening;
    if (budget == null) return pending;
    // Espera acotada: la apertura continúa en segundo plano; el llamador informa del error (nunca hay otro transporte).
    const settled = await settleWithin(pending, Math.max(0, budget - (Date.now() - started)));
    return isLate(settled) ? false : settled;
  }

  async function requireSession(): Promise<{ runtime: DirectRuntime; session: WebTransportSession }> {
    if (!(await ready())) throw new DirectUnavailableError("SESSION");
    const s = liveSession();
    if (!runtime || !s) throw new DirectUnavailableError("SESSION");
    return { runtime, session: s };
  }

  /**
   * Tras un trozo fallido: espera acotada a que la sesión vuelva a estar lista. Con sesión viva (p. ej. verificación pendiente tras renovar)
   * se espera a esa verificación; si la sesión se soltó o el runtime cambió, se reabre por la vía con plazo y espera tras fallos.
   */
  async function recoverRead(previous: DirectRuntime, signal?: AbortSignal): Promise<DirectRuntime> {
    const c = controller;
    if (runtime === previous && c && c.currentSession) {
      const verified = await settleWithin(c.waitForVaultPeerReady().then(() => true, () => false), readyTimeoutMs);
      if (signal?.aborted) throw abortError();
      if (verified === true && runtime === previous && liveSession()) return previous;
    }
    if (!(await ready(signal, { maxWaitMs: readyTimeoutMs })) || !runtime) throw new DirectUnavailableError("SESSION");
    return runtime;
  }

  async function send(input: DirectSendRequest, opts: { signal?: AbortSignal; onProgress?: (uploadedBytes: number, totalBytes: number) => void } = {}): Promise<DirectSendResult> {
    const { runtime: r, session: s } = await requireSession();
    // El chat del ticket debe ser el del vault de la sesión: nunca se envía a otro destino por un valor del servidor mal formado.
    if (String(s.chat_id) !== String(input.chatId)) throw new DirectSendError({ kind: "PERMANENT", code: "CHAT_MISMATCH", retryAfterMs: 0 });
    if (opts.signal?.aborted) throw abortError();
    const small = input.size < RESUMABLE_MIN_BYTES; // los grandes suben por partes reanudables y no necesitan aplazar la renovación
    if (small) smallSends++;
    sends++;
    try {
      return await r.catalogSend({ file: input.blob, filename: input.filename, mime: input.mime, caption: input.caption, randomId: input.randomId, size: input.size },
        opts.onProgress ? (p) => opts.onProgress!(p.uploadedBytes, p.totalBytes) : undefined);
    } catch (error) {
      const failure = (error as { failure?: DirectFailure } | null)?.failure;
      if (failure) throw new DirectSendError(failure, error instanceof Error ? error.message : undefined);
      // El Worker murió o se perdió la respuesta: el efecto pudo ocurrir. Fail-closed.
      throw new DirectSendError({ kind: "UNCERTAIN", code: "WORKER_LOST", retryAfterMs: 60_000 }, error instanceof Error ? error.message : undefined);
    } finally { sends--; if (small) smallSends--; }
  }

  async function read(ref: DirectReadRef, opts: DirectReadOptions = {}): Promise<DirectReadResult> {
    let { runtime: r, session: s } = await requireSession();
    if (String(s.chat_id) !== String(ref.chatId)) throw new DirectUnavailableError("SESSION", "reference belongs to another chat");
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const length = opts.length == null ? ref.size - offset : Math.min(Math.floor(opts.length), ref.size - offset);
    if (length <= 0) return { blob: new Blob([]), sha256: null };
    const wantHash = opts.hash === true && offset === 0 && length === ref.size;
    // El SHA-256 se calcula en el Worker según llegan los bytes (sin bloquear la página). Mismo rigor: cubre exactamente los bytes devueltos,
    // en orden y sin huecos; si algo no encaja (Worker reiniciado, recorte) no hay resumen y el llamador lo calcula sobre los bytes.
    const hashSession = wantHash && r.hashesReads === true ? crypto.randomUUID() : null;
    const hasher = wantHash && !hashSession ? new Sha256() : null;
    let workerDigest: string | null = null; let trimmed = false;
    const priority = opts.priority === "audio" ? "audio" as const : undefined;
    // Un solo trozo (lo habitual: ≤ 16 MiB) se devuelve también como bytes, sin pasar por Blob. Con varios, E77: el resultado se acumula como
    // Blob encadenado, no como una lista de búferes: un archivo grande (PROJECT) no queda entero en la memoria de JavaScript.
    let first: Uint8Array | null = null; let acc: Blob | null = null; let got = 0;
    // El Worker exige desplazamientos alineados a 4 KiB: se pide desde el límite inferior y se recorta el inicio.
    let position = Math.floor(offset / 4096) * 4096; let skip = offset - position;
    let reported = 0;
    const report = (value: number) => { if (value > reported) { reported = value; opts.onProgress?.(value, length); } };
    const activeIds = new Set<string>();
    const onAbort = () => { for (const id of activeIds) r.cancelCatalogRead(id); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (got < length) {
        if (opts.signal?.aborted) throw abortError();
        const remaining = length - got + skip;
        const ask = Math.min(WEB_CATALOG_READ_MAX_BYTES, remaining);
        const input: WebTransportCatalogReadInput = {
          messageId: ref.messageId, offset: position, length: ask,
          ...(priority ? { priority } : {}),
          ...(hashSession ? { hash: { session: hashSession, final: ask === remaining } } : {}),
        };
        const base = got; const skipped = skip;
        const onChunkProgress = opts.onProgress ? (loaded: number) => report(Math.min(length, base + Math.max(0, loaded - skipped))) : undefined;
        let result: WebTransportCatalogReadResult | null = null;
        // E78: un trozo que falla (corte de red o sustitución del cliente) se REPITE tras esperar (con plazo) a que la sesión vuelva a estar
        // lista; la lectura continúa donde iba (nunca se vuelve a pedir lo ya recibido). Lo que no cambia al repetir no se repite.
        for (let attempt = 1; result === null; attempt++) {
          // Cada intento es una petición nueva: una respuesta tardía del intento anterior nunca se confunde con esta.
          const requestId = crypto.randomUUID(); activeIds.add(requestId);
          try { result = await r.catalogRead(input, requestId, onChunkProgress); } catch (error) {
            if (opts.signal?.aborted) throw abortError();
            if (attempt >= DIRECT_DEFAULTS.readChunkAttempts || closed || isPermanentReadError(error)) throw error;
            await sleep(300 * attempt, opts.signal);
            r = await recoverRead(r, opts.signal); // la sesión se suspendió o se rehízo: se sigue con la nueva
          } finally { activeIds.delete(requestId); }
        }
        const returned = result.buffer.byteLength;
        let bytes = new Uint8Array(result.buffer);
        if (skip) { bytes = bytes.subarray(Math.min(skip, bytes.length)); skip = 0; }
        if (bytes.length > length - got) { bytes = bytes.subarray(0, length - got); trimmed = true; }
        if (!bytes.length) break;
        if (hashSession && input.hash?.final) workerDigest = typeof result.sha256 === "string" ? result.sha256 : null;
        if (acc) acc = new Blob([acc, bytes as BlobPart]);
        else if (first) { acc = new Blob([first as BlobPart, bytes as BlobPart]); first = null; }
        else first = bytes;
        hasher?.update(bytes); got += bytes.length; position += returned; report(got);
        if (returned < ask) break; // el Worker devolvió menos de lo pedido (fin de objeto): lo que falte se detecta abajo como lectura corta
      }
    } finally { opts.signal?.removeEventListener("abort", onAbort); }
    if (got < length) throw new DirectUnavailableError("SESSION", `short read: ${got} of ${length} bytes`);
    const sha256 = hasher ? hasher.digestHex() : hashSession && !trimmed ? workerDigest : null;
    if (acc || !first) return { blob: acc ?? new Blob([]), sha256 };
    const single: Uint8Array = first;
    let blob: Blob | null = null;
    return { get blob() { return (blob ??= new Blob([single as BlobPart])); }, sha256, bytes: single };
  }

  async function close(): Promise<void> {
    closed = true;
    if (typeof window !== "undefined") window.removeEventListener("pagehide", suspend);
    const c = controller; const r = runtime;
    controller = null; runtime = null; opening = null;
    await c?.disconnect().catch(() => {});
    await r?.shutdown().catch(() => {});
  }

  return Object.freeze({ ready, send, read, close });
}

export * from "./catalogDirectTypes";

let prewarmedRuntime: { owner: { accountId: string | null }; client: WebTransportWorkerClient } | null = null;

/** El Worker se crea sin sesión. El login completa la identidad cuando Cloud la confirma. */
export function prewarmDirectRuntime(owner: { accountId: string | null }): void {
  // Un nuevo intento puede retomar el Worker de un login fallido, sin reasignar una cuenta ya confirmada.
  if (prewarmedRuntime?.owner.accountId) return;
  const client = prewarmedRuntime?.client ?? new WebTransportWorkerClient();
  client.prewarm();
  prewarmedRuntime = { owner, client };
}

export async function discardPrewarmedDirectRuntime(): Promise<void> {
  const pending = prewarmedRuntime;
  prewarmedRuntime = null;
  await pending?.client.shutdown();
}

/** Puerto real del navegador: Worker mtcute existente + control de sesión del catálogo. Se carga de forma diferida (catalogDirectTypes.createLazyDirectPort). */
export function createWebDirectPort(): DirectPort {
  // Solo desarrollo (LAB): VITE_CATALOG_LAB_RENEW_MARGIN_S adelanta la renovación de la clave para ejercitar la reanudación con archivos pequeños.
  // (también `localStorage["bg:lab:renew-margin-s"]`, para que una sonda la fije solo en su propio perfil de navegador).
  const labStored = (() => { try { return localStorage.getItem("bg:lab:renew-margin-s"); } catch { return null; } })();
  const labMargin = import.meta.env.DEV ? Number(import.meta.env.VITE_CATALOG_LAB_RENEW_MARGIN_S ?? labStored) : NaN;
  return createCatalogDirectPort({
    enabled: () => true,
    runtime: () => {
      const pending = prewarmedRuntime;
      if (pending?.owner.accountId && pending.owner.accountId === getActiveWebAccountId()) {
        prewarmedRuntime = null;
        return pending.client as unknown as DirectRuntime;
      }
      void discardPrewarmedDirectRuntime().catch(() => {});
      return new WebTransportWorkerClient() as unknown as DirectRuntime;
    },
    ...(Number.isFinite(labMargin) && labMargin > 0 ? { renewMarginS: labMargin } : {}),
  });
}
