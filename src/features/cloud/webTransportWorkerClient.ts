import { playTrace } from "../playback/playTrace";
import type { WebTransportRuntime } from "./webTransportController";
import { WEB_TRANSPORT_INVALIDATED_EVENT } from "./webTransportEvents";
import type { WebTransportSession } from "./webTransportSession";
import type { PreparedWebTempAuth, TempAuthBinding } from "./webTempAuth";
import { clearWebVaultPeer, readWebVaultPeer, writeWebVaultPeer } from "./webVaultPeerCache";
import type {
  WebTransportTempAuthBound,
  WebTransportTempAuthPrepared,
  WebTransportErrorCode,
  WebTransportCatalogReadInput,
  WebTransportCatalogReadResult,
  WebTransportCatalogSendInput,
  WebTransportCatalogSendResult,
  WebTransportDirectFailure,
  WebTransportProgress,
  WebTransportVerifiedPeers,
  WebTransportWorkerCommand,
  WebTransportWorkerRequest,
  WebTransportWorkerResponse,
} from "./webTransportWorkerProtocol";

const WEB_TRANSPORT_BOOTSTRAP_REQUEST_TIMEOUT_MS = 30_000;
const WEB_TRANSPORT_SHUTDOWN_REQUEST_TIMEOUT_MS = 5_000;
/** Una lectura del catálogo sin ningún latido del Worker durante este tiempo se cancela y falla (el puerto decide si reintenta). */
export const WEB_CATALOG_READ_IDLE_TIMEOUT_MS = 60_000;

function publishTransportInvalidated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WEB_TRANSPORT_INVALIDATED_EVENT));
}

export class WebTransportWorkerError extends Error {
  constructor(message: string, readonly code?: WebTransportErrorCode, readonly failure?: WebTransportDirectFailure) {
    super(message);
    this.name = "WebTransportWorkerError";
  }
}

type PendingRequest = {
  operation: WebTransportWorkerRequest["op"];
  resolve(value: unknown): void;
  reject(error: Error): void;
  onProgress?: (progress: WebTransportProgress) => void;
  onReadProgress?: (loadedBytes: number) => void;
  /** Vigilancia de inactividad: sin ningún latido (`read-progress`) en este tiempo, la petición se cancela y falla (ver stallRequest). */
  idleTimeoutMs?: number;
  timeoutId: ReturnType<typeof setTimeout> | null;
};

type RequestOptions = Pick<PendingRequest, "onProgress" | "onReadProgress" | "idleTimeoutMs"> & {
  requestId?: string;
  /** Plazo total: al vencer se reinicia el Worker (ver timeoutRequest). */
  timeoutMs?: number;
};

/** Ola 3: aviso del Worker de que Telegram pidió esperar más de 5 s al bot del arriendo `sessionId` (solo en sesiones de visitante). */
export interface WebTransportFlood { sessionId: string; botId: string; retryAfterMs: number }

export class WebTransportWorkerClient implements WebTransportRuntime {
  /** Ola 3: recibe los avisos de FLOOD del Worker (el transporte del visitante los informa y pide relevo). */
  onFlood: ((flood: WebTransportFlood) => void) | null = null;
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private dataPlaneInitialized = false;
  /** Bot y cajones escribibles de la última apertura: los peers que `verify` resuelve se recuerdan por (bot, chat). */
  private peerCacheScope: { botId: string; chatIds: string[] } | null = null;

  /**
   * `visitor` (Ola 3, página de un enlace): sesiones de solo lectura en el Worker y sin rastro en el navegador: los peers de los cajones no se
   * leen ni se guardan en `localStorage` (el Worker los resuelve en la primera lectura).
   */
  constructor(
    private readonly bootstrapRequestTimeoutMs = WEB_TRANSPORT_BOOTSTRAP_REQUEST_TIMEOUT_MS,
    private readonly options: { visitor?: boolean } = {},
  ) {}

  private publishTransportInvalidatedIfReady(): void {
    if (!this.dataPlaneInitialized) return;
    this.dataPlaneInitialized = false;
    publishTransportInvalidated();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    playTrace("WORKER_CREATE_BEGIN");
    const worker = new Worker(new URL("./webTransport.worker.ts", import.meta.url), {
      type: "module",
      name: "galer-cloud-data-plane",
    });
    playTrace("WORKER_CREATED");
    worker.onmessage = event => this.onMessage(event.data as WebTransportWorkerResponse);
    worker.onerror = () => {
      playTrace("WORKER_ERROR");
      this.failPending("Galer Cloud Web Worker stopped unexpectedly.");
      worker.terminate();
      if (this.worker === worker) this.worker = null;
      this.publishTransportInvalidatedIfReady();
    };
    this.worker = worker;
    return worker;
  }

  prewarm(): void {
    playTrace("WORKER_PREWARM_BEGIN");
    try {
      this.ensureWorker();
      playTrace("WORKER_PREWARM_DISPATCHED");
    } catch (error) {
      playTrace("WORKER_PREWARM_DEFERRED", {
        error_name: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private clearPendingTimeout(pending: PendingRequest): void {
    if (pending.timeoutId !== null) clearTimeout(pending.timeoutId);
    pending.timeoutId = null;
  }

  private takePending(requestId: string): PendingRequest | undefined {
    const pending = this.pending.get(requestId);
    if (!pending) return undefined;
    this.pending.delete(requestId);
    this.clearPendingTimeout(pending);
    return pending;
  }

  private onMessage(message: WebTransportWorkerResponse): void {
    if (!("requestId" in message)) {
      if (message.event === "flood") { this.onFlood?.({ sessionId: message.sessionId, botId: message.botId, retryAfterMs: message.retryAfterMs }); return; }
      // Peers de cajones de solo lectura resueltos tras `verify`: se recuerdan por bot, como los escribibles.
      if (!this.options.visitor) for (const { chatId, peer } of message.peers) writeWebVaultPeer(message.botId, chatId, peer);
      return;
    }
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    if ("event" in message) {
      if (message.event === "progress") {
        pending.onProgress?.(message.progress);
      } else if (message.event === "read-progress") {
        if (pending.idleTimeoutMs) this.armIdleTimeout(message.requestId, pending);
        pending.onReadProgress?.(message.loadedBytes);
      }
      return;
    }
    const completed = this.takePending(message.requestId);
    if (!completed) return;
    if (completed.operation === "initialize" || completed.operation === "verify" || completed.operation === "verify_identity") {
      playTrace("WORKER_RESPONSE_RECEIVED", {
        request_id: message.requestId,
        operation: completed.operation,
        ok: message.ok,
      });
    }
    if (!message.ok) {
      completed.reject(new WebTransportWorkerError(message.error, message.code, message.failure));
      return;
    }
    completed.resolve(message.result);
  }

  private failPending(message: string): void {
    for (const pending of this.pending.values()) {
      this.clearPendingTimeout(pending);
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }

  private timeoutRequest(requestId: string, operation: string): void {
    const timedOut = this.takePending(requestId);
    if (!timedOut) return;
    playTrace("WORKER_REQUEST_TIMEOUT", { request_id: requestId, operation });
    timedOut.reject(new Error(`Galer Cloud Web transport timed out during ${operation}.`));
    const worker = this.worker;
    if (worker) {
      worker.terminate();
      if (this.worker === worker) this.worker = null;
      this.publishTransportInvalidatedIfReady();
    }
    this.failPending("Galer Cloud Web transport reset after an unresponsive worker request.");
  }

  private stallRequest(requestId: string): void {
    const stalled = this.takePending(requestId);
    if (!stalled) return;
    this.sendCancel(requestId);
    stalled.reject(new WebTransportWorkerError("Galer Cloud read stalled."));
  }

  private armIdleTimeout(requestId: string, pending: PendingRequest): void {
    this.clearPendingTimeout(pending);
    pending.timeoutId = setTimeout(() => this.stallRequest(requestId), pending.idleTimeoutMs);
  }

  private request<T>(command: WebTransportWorkerRequest, { requestId = crypto.randomUUID(), timeoutMs, ...handlers }: RequestOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        operation: command.op,
        resolve: value => resolve(value as T),
        reject,
        ...handlers,
        timeoutId: null,
      };
      if (timeoutMs && timeoutMs > 0) pending.timeoutId = setTimeout(() => this.timeoutRequest(requestId, command.op), timeoutMs);
      else if (pending.idleTimeoutMs) this.armIdleTimeout(requestId, pending);
      this.pending.set(requestId, pending);
      try {
        const worker = this.ensureWorker();
        if (command.op === "initialize" || command.op === "verify" || command.op === "verify_identity") {
          playTrace("WORKER_REQUEST_POSTED", { request_id: requestId, operation: command.op });
        }
        worker.postMessage({ ...command, requestId } as WebTransportWorkerCommand);
      } catch (error) {
        const failed = this.takePending(requestId);
        failed?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Abre el plano de datos de la sesión (el vector de arranque del controlador ya no se usa: se ignora). */
  initialize(session: WebTransportSession): Promise<void> {
    return this.open(session, false);
  }

  /** Renovación de la clave de la sesión vigente (o relevo a otro bot con `handover`): el Worker releva el cliente sin cortes. */
  replaceCredentials(session: WebTransportSession): Promise<void> {
    return this.open(session, true);
  }

  private async open(session: WebTransportSession, renewal: boolean): Promise<void> {
    const botId = session.temp_auth.expected_bot_id;
    const visitor = this.options.visitor === true;
    this.peerCacheScope = visitor ? null : { botId, chatIds: session.drawers.filter(d => d.writable).map(d => d.chatId) };
    await this.request({
      op: "initialize",
      ...(renewal ? { renewal: true } : {}),
      ...(renewal && session.handover ? { handover: true } : {}),
      ...(visitor ? { readOnly: true } : {}),
      session: {
        session_id: session.session_id,
        user_id: session.user_id,
        transport_id: session.transport_id,
        transport_user_id: session.transport_user_id,
        lease_state: session.lease_state,
        drawers: session.drawers.map(d => ({ chatId: d.chatId, writable: d.writable && !visitor, peer: visitor ? null : readWebVaultPeer(botId, d.chatId) })),
        expected_bot_id: botId,
        temp_api_id: session.temp_auth.api_id,
        temp_auth_key: session.temp_auth_key,
        temp_session_id: session.temp_session_id,
        temp_session_state: session.temp_session_state,
        temp_primary_dcs: session.temp_primary_dcs,
      },
    }, { timeoutMs: this.bootstrapRequestTimeoutMs });
    this.dataPlaneInitialized = true;
  }

  async verifyIdentity(): Promise<void> {
    await this.request({ op: "verify_identity" }, { timeoutMs: this.bootstrapRequestTimeoutMs });
  }

  async verifyReady(): Promise<void> {
    const scope = this.peerCacheScope;
    try {
      const peers = await this.request<WebTransportVerifiedPeers>({ op: "verify" }, { timeoutMs: this.bootstrapRequestTimeoutMs });
      if (scope && Array.isArray(peers)) for (const { chatId, peer } of peers) writeWebVaultPeer(scope.botId, chatId, peer);
    } catch (error) {
      if (error instanceof WebTransportWorkerError && error.code === "PEER_NOT_RESOLVED" && scope) {
        for (const chatId of scope.chatIds) clearWebVaultPeer(scope.botId, chatId);
      }
      throw error;
    }
  }

  private sendCancel(targetRequestId: string): void {
    this.ensureWorker().postMessage({ requestId: crypto.randomUUID(), op: "cancel", targetRequestId } as WebTransportWorkerCommand);
  }

  /**
   * E70: lectura de un rango de un cajón (datos en claro; el Worker descifra). Cancelable con `cancel` (aborta la descarga en el Worker). Sin ningún latido del Worker durante
   * WEB_CATALOG_READ_IDLE_TIMEOUT_MS se cancela y falla sin tocar el Worker (el resto de lecturas y la sesión siguen).
   * `onProgress`: bytes de este rango ya recibidos en el Worker. Con `input.hash`, el Worker devuelve el SHA-256 (fuera del hilo de la página).
   */
  catalogRead(
    input: WebTransportCatalogReadInput,
    requestId: ReturnType<typeof crypto.randomUUID> = crypto.randomUUID(),
    onProgress?: (loadedBytes: number) => void,
  ): Promise<WebTransportCatalogReadResult> {
    return this.request<WebTransportCatalogReadResult>({ op: "catalog_read", input },
      { requestId, idleTimeoutMs: WEB_CATALOG_READ_IDLE_TIMEOUT_MS, onReadProgress: onProgress });
  }
  cancelCatalogRead(targetRequestId: string): void { this.sendCancel(targetRequestId); }

  /**
   * Handshake de una clave temporal nueva DENTRO del Worker (factorización y exponenciación modular de MTProto: cientos de ms de CPU que
   * ya no bloquean la página). Misma secuencia y mismas garantías que `prepareWebTempAuth`: la clave se genera en el navegador, el Cloud
   * solo cifra el vínculo con la clave permanente (que nunca sale de él) y `bind` devuelve la clave vinculada, como antes.
   */
  async prepareTempAuth(dcId: number): Promise<PreparedWebTempAuth> {
    const prepared = await this.request<WebTransportTempAuthPrepared>({ op: "temp_auth_prepare", dcId });
    const handle = prepared.handle;
    let released = false;
    return {
      dcId: prepared.dcId,
      metadata: prepared.metadata,
      bind: (binding: TempAuthBinding) => this.request<WebTransportTempAuthBound>({ op: "temp_auth_bind", handle, binding }),
      destroy: async () => {
        if (released) return;
        released = true;
        // Sin esperar respuesta ni crear un Worker para ello: si el Worker ya no existe, la clave preparada murió con él.
        this.worker?.postMessage({ requestId: crypto.randomUUID(), op: "temp_auth_release", handle } as WebTransportWorkerCommand);
      },
    };
  }

  /** E70: envío directo de una parte del catálogo con la identidad del ticket. Un error lleva `failure` (clasificación fail-closed). */
  catalogSend(input: WebTransportCatalogSendInput, onProgress?: (progress: WebTransportProgress) => void): Promise<WebTransportCatalogSendResult> {
    return this.request<WebTransportCatalogSendResult>({ op: "catalog_send", input }, { onProgress });
  }

  async shutdown(): Promise<void> {
    const worker = this.worker;
    if (worker) {
      await this.request({ op: "shutdown" }, { timeoutMs: WEB_TRANSPORT_SHUTDOWN_REQUEST_TIMEOUT_MS }).catch(() => {});
      worker.terminate();
      if (this.worker === worker) this.worker = null;
    }
    this.failPending("Galer Cloud Web transport closed.");
    this.publishTransportInvalidatedIfReady();
  }

  abortImmediately(): void {
    const worker = this.worker;
    // Fence a lost operation lease by terminating the Worker synchronously.
    this.worker = null;
    worker?.terminate();
    this.failPending("Galer Cloud Web transport lease was lost.");
    this.publishTransportInvalidatedIfReady();
  }
}
