// E70 — Direct B (Web): puerto del plano de datos navegador ↔ Telegram para el catálogo PostgreSQL.
// El puerto es la ÚNICA costura entre el catálogo y el transporte Direct (Worker mtcute + clave MTProto temporal): catalogTransfer
// (envío) y catalogMediaClient (lectura) solo conocen esta interfaz; las sesiones, recuperación, versiones y confirmaciones siguen en PostgreSQL.
// El navegador nunca recibe bot_token, api_hash ni la clave permanente: solo vincula una clave temporal propia (webTempAuth.ts, sin cambios;
// su handshake corre en el Worker de datos para no bloquear la página).
import {
  DIRECT_OPEN_TIMEOUT_MS,
  DirectUnavailableError,
  type DirectPort,
  type DirectLease,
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
import { CIPHER_CHUNK_BYTES, PLAIN_CHUNK_BYTES } from "./catalogFileCipher";
import { WebTransportWorkerClient } from "../../cloud/webTransportWorkerClient";
import { abortError, sleep } from "../../../lib/async";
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
const DIRECT_STOP_PATH = "/catalog/v1/direct/session/stop";

export async function stopCatalogDirectSession(sessionId: string): Promise<void> {
  await catalogDirectControlRequest(DIRECT_STOP_PATH, { sessionId }, { keepalive: true }).catch(() => {});
}

/** Keep an upload alive if the browser is placing the page in its back/forward cache. */
export function releaseDirectOnPageHide(release: () => void, hasUploads: () => boolean): () => void {
  const hide = (event: PageTransitionEvent) => {
    if (!event.persisted || !hasUploads()) release();
  };
  if (typeof window === "undefined") return () => {};
  window.addEventListener("pagehide", hide);
  return () => window.removeEventListener("pagehide", hide);
}

/** Runtime mínimo que necesita el puerto (WebTransportWorkerClient lo implementa; los tests inyectan un doble). */
export interface DirectRuntime extends WebTransportRuntime {
  catalogSend(input: WebTransportCatalogSendInput, onProgress?: (progress: { uploadedBytes: number; totalBytes: number }) => void): Promise<WebTransportCatalogSendResult>;
  catalogRead(input: WebTransportCatalogReadInput, requestId?: ReturnType<typeof crypto.randomUUID>, onProgress?: (loadedBytes: number) => void): Promise<WebTransportCatalogReadResult>;
  cancelCatalogRead(targetRequestId: string): void;
  /** Handshake de la clave temporal fuera del hilo de la página (el Worker de datos). */
  prepareTempAuth: TemporarySessionOptions["prepareTempAuth"];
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
  // Un cajón cuyo peer no se resuelve (PEER_NOT_RESOLVED) gasta en el Worker el plazo entero de la resolución: un solo reintento, que vuelve a
  // resolverlo, y después el error.
  peerReadAttempts: 2,
  renewMarginS: 120,
});

// Errores de lectura que no cambian al repetir (objeto inexistente, no descargable, rango inválido, otro objeto que el del catálogo, bytes que
// no pasan BGE1): no se reintentan. DECRYPT_FAILED nunca se repite en silencio.
const PERMANENT_READ_CODES = new Set(["ROUTE_MISSING", "MEDIA_UNAVAILABLE", "TRANSFER_FAILED", "MEDIA_MISMATCH", "DECRYPT_FAILED"]);
/** Datos en claro de una llamada al Worker: como mucho 256 trozos BGE1 (WEB_CATALOG_READ_MAX_BYTES cifrados). */
const READ_BLOCK_PLAIN_BYTES = (WEB_CATALOG_READ_MAX_BYTES / CIPHER_CHUNK_BYTES) * PLAIN_CHUNK_BYTES;
const readErrorCode = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? "");

/** API de control del catálogo: reserva y vínculo de la clave temporal por las rutas del catálogo (sin lease, INDEX ni activación). */
export function createCatalogControlApi({ busy, renewMarginS = DIRECT_DEFAULTS.renewMarginS, prepareTempAuth }: {
  /** Hay un envío NO reanudable (archivo pequeño) en curso. */ busy?: () => boolean;
  /** Antelación de la renovación (el LAB la sube para forzar renovaciones durante una transferencia). */ renewMarginS?: number;
  /** Dónde corre el handshake de la clave temporal (el Worker de datos). */ prepareTempAuth: TemporarySessionOptions["prepareTempAuth"];
}): WebTransportControlApi {
  const sessionOptions: TemporarySessionOptions = { startPath: DIRECT_SESSION_PATH, prepareTempAuth };
  return {
    reserve: () => catalogDirectControlRequest<WebTransportSessionPublic>(DIRECT_SESSION_PATH, {}),
    // El bot ya es miembro de sus cajones: no hay MASTER ni invitación; el Worker adquiere los peers por sí mismo.
    bind: (bootstrap) => bindWebTransportSession(bootstrap, sessionOptions),
    renew: async (session: WebTransportSession) => {
      // Renovar sustituye el cliente MTProto del Worker SIN cortes: el nuevo se conecta y verifica al lado del vigente y lo releva; las lecturas
      // en curso siguen (en el nuevo si el vínculo invalidó al anterior) y ningún envío empieza a medias. Solo se aplaza unos segundos mientras
      // hay un envío pequeño (no reanudable).
      const due = Math.floor(Date.now() / 1000) >= session.temp_auth.expires_at - renewMarginS && busy?.() !== true;
      return due ? renewWebTransportSession(session, sessionOptions) : null;
    },
    // `keepalive`: también se manda al salir de la página y tiene que llegar con ella ya cerrada.
    stop: stopCatalogDirectSession,
  };
}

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

  // La página se va: se suelta el arriendo en el servidor (si no, cada recarga deja uno vivo hasta caducar y ocho seguidas agotan el tope por
  // usuario: 429 SESSION_LEASE_LIMIT) y se corta el Worker. Chrome corta además los sockets de una página que guarda para «atrás» y lo
  // escribe en la consola con la dirección del proveedor: se cierran antes. Si la página vuelve, la siguiente lectura abre una sesión nueva.
  // Guardada para «atrás» con una subida en curso no se toca nada: debe poder continuar.
  const removePageHide = releaseDirectOnPageHide(() => {
    if (!controller) return;
    const c = controller;
    controller = null; runtime = null; opening = null;
    c.leave();
  }, () => sends > 0);

  function build(): { controller: WebTransportController; runtime: DirectRuntime } {
    if (!runtime || !controller) {
      const make = options.runtime;
      if (!make) throw new DirectUnavailableError("UNSUPPORTED", "no direct runtime configured");
      const r = make();
      runtime = r;
      controller = new WebTransportController(r, options.api ?? createCatalogControlApi({
        busy: () => smallSends > 0, renewMarginS: options.renewMarginS, prepareTempAuth: r.prepareTempAuth.bind(r),
      }));
    }
    return { controller, runtime };
  }

  // La sesión que vale es siempre `controller?.currentSession` (la del controlador vivo). Si el controlador la soltó (caducidad, renovación
  // fallida, cierre por seguridad), no se sigue usando una copia vieja: la siguiente operación pasa por una apertura con plazo.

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
    if (controller?.currentSession) return true;
    const started = Date.now();
    const budget = readyOptions?.maxWaitMs;
    // Tras un fallo reciente no se abre otra vez enseguida (sin tormenta de reintentos); una espera acotada que cubre la pausa la aguarda. Se
    // vuelve a medir tras dormir: el temporizador puede despertar 1 ms antes que el reloj, y otra apertura pudo fallar entretanto.
    for (let wait = opening ? 0 : cooldownRemaining(); wait > 0; wait = opening ? 0 : cooldownRemaining()) {
      if (budget == null || wait > budget - (Date.now() - started)) return false;
      await sleep(wait, signal);
      if (closed || !options.enabled()) return false;
      if (controller?.currentSession) return true;
    }
    if (!opening) opening = open().finally(() => { opening = null; });
    const pending = opening;
    if (budget == null) return pending;
    // Espera acotada: la apertura continúa en segundo plano; el llamador informa del error (nunca hay otro transporte).
    const settled = await settleWithin(pending, Math.max(0, budget - (Date.now() - started)));
    return isLate(settled) ? false : settled;
  }

  async function requireRuntime(): Promise<DirectRuntime> {
    if (!(await ready()) || !runtime || !controller?.currentSession) throw new DirectUnavailableError("SESSION");
    return runtime;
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
      if (verified === true && runtime === previous && controller?.currentSession) return previous;
    }
    if (!(await ready(signal, { maxWaitMs: readyTimeoutMs })) || !runtime) throw new DirectUnavailableError("SESSION");
    return runtime;
  }

  async function send(input: DirectSendRequest, opts: { signal?: AbortSignal; onProgress?: (uploadedBytes: number, totalBytes: number) => void } = {}): Promise<DirectSendResult> {
    const r = await requireRuntime();
    if (opts.signal?.aborted) throw abortError();
    const small = input.size < RESUMABLE_MIN_BYTES; // los grandes suben por partes reanudables y no necesitan aplazar la renovación
    if (small) smallSends++;
    sends++;
    try {
      return await r.catalogSend({
        chatId: input.chatId, transportId: input.transportId, file: input.blob, filename: input.filename, mime: input.mime, caption: input.caption,
        randomId: input.randomId, size: input.size, cipher: input.cipher,
      },
        opts.onProgress ? (p) => opts.onProgress!(p.uploadedBytes, p.totalBytes) : undefined);
    } catch (error) {
      const failure = (error as { failure?: DirectFailure } | null)?.failure;
      if (failure) throw new DirectSendError(failure, error instanceof Error ? error.message : undefined);
      // El Worker murió o se perdió la respuesta: el efecto pudo ocurrir. Fail-closed.
      throw new DirectSendError({ kind: "UNCERTAIN", code: "WORKER_LOST", retryAfterMs: 60_000 }, error instanceof Error ? error.message : undefined);
    } finally { sends--; if (small) smallSends--; }
  }

  /**
   * Lectura de un rango EN CLARO de una parte cifrada. El Worker lee trozos BGE1 enteros: el rango se lleva al límite de trozo anterior (y al
   * siguiente o al final de la parte) y se recorta aquí; las llamadas van en bloques de hasta 256 trozos. La CryptoKey viaja en cada llamada.
   */
  async function read(ref: DirectReadRef, opts: DirectReadOptions = {}): Promise<DirectReadResult> {
    let r = await requireRuntime();
    const plainSize = ref.cipher.partPlainSize;
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const length = opts.length == null ? plainSize - offset : Math.min(Math.floor(opts.length), plainSize - offset);
    if (length <= 0) return { blob: new Blob([]), sha256: null };
    // El SHA-256 (solo de la parte completa) lo calcula el Worker sobre los bytes CIFRADOS que recibe, sin bloquear la página: cubre exactamente
    // esos bytes, en orden y sin huecos. Si algo no encaja (Worker reiniciado entre bloques) no hay resumen (null).
    const hashSession = opts.hash === true && offset === 0 && length === plainSize ? crypto.randomUUID() : null;
    let sha256: string | null = null;
    const priority = opts.priority === "audio" ? "audio" as const : undefined;
    // Un solo bloque (lo habitual: ≤ 256 trozos) se devuelve también como bytes, sin pasar por Blob. Con varios, E77: el resultado se acumula
    // como Blob encadenado, no como una lista de búferes: un archivo grande (PROJECT) no queda entero en la memoria de JavaScript.
    let first: Uint8Array | null = null; let acc: Blob | null = null; let got = 0;
    let position = Math.floor(offset / PLAIN_CHUNK_BYTES) * PLAIN_CHUNK_BYTES; let skip = offset - position;
    const end = Math.min(plainSize, Math.ceil((offset + length) / PLAIN_CHUNK_BYTES) * PLAIN_CHUNK_BYTES);
    const activeIds = new Set<string>();
    const onAbort = () => { for (const id of activeIds) r.cancelCatalogRead(id); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (got < length) {
        if (opts.signal?.aborted) throw abortError();
        const ask = Math.min(READ_BLOCK_PLAIN_BYTES, end - position);
        const input: WebTransportCatalogReadInput = {
          chatId: ref.chatId, messageId: ref.messageId, documentId: ref.documentId, cipherSize: ref.size, offset: position, length: ask,
          cipher: ref.cipher,
          ...(priority ? { priority } : {}),
          ...(hashSession ? { hash: { session: hashSession, final: position + ask === end } } : {}),
        };
        let result: WebTransportCatalogReadResult | null = null;
        // E78: un bloque que falla (corte de red o sustitución del cliente) se REPITE tras esperar (con plazo) a que la sesión vuelva a estar
        // lista; la lectura continúa donde iba (nunca se vuelve a pedir lo ya recibido). Lo que no cambia al repetir no se repite.
        for (let attempt = 1; result === null; attempt++) {
          // Cada intento es una petición nueva: una respuesta tardía del intento anterior nunca se confunde con esta.
          const requestId = crypto.randomUUID(); activeIds.add(requestId);
          try { result = await r.catalogRead(input, requestId); } catch (error) {
            if (opts.signal?.aborted) throw abortError();
            const code = readErrorCode(error);
            const attempts = code === "PEER_NOT_RESOLVED" ? DIRECT_DEFAULTS.peerReadAttempts : DIRECT_DEFAULTS.readChunkAttempts;
            if (attempt >= attempts || closed || PERMANENT_READ_CODES.has(code)) throw error;
            await sleep(300 * attempt, opts.signal);
            r = await recoverRead(r, opts.signal); // la sesión se suspendió o se rehízo: se sigue con la nueva
          } finally { activeIds.delete(requestId); }
        }
        const returned = result.buffer.byteLength;
        // Se quita el inicio hasta el límite de trozo y lo que sobra tras el rango pedido.
        const bytes = new Uint8Array(result.buffer).subarray(skip, skip + length - got); skip = 0;
        if (!bytes.length) break;
        if (input.hash?.final) sha256 = result.sha256 ?? null;
        if (acc) acc = new Blob([acc, bytes as BlobPart]);
        else if (first) { acc = new Blob([first as BlobPart, bytes as BlobPart]); first = null; }
        else first = bytes;
        got += bytes.length; position += returned;
        if (returned < ask) break; // el Worker devolvió menos de lo pedido: lo que falte se detecta abajo como lectura corta
      }
    } finally { opts.signal?.removeEventListener("abort", onAbort); }
    if (got < length) throw new DirectUnavailableError("SESSION", `short read: ${got} of ${length} bytes`);
    if (acc || !first) return { blob: acc ?? new Blob([]), sha256 };
    const single: Uint8Array = first;
    let blob: Blob | null = null;
    return { get blob() { return (blob ??= new Blob([single as BlobPart])); }, sha256, bytes: single };
  }

  /** Arriendo de la sesión abierta: el ticket de envío lo nombra (el servidor ata la parte a su bot). */
  function lease(): DirectLease | null {
    const session = controller?.currentSession;
    return session ? { sessionId: session.session_id, transportId: session.transport_id } : null;
  }

  /**
   * El servidor ya no reconoce el arriendo `sessionId`: si sigue siendo el de la sesión abierta y no hay ningún envío en curso (uno en vuelo
   * terminaría como incierto), se deja esa sesión sin avisar (no hay arriendo que soltar) y se abre otra por la vía con plazo.
   */
  async function reopen(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const c = controller;
    if (c && c.currentSession?.session_id === sessionId && sends === 0) {
      controller = null; runtime = null; opening = null;
      c.abandon();
    }
    return ready(signal, { maxWaitMs: readyTimeoutMs });
  }

  async function close(): Promise<void> {
    closed = true;
    removePageHide();
    const c = controller; const r = runtime;
    controller = null; runtime = null; opening = null;
    await c?.disconnect().catch(() => {});
    await r?.shutdown().catch(() => {});
  }

  return Object.freeze({ ready, send, read, lease, reopen, close });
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
