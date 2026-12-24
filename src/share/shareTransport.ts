// Ola 3 (W2) — Transporte del visitante de un enlace: la misma sesión Direct B que el dueño (controlador, Worker de datos, clave temporal propia),
// pero con un arriendo VISITOR pedido por `/share/v1` (sin cuenta, cookie ni CSRF) y de solo lectura.
//  - El arriendo llega ya reservado con `open`: se vincula enseguida, antes del toque. Sin él (servidor ocupado), se pide al pasar la espera.
//  - Renovación: solo con la pestaña visible o sonando (`active`). Si no, la clave caduca y al volver (o en la siguiente lectura) se abre una
//    sesión nueva.
//  - El sitio de quien se fue: un teléfono que pasa a otra aplicación no avisa si después la cierran. Al ocultarse la pestaña sin nada sonando ni
//    bajando se suelta el arriendo; al volver se abre otra sesión enseguida, antes del siguiente toque.
//  - FLOOD de más de 5 s del bot: se informa (`report`) una vez por arriendo y se comprueba la renovación al momento; el relevo a otro bot solo
//    se acepta si sustituye a este arriendo (`handover.replaces`).
//  - Nada se guarda en el navegador: la clave temporal vive en el Worker y los peers no van a `localStorage` (cliente `visitor`).
import { WebTransportController, type WebTransportControlApi, type WebTransportRuntime } from "../features/cloud/webTransportController";
import { bindLease, bindLeaseRenewal, checkLeaseRenewal, type LeaseBindOptions, type WebTransportSession } from "../features/cloud/webTransportLease";
import type { WebTransportFlood } from "../features/cloud/webTransportWorkerClient";
import type { WebTransportCatalogReadInput, WebTransportCatalogReadResult } from "../features/cloud/webTransportWorkerProtocol";
import { ShareApiError, type ShareApi, type ShareOpen } from "./shareApi";

/** Lo que el transporte usa del Worker de datos (WebTransportWorkerClient con `visitor: true`; las pruebas inyectan un doble). */
export interface ShareTransportRuntime extends WebTransportRuntime {
  prepareTempAuth: LeaseBindOptions["prepareTempAuth"];
  catalogRead(input: WebTransportCatalogReadInput, requestId?: ReturnType<typeof crypto.randomUUID>): Promise<WebTransportCatalogReadResult>;
  cancelCatalogRead(requestId: string): void;
  onFlood: ((flood: WebTransportFlood) => void) | null;
}

export interface ShareTransport {
  /** Arriendo y espera que trajo `open`: la sesión empieza a abrirse ya, en segundo plano. */
  adopt(open: Pick<ShareOpen, "session" | "sessionRetryAfterMs">): void;
  /** Sesión abierta y verificada. Mientras el servidor esté ocupado (503, 429) espera lo que pide y lo vuelve a intentar. */
  ready(signal?: AbortSignal): Promise<void>;
  /** Una lectura del Worker (rango en claro de una parte cifrada) con la sesión del visitante; repite lo que se arregla repitiendo. */
  read(input: WebTransportCatalogReadInput, signal?: AbortSignal): Promise<WebTransportCatalogReadResult>;
  /** Suelta el arriendo y cierra el Worker. */
  close(): Promise<void>;
}

export interface ShareTransportOptions {
  api: Pick<ShareApi, "session" | "stop" | "report">;
  runtime: ShareTransportRuntime;
  /** La pestaña está visible o sonando: solo entonces se renueva la clave. */
  active?: () => boolean;
  /** Ocupado: cuánto falta para el siguiente intento (la página lo dice). */
  onBusy?: (retryAfterMs: number) => void;
  /** Antelación de la renovación de la clave sobre su caducidad. */
  renewMarginS?: number;
  now?: () => number;
}

/** Errores de lectura que no cambian al repetir (los mismos que el dueño): se devuelven en el acto. */
const PERMANENT_READ_CODES = new Set(["ROUTE_MISSING", "MEDIA_UNAVAILABLE", "TRANSFER_FAILED", "MEDIA_MISMATCH", "DECRYPT_FAILED"]);
const READ_ATTEMPTS = 3;
/** Un cajón cuyo peer no se resuelve ya gastó el plazo entero de la resolución: un solo reintento. */
const PEER_READ_ATTEMPTS = 2;
const BUSY_DEFAULT_MS = 3_000;
const BUSY_MAX_MS = 30_000;
/** Una sesión cuya clave caduca antes de esto no se usa: se abre otra. */
const EXPIRY_GUARD_MS = 15_000;
const DEFAULT_RENEW_MARGIN_S = 120;
/** Entre dos partes de una descarga no hay lecturas: se espera esto antes de dar por terminado lo que bajaba con la pestaña oculta. */
const REST_AFTER_READ_MS = 2_000;

const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? "");
const abortError = () => new DOMException("The operation was aborted.", "AbortError");

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const done = () => { signal?.removeEventListener("abort", stop); resolve(); };
    const timer = setTimeout(done, ms);
    const stop = () => { clearTimeout(timer); reject(abortError()); };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

function defaultActive(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/** Ocupado o limitado: se espera lo que pide el servidor (acotado) y se repite; cualquier otro fallo se devuelve. */
function busyDelay(error: unknown): number | null {
  if (!(error instanceof ShareApiError) || (error.status !== 503 && error.status !== 429)) return null;
  return Math.min(BUSY_MAX_MS, Math.max(1_000, error.retryAfterMs ?? BUSY_DEFAULT_MS));
}

export function createShareTransport({
  api, runtime, active = defaultActive, onBusy, renewMarginS = DEFAULT_RENEW_MARGIN_S, now = () => Date.now(),
}: ShareTransportOptions): ShareTransport {
  const lease: LeaseBindOptions = {
    request: body => api.session(body) as Promise<never>,
    prepareTempAuth: dcId => runtime.prepareTempAuth(dcId),
  };
  let reserved: ShareOpen["session"] = null; // el arriendo de `open`, para la primera apertura
  let retryAt = 0;
  let floodChecks = new Set<string>(); // arriendos con un FLOOD informado: su próxima comprobación busca relevo
  const reported = new Set<string>();
  let controller: WebTransportController | null = null;
  let retiring: Promise<void> = Promise.resolve();
  let closed = false;
  let reads = 0;
  let restTimer: ReturnType<typeof setTimeout> | undefined;
  let left = false; // se soltó al irse la página: al volver se abre otra sesión

  const control: WebTransportControlApi = {
    reserve: async () => {
      const bootstrap = reserved;
      reserved = null;
      return bootstrap ?? api.session();
    },
    bind: bootstrap => bindLease(bootstrap, lease),
    renew: async (session: WebTransportSession) => {
      const flood = floodChecks.delete(session.session_id);
      const due = now() / 1000 >= session.temp_auth.expires_at - renewMarginS;
      if (!flood && !(due && active())) return null;
      const checked = await checkLeaseRenewal(session, lease);
      // Un FLOOD sin relevo (el servidor aún no tiene quórum): sigue el mismo bot y no hace falta otra clave.
      if (!due && !checked.handover) return null;
      return bindLeaseRenewal(checked, lease);
    },
    stop: async sessionId => { await api.stop(sessionId).catch(() => {}); },
  };

  runtime.onFlood = flood => {
    const c = controller;
    if (!c || c.currentSession?.session_id !== flood.sessionId || reported.has(flood.sessionId)) return;
    reported.add(flood.sessionId);
    void api.report(flood.sessionId, flood.retryAfterMs).catch(() => {}).then(() => {
      if (controller !== c) return;
      floodChecks.add(flood.sessionId);
      return c.renewNow();
    });
  };

  /** Deja la sesión de `c` (suelta el arriendo y corta el Worker); la siguiente apertura espera a que termine. */
  function retire(c: WebTransportController): void {
    if (controller !== c) return;
    controller = null;
    retiring = retiring.then(() => c.disconnect()).catch(() => {});
  }

  /** La página se va: se suelta el arriendo (con `keepalive`, para que llegue) y se corta el Worker sin esperar. */
  function leave(): void {
    const c = controller;
    if (!c) return;
    controller = null;
    left = true;
    c.leave();
  }
  /** Pestaña oculta y nada sonando ni bajando: el sitio es para otro. */
  function rest(): void {
    if (document.visibilityState === "hidden" && !reads && !active()) leave();
  }
  // Al volver a la pestaña: una clave caducada se cambia por una sesión nueva y una a punto de caducar se renueva, antes del siguiente toque.
  function resume(): void {
    if (controller || left) void ready().then(() => controller?.renewNow()).catch(() => {});
  }
  function onVisibility(): void {
    if (document.visibilityState === "visible") resume(); else rest();
  }
  if (typeof window !== "undefined") window.addEventListener("pagehide", leave);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);

  async function ready(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (closed) throw new Error("Galer Cloud share transport is closed.");
      if (signal?.aborted) throw abortError();
      const open = controller?.currentSession;
      if (controller && open && open.temp_auth.expires_at * 1000 - now() < EXPIRY_GUARD_MS) retire(controller);
      const wait = retryAt - now();
      if (wait > 0) { onBusy?.(wait); await sleep(wait, signal); continue; }
      await retiring;
      left = false;
      const c = controller ??= new WebTransportController(runtime, control);
      try {
        await c.waitForVaultPeerReady();
        if (controller === c && c.currentSession) return;
      } catch (error) {
        const delay = busyDelay(error);
        if (delay === null) throw error;
        retryAt = now() + delay;
      }
    }
  }

  async function read(input: WebTransportCatalogReadInput, signal?: AbortSignal): Promise<WebTransportCatalogReadResult> {
    reads += 1;
    try {
      return await attemptRead(input, signal);
    } finally {
      reads -= 1;
      clearTimeout(restTimer);
      if (!reads && !closed && typeof document !== "undefined" && document.visibilityState === "hidden") restTimer = setTimeout(rest, REST_AFTER_READ_MS);
    }
  }

  async function attemptRead(input: WebTransportCatalogReadInput, signal?: AbortSignal): Promise<WebTransportCatalogReadResult> {
    for (let attempt = 1; ; attempt += 1) {
      await ready(signal);
      const requestId = crypto.randomUUID();
      const cancel = () => runtime.cancelCatalogRead(requestId);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        return await runtime.catalogRead(input, requestId);
      } catch (error) {
        if (signal?.aborted) throw abortError();
        const code = codeOf(error);
        if (PERMANENT_READ_CODES.has(code) || attempt >= (code === "PEER_NOT_RESOLVED" ? PEER_READ_ATTEMPTS : READ_ATTEMPTS)) throw error;
        // El Worker ya no tiene la sesión (se reinició o la cerró): se abre otra.
        if (code === "SESSION_INVALID" && controller) retire(controller);
        await sleep(300 * attempt, signal);
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    }
  }

  return {
    adopt(open) {
      reserved = open.session;
      if (!open.session && open.sessionRetryAfterMs) retryAt = now() + Math.min(BUSY_MAX_MS, open.sessionRetryAfterMs);
      void ready().catch(() => {});
    },
    ready,
    read,
    async close() {
      if (closed) return;
      closed = true;
      if (typeof window !== "undefined") window.removeEventListener("pagehide", leave);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      clearTimeout(restTimer);
      runtime.onFlood = null;
      const c = controller;
      controller = null;
      floodChecks = new Set();
      await retiring;
      await c?.disconnect().catch(() => {});
      await runtime.shutdown().catch(() => {});
    },
  };
}
