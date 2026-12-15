import { playTrace } from "../playback/playTrace";
import { isPlaybackMessageRouteSuspect, markPlaybackMessageRouteSuspect } from "../playback/webPlaybackRoutingSuspect";
import type { WebTransportRuntime } from "./webTransportController";
import type { WebTransportSession } from "./webTransportSession";
import type { PreparedWebTempAuth, TempAuthBinding } from "./webTempAuth";
import { clearWebVaultPeer, readWebVaultPeer, writeWebVaultPeer, type WebVaultPeerRef } from "./webVaultPeerCache";
import type {
  WebTransportTempAuthBound,
  WebTransportTempAuthPrepared,
  WebTransportErrorCode,
  WebTransportPrefetchBatchInput,
  WebTransportPrefetchBatchResult,
  WebTransportCatalogReadInput,
  WebTransportCatalogReadResult,
  WebTransportCatalogSendInput,
  WebTransportCatalogSendResult,
  WebTransportDirectFailure,
  WebTransportPrefetchChunk,
  WebTransportPrefetchInput,
  WebTransportPrefetchResult,
  WebTransportPrefetchTerminal,
  WebTransportProgress,
  WebTransportStreamInput,
  WebTransportStreamResult,
  WebTransportUploadInput,
  WebTransportUploadResult,
  WebTransportWorkerCommand,
  WebTransportWorkerRequest,
  WebTransportWorkerResponse,
} from "./webTransportWorkerProtocol";

const WEB_TRANSPORT_BOOTSTRAP_REQUEST_TIMEOUT_MS = 30_000;
const WEB_TRANSPORT_SHUTDOWN_REQUEST_TIMEOUT_MS = 5_000;
/** Una lectura del catálogo sin ningún latido del Worker durante este tiempo se cancela y falla (el puerto decide si reintenta). */
export const WEB_CATALOG_READ_IDLE_TIMEOUT_MS = 60_000;
export const WEB_TRANSPORT_INVALIDATED_EVENT = "beatgaler:web-session-invalidated";
const PLAYBACK_PREFIX_ALIGNMENT_BYTES = 4096;
const NON_RESUMABLE_PREFIX_ERROR = "Galer Cloud returned a non-resumable partial playback prefix.";
const SUSPECT_ROUTE_ERROR = "Galer Cloud playback route is awaiting authoritative reconciliation.";

function stage1TraceContext(): { correlation_id: string; account_label: string; task2_passive_ping_trace?: boolean } | null {
  const value = (globalThis as typeof globalThis & { __stage1TraceContext?: unknown }).__stage1TraceContext;
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  const correlation_id = typeof candidate.correlation_id === "string" ? candidate.correlation_id.trim() : "";
  const account_label = typeof candidate.account_label === "string" ? candidate.account_label.trim() : "";
  return correlation_id && account_label
    ? { correlation_id, account_label, ...(candidate.task2_passive_ping_trace === true ? { task2_passive_ping_trace: true } : {}) }
    : null;
}

function publishTransportInvalidated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WEB_TRANSPORT_INVALIDATED_EVENT));
}

function isReusablePlaybackPrefixEnd(offsetBytes: number, byteLength: number, totalBytes: number): boolean {
  const offset = Math.max(0, Math.floor(Number(offsetBytes) || 0));
  const bytes = Math.max(0, Math.floor(Number(byteLength) || 0));
  const total = Math.max(0, Math.floor(Number(totalBytes) || 0));
  if (bytes <= 0) return false;
  const end = offset + bytes;
  if (total > 0 && end >= total) return true;
  return end % PLAYBACK_PREFIX_ALIGNMENT_BYTES === 0;
}

function streamCancelledError(): DOMException {
  return new DOMException("Playback stream cancelled.", "AbortError");
}

function routeFailure(code: WebTransportErrorCode | undefined): boolean {
  return code === "ROUTE_MISSING" || code === "MEDIA_UNAVAILABLE";
}

function quarantinePlaybackRoute(messageId: number, code: WebTransportErrorCode | undefined): void {
  if (!routeFailure(code)) return;
  const beatIds = markPlaybackMessageRouteSuspect(messageId);
  if (beatIds.length > 0) {
    playTrace("WORKER_ROUTE_QUARANTINED", { message_id: messageId, beat_count: beatIds.length, code });
  }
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
  onChunk?: (chunk: ArrayBuffer, downloadedBytes: number, totalBytes: number) => void | Promise<void>;
  onPrefetchChunk?: (progress: WebTransportPrefetchChunk) => void;
  onPrefetchTerminal?: (terminal: WebTransportPrefetchTerminal) => void;
  onReadProgress?: (loadedBytes: number) => void;
  prefetchOffsetBytes?: number;
  prefetchMessageId?: number;
  streamMessageId?: number;
  traceIntentId?: number;
  firstStreamChunkSeen?: boolean;
  invalidPrefetchMessageIds?: Set<number>;
  timeoutId: ReturnType<typeof setTimeout> | null;
};

export interface WebTransportStreamHandle {
  completed: Promise<WebTransportStreamResult>;
  cancel(): void;
}

export interface WebTransportPrefetchBatchHandle {
  completed: Promise<WebTransportPrefetchBatchResult>;
  cancelMessage(messageId: number): void;
  promoteMessage(messageId: number): Promise<void>;
  cancel(): void;
}

export class WebTransportWorkerClient implements WebTransportRuntime {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private sessionStartupMessageIds: number[] = [];
  private desiredPlaybackMessageId: number | null = null;
  private desiredPlaybackIntentId: number | null = null;
  private credentialRefreshEpoch = 0;
  private credentialRefreshPromise: Promise<void> | null = null;
  private playbackCritical = false;
  private dataPlaneInitialized = false;
  private peerCacheScope: { botId: string; chatId: string } | null = null;
  private activeBackgroundStreamRequests = new Set<string>();
  private preemptedBackgroundStreamRequests = new Set<string>();
  private backgroundResumeWaiters = new Set<() => void>();

  constructor(
    private readonly bootstrapRequestTimeoutMs = WEB_TRANSPORT_BOOTSTRAP_REQUEST_TIMEOUT_MS,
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

  private onPrefetchChunk(pending: PendingRequest, progress: WebTransportPrefetchChunk): void {
    if (isReusablePlaybackPrefixEnd(progress.offsetBytes, progress.chunk.byteLength, progress.totalBytes)) {
      pending.onPrefetchChunk?.(progress);
      return;
    }
    const invalid = pending.invalidPrefetchMessageIds ?? new Set<number>();
    pending.invalidPrefetchMessageIds = invalid;
    if (invalid.has(progress.messageId)) return;
    invalid.add(progress.messageId);
    pending.onPrefetchTerminal?.({
      messageId: progress.messageId,
      status: "FAILED",
      code: "TRANSFER_FAILED",
      error: NON_RESUMABLE_PREFIX_ERROR,
    });
    playTrace("WORKER_PREFETCH_NON_RESUMABLE", {
      message_id: progress.messageId,
      offset_bytes: progress.offsetBytes,
      bytes: progress.chunk.byteLength,
      total_bytes: progress.totalBytes,
    });
  }

  private normalizePrefetchBatchResult(
    result: WebTransportPrefetchBatchResult,
    invalidMessageIds: ReadonlySet<number> | undefined,
  ): WebTransportPrefetchBatchResult {
    if (!invalidMessageIds || invalidMessageIds.size === 0) return result;
    return {
      results: result.results.map(item => {
        const messageId = item.ok ? item.result.messageId : item.messageId;
        if (!invalidMessageIds.has(messageId)) return item;
        return {
          ok: false as const,
          messageId,
          error: NON_RESUMABLE_PREFIX_ERROR,
          code: "TRANSFER_FAILED" as const,
        };
      }),
    };
  }

  private onMessage(message: WebTransportWorkerResponse): void {
    if ("event" in message && message.event === "stage1-trace") {
      playTrace(message.trace.stage, {
        ...message.trace.detail,
        worker_at_ms: message.trace.at_ms,
        worker_monotonic_ms: message.trace.monotonic_ms,
        worker_correlation_id: message.trace.correlation_id,
      });
      return;
    }
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    if ("event" in message) {
      if (message.event === "progress") {
        pending.onProgress?.(message.progress);
      } else if (message.event === "read-progress") {
        pending.onReadProgress?.(message.loadedBytes);
      } else if (message.event === "prefetch-chunk") {
        playTrace("WORKER_PREFIX_RECEIVED_MAIN", { request_id: message.requestId, message_id: message.progress.messageId, intent_id: pending.traceIntentId ?? (this.desiredPlaybackMessageId === message.progress.messageId ? this.desiredPlaybackIntentId : null), offset_bytes: message.progress.offsetBytes, bytes: message.progress.chunk.byteLength });
        this.onPrefetchChunk(pending, message.progress);
      } else if (message.event === "prefetch-terminal") {
        if (message.terminal.status === "FAILED") {
          quarantinePlaybackRoute(message.terminal.messageId, message.terminal.code);
        }
        if (!pending.invalidPrefetchMessageIds?.has(message.terminal.messageId)) {
          pending.onPrefetchTerminal?.(message.terminal);
        }
      } else if (message.event === "download-chunk") {
        if (!pending.firstStreamChunkSeen) {
          pending.firstStreamChunkSeen = true;
          playTrace("WORKER_STREAM_FIRST_RECEIVED_MAIN", { request_id: message.requestId, message_id: pending.streamMessageId ?? null, intent_id: pending.traceIntentId ?? null, bytes: message.chunk.byteLength, downloaded_bytes: message.downloadedBytes });
        }
        void Promise.resolve(pending.onChunk?.(message.chunk, message.downloadedBytes, message.totalBytes))
          .then(() => this.sendStreamControl("stream_ack", message.requestId))
          .catch(error => {
            const failed = this.takePending(message.requestId);
            this.sendStreamControl("cancel", message.requestId);
            failed?.reject(error instanceof Error ? error : new Error(String(error)));
          });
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
      if (completed.operation === "prefetch" && completed.prefetchMessageId) {
        quarantinePlaybackRoute(completed.prefetchMessageId, message.code);
      }
      completed.reject(new WebTransportWorkerError(message.error, message.code, message.failure));
      return;
    }
    if (completed.operation === "prefetch") {
      const result = message.result as WebTransportPrefetchResult;
      playTrace("WORKER_PREFIX_RESPONSE_RECEIVED_MAIN", { request_id: message.requestId, message_id: result.messageId, intent_id: completed.traceIntentId ?? null, bytes: result.prefix.byteLength });
      const offsetBytes = completed.prefetchOffsetBytes || 0;
      if (!isReusablePlaybackPrefixEnd(offsetBytes, result.prefix.byteLength, result.totalBytes)) {
        completed.reject(new WebTransportWorkerError(NON_RESUMABLE_PREFIX_ERROR, "TRANSFER_FAILED"));
        return;
      }
    }
    if (completed.operation === "prefetch_batch") {
      completed.resolve(this.normalizePrefetchBatchResult(
        message.result as WebTransportPrefetchBatchResult,
        completed.invalidPrefetchMessageIds,
      ));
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

  private request<T>(
    command: WebTransportWorkerRequest,
    onProgress?: (progress: WebTransportProgress) => void,
    onChunk?: (chunk: ArrayBuffer, downloadedBytes: number, totalBytes: number) => void | Promise<void>,
    requestId = crypto.randomUUID(),
    timeoutMs: number | null = null,
    onPrefetchChunk?: (progress: WebTransportPrefetchChunk) => void,
    onPrefetchTerminal?: (terminal: WebTransportPrefetchTerminal) => void,
    onReadProgress?: (loadedBytes: number) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timeoutId = timeoutMs !== null && timeoutMs > 0
        ? setTimeout(() => this.timeoutRequest(requestId, command.op), timeoutMs)
        : null;
      this.pending.set(requestId, {
        operation: command.op,
        resolve: value => resolve(value as T),
        reject,
        onProgress,
        onChunk,
        onPrefetchChunk,
        onPrefetchTerminal,
        onReadProgress,
        prefetchOffsetBytes: command.op === "prefetch" ? Math.max(0, Math.floor(Number(command.input.offsetBytes) || 0)) : undefined,
        prefetchMessageId: command.op === "prefetch" ? Number(command.input.messageId) || undefined : undefined,
        streamMessageId: command.op === "stream" ? Number(command.input.messageId) || undefined : undefined,
        traceIntentId: command.op === "prefetch" || command.op === "stream" ? command.input.traceIntentId : command.op === "playback_focus" ? command.traceIntentId : undefined,
        firstStreamChunkSeen: false,
        invalidPrefetchMessageIds: command.op === "prefetch_batch" ? new Set<number>() : undefined,
        timeoutId,
      });
      try {
        const worker = this.ensureWorker();
        if (command.op === "initialize" || command.op === "verify" || command.op === "verify_identity") {
          playTrace("WORKER_REQUEST_POSTED", { request_id: requestId, operation: command.op });
        }
        const traceContext = stage1TraceContext();
        if (command.op === "prefetch" || command.op === "prefetch_batch" || command.op === "stream" || command.op === "playback_focus") {
          playTrace("WORKER_PLAYBACK_REQUEST_POSTED", { request_id: requestId, operation: command.op, message_id: command.op === "playback_focus" ? command.messageId : command.op === "prefetch_batch" ? null : command.input.messageId, intent_id: command.op === "playback_focus" ? command.traceIntentId ?? null : command.op === "prefetch_batch" ? null : command.input.traceIntentId ?? null, message_ids: command.op === "prefetch_batch" ? command.input.inputs.map(input => input.messageId) : undefined });
        }
        worker.postMessage({ ...command, requestId, ...(traceContext ? { stage1TraceContext: traceContext } : {}) } as WebTransportWorkerCommand);
      } catch (error) {
        const failed = this.takePending(requestId);
        failed?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private releaseBackgroundResumeWaiters(): void {
    if (this.playbackCritical) return;
    const waiters = Array.from(this.backgroundResumeWaiters);
    this.backgroundResumeWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private async waitUntilBackgroundStreamsAllowed(): Promise<void> {
    while (this.playbackCritical) {
      await new Promise<void>(resolve => this.backgroundResumeWaiters.add(resolve));
    }
  }

  private preemptBackgroundStreams(): void {
    for (const requestId of this.activeBackgroundStreamRequests) {
      if (this.preemptedBackgroundStreamRequests.has(requestId)) continue;
      this.preemptedBackgroundStreamRequests.add(requestId);
      this.sendStreamControl("cancel", requestId);
      playTrace("WORKER_BACKGROUND_STREAM_PREEMPTED_PLAY", { request_id: requestId });
    }
  }

  async initialize(session: WebTransportSession, startupMessageIds: readonly number[]): Promise<void> {
    await this.initializeWorker(session, startupMessageIds, false);
  }

  private async initializeWorker(session: WebTransportSession, startupMessageIds: readonly number[], renewal: boolean): Promise<void> {
    const sessionStartupMessageIds = Array.from(new Set(
      startupMessageIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0),
    )).slice(0, 14);
    this.sessionStartupMessageIds = sessionStartupMessageIds;
    this.peerCacheScope = { botId: session.temp_auth.expected_bot_id, chatId: session.chat_id };
    await this.request({
      op: "initialize",
      ...(renewal ? { renewal: true } : {}),
      startupMessageIds: sessionStartupMessageIds,
      session: {
        chat_id: session.chat_id,
        user_id: session.user_id,
        transport_id: session.transport_id,
        transport_user_id: session.transport_user_id,
        lease_state: session.lease_state,
        expected_bot_id: session.temp_auth.expected_bot_id,
        temp_api_id: session.temp_auth.api_id,
        temp_auth_key: session.temp_auth_key,
        temp_session_id: session.temp_session_id,
        temp_session_state: session.temp_session_state,
        temp_primary_dcs: session.temp_primary_dcs,
        vault_peer: readWebVaultPeer(session.temp_auth.expected_bot_id, session.chat_id),
      },
    }, undefined, undefined, undefined, this.bootstrapRequestTimeoutMs);

    const desiredPlaybackMessageId = this.desiredPlaybackMessageId;
    if (desiredPlaybackMessageId !== null) {
      await this.request<void>({ op: "playback_focus", messageId: desiredPlaybackMessageId, traceIntentId: this.desiredPlaybackIntentId ?? undefined });
      playTrace("WORKER_PLAYBACK_FOCUS_REAPPLIED", { message_id: desiredPlaybackMessageId, intent_id: this.desiredPlaybackIntentId });
    }
    this.dataPlaneInitialized = true;
  }

  async replaceCredentials(session: WebTransportSession): Promise<void> {
    this.credentialRefreshEpoch += 1;
    const refresh = this.initializeWorker(session, this.sessionStartupMessageIds, true);
    this.credentialRefreshPromise = refresh;
    try {
      await refresh;
    } finally {
      if (this.credentialRefreshPromise === refresh) this.credentialRefreshPromise = null;
    }
  }

  async verifyIdentity(): Promise<void> {
    await this.request({ op: "verify_identity" }, undefined, undefined, undefined, this.bootstrapRequestTimeoutMs);
  }

  async verifyReady(_session?: WebTransportSession, membership = null as import("./webTransportSession").WebTransportMembershipProof | null): Promise<void> {
    const scope = this.peerCacheScope;
    try {
      const peer = await this.request<WebVaultPeerRef>({ op: "verify", membership }, undefined, undefined, undefined, this.bootstrapRequestTimeoutMs);
      if (scope && peer) writeWebVaultPeer(scope.botId, scope.chatId, peer);
    } catch (error) {
      if (error instanceof WebTransportWorkerError && error.code === "PEER_NOT_RESOLVED" && scope) {
        clearWebVaultPeer(scope.botId, scope.chatId);
      }
      throw error;
    }
  }

  prefetch(input: WebTransportPrefetchInput): Promise<WebTransportPrefetchResult> {
    if (isPlaybackMessageRouteSuspect(input.messageId)) {
      return Promise.reject(new WebTransportWorkerError(SUSPECT_ROUTE_ERROR, "ROUTE_MISSING"));
    }
    return this.request<WebTransportPrefetchResult>(
      { op: "prefetch", input },
      undefined,
      undefined,
      undefined,
      this.bootstrapRequestTimeoutMs,
    );
  }

  prefetchBatch(
    input: WebTransportPrefetchBatchInput,
    onChunk?: (progress: WebTransportPrefetchChunk) => void,
    onTerminal?: (terminal: WebTransportPrefetchTerminal) => void,
  ): WebTransportPrefetchBatchHandle {
    const requestId = crypto.randomUUID();
    const suspectIds = new Set(
      input.inputs.map(candidate => candidate.messageId).filter(isPlaybackMessageRouteSuspect),
    );
    const runnableInputs = input.inputs.filter(candidate => !suspectIds.has(candidate.messageId));
    const suspectResults = Array.from(suspectIds, messageId => ({
      ok: false as const,
      messageId,
      error: SUSPECT_ROUTE_ERROR,
      code: "ROUTE_MISSING" as const,
    }));
    for (const messageId of suspectIds) {
      queueMicrotask(() => onTerminal?.({
        messageId,
        status: "FAILED",
        code: "ROUTE_MISSING",
        error: SUSPECT_ROUTE_ERROR,
      }));
    }
    const completed = runnableInputs.length === 0
      ? Promise.resolve({ results: suspectResults })
      : this.request<WebTransportPrefetchBatchResult>(
          { op: "prefetch_batch", input: { ...input, inputs: runnableInputs } },
          undefined,
          undefined,
          requestId,
          null,
          onChunk,
          onTerminal,
        ).then(result => ({ results: [...suspectResults, ...result.results] }));
    return {
      completed,
      cancelMessage: messageId => { if (!suspectIds.has(messageId)) this.sendPrefetchControl(requestId, messageId); },
      promoteMessage: messageId => this.focusPlayback(messageId),
      cancel: () => { if (runnableInputs.length > 0) this.sendPrefetchControl(requestId); },
    };
  }

  focusPlayback(messageId: number, traceIntentId?: number): Promise<void> {
    const id = Number(messageId || 0);
    if (!Number.isSafeInteger(id) || id <= 0) return Promise.resolve();
    this.desiredPlaybackIntentId = traceIntentId ?? (this.desiredPlaybackMessageId === id ? this.desiredPlaybackIntentId : null);
    this.desiredPlaybackMessageId = id;
    const requestedIntentId = this.desiredPlaybackIntentId;
    this.playbackCritical = true;
    this.preemptBackgroundStreams();
    return this.request<void>({ op: "playback_focus", messageId: id, traceIntentId }).catch(error => {
      if (this.desiredPlaybackMessageId === id && this.desiredPlaybackIntentId === requestedIntentId) {
        this.playbackCritical = false;
        this.releaseBackgroundResumeWaiters();
      }
      throw error;
    });
  }

  markPlaybackStable(messageId: number, traceIntentId?: number): Promise<void> {
    const id = Number(messageId || 0);
    if (this.desiredPlaybackMessageId !== id) return Promise.resolve();
    if (Number.isSafeInteger(traceIntentId) && Number(traceIntentId) > 0 && this.desiredPlaybackIntentId !== Number(traceIntentId)) return Promise.resolve();
    return this.request<void>({ op: "playback_stable", messageId: id, traceIntentId }).then(() => {
      if (this.desiredPlaybackMessageId === id && (!traceIntentId || this.desiredPlaybackIntentId === traceIntentId)) {
        this.playbackCritical = false;
        this.releaseBackgroundResumeWaiters();
      }
    });
  }

  releasePlaybackFocus(messageId: number, traceIntentId?: number): Promise<void> {
    const id = Number(messageId || 0);
    if (this.desiredPlaybackMessageId !== id) return Promise.resolve();
    if (Number.isSafeInteger(traceIntentId) && Number(traceIntentId) > 0 && this.desiredPlaybackIntentId !== Number(traceIntentId)) return Promise.resolve();
    this.desiredPlaybackMessageId = null;
    this.desiredPlaybackIntentId = null;
    return this.request<void>({ op: "playback_release", messageId: id, traceIntentId }).finally(() => {
      if (this.desiredPlaybackMessageId === null) {
        this.playbackCritical = false;
        this.releaseBackgroundResumeWaiters();
      }
    });
  }

  stream(
    input: WebTransportStreamInput,
    onChunk: (chunk: ArrayBuffer, downloadedBytes: number, totalBytes: number) => void | Promise<void>,
  ): WebTransportStreamHandle {
    let cancelled = false;
    let activeRequestId: string | null = null;
    let confirmedOffset = Math.max(0, Math.floor(Number(input.offsetBytes) || 0));
    let chunkInFlight: Promise<void> = Promise.resolve();
    const background = (input.purpose || "playback") !== "playback";

    const completed = (async (): Promise<WebTransportStreamResult> => {
      while (true) {
        if (cancelled) throw streamCancelledError();
        if (background) await this.waitUntilBackgroundStreamsAllowed();
        if (cancelled) throw streamCancelledError();
        const attemptRefreshEpoch = this.credentialRefreshEpoch;
        const requestId = crypto.randomUUID();
        activeRequestId = requestId;
        if (background) this.activeBackgroundStreamRequests.add(requestId);
        try {
          return await this.request<WebTransportStreamResult>(
            { op: "stream", input: { ...input, offsetBytes: confirmedOffset } },
            undefined,
            (chunk, downloadedBytes, totalBytes) => {
              const processing = (async () => {
                await onChunk(chunk, downloadedBytes, totalBytes);
                confirmedOffset = Math.max(confirmedOffset, Math.floor(Number(downloadedBytes) || confirmedOffset));
              })();
              chunkInFlight = processing;
              return processing;
            },
            requestId,
          );
        } catch (error) {
          if (cancelled) throw streamCancelledError();
          await chunkInFlight;
          const preemptedByPlay = background && this.preemptedBackgroundStreamRequests.delete(requestId);
          if (preemptedByPlay) {
            await this.waitUntilBackgroundStreamsAllowed();
            if (cancelled) throw streamCancelledError();
            playTrace("WORKER_BACKGROUND_STREAM_RESUME", {
              message_id: input.messageId,
              offset_bytes: confirmedOffset,
            });
            continue;
          }
          const refreshObserved = this.credentialRefreshEpoch !== attemptRefreshEpoch || this.credentialRefreshPromise !== null;
          if (!refreshObserved) throw error;
          const refresh = this.credentialRefreshPromise;
          if (refresh) await refresh;
          if (cancelled) throw streamCancelledError();
          playTrace("WORKER_STREAM_REFRESH_RESUME", {
            message_id: input.messageId,
            offset_bytes: confirmedOffset,
            refresh_epoch: this.credentialRefreshEpoch,
          });
        } finally {
          if (background) this.activeBackgroundStreamRequests.delete(requestId);
          if (activeRequestId === requestId) activeRequestId = null;
        }
      }
    })();

    return {
      completed,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        if (activeRequestId) this.sendStreamControl("cancel", activeRequestId);
      },
    };
  }

  private sendStreamControl(op: "stream_ack" | "cancel", targetRequestId: string): void {
    this.ensureWorker().postMessage({ requestId: crypto.randomUUID(), op, targetRequestId } as WebTransportWorkerCommand);
  }

  private sendPrefetchControl(targetRequestId: string, messageId?: number): void {
    this.ensureWorker().postMessage({
      requestId: crypto.randomUUID(),
      op: "prefetch_batch_cancel",
      targetRequestId,
      ...(Number.isInteger(messageId) ? { messageId } : {}),
    } as WebTransportWorkerCommand);
  }

  upload(input: WebTransportUploadInput, onProgress?: (progress: WebTransportProgress) => void): Promise<WebTransportUploadResult> {
    return this.request<WebTransportUploadResult>({ op: "upload", input }, onProgress);
  }

  /** El Worker calcula el SHA-256 de las lecturas con `hash` (fuera del hilo de la página). */
  readonly hashesReads = true;

  /**
   * E70: lectura de un rango del vault. Cancelable con `cancel` (aborta la descarga en el Worker). Sin ningún latido del Worker durante
   * WEB_CATALOG_READ_IDLE_TIMEOUT_MS se cancela y falla sin tocar el Worker (el resto de lecturas y la sesión siguen).
   * `onProgress`: bytes de este rango ya recibidos en el Worker.
   */
  catalogRead(
    input: WebTransportCatalogReadInput,
    requestId: ReturnType<typeof crypto.randomUUID> = crypto.randomUUID(),
    onProgress?: (loadedBytes: number) => void,
  ): Promise<WebTransportCatalogReadResult> {
    let idle: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        const stalled = this.takePending(requestId);
        if (!stalled) return;
        this.sendStreamControl("cancel", requestId);
        stalled.reject(new WebTransportWorkerError("Galer Cloud read stalled."));
      }, WEB_CATALOG_READ_IDLE_TIMEOUT_MS);
    };
    arm();
    return this.request<WebTransportCatalogReadResult>({ op: "catalog_read", input }, undefined, undefined, requestId, null, undefined, undefined,
      (loadedBytes) => { arm(); onProgress?.(loadedBytes); })
      .finally(() => { if (idle) clearTimeout(idle); });
  }
  cancelCatalogRead(targetRequestId: string): void { this.sendStreamControl("cancel", targetRequestId); }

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
    return this.request<WebTransportCatalogSendResult>({ op: "catalog_send", input }, onProgress);
  }

  async shutdown(): Promise<void> {
    const worker = this.worker;
    this.desiredPlaybackMessageId = null;
    this.desiredPlaybackIntentId = null;
    this.playbackCritical = false;
    this.activeBackgroundStreamRequests.clear();
    this.preemptedBackgroundStreamRequests.clear();
    this.releaseBackgroundResumeWaiters();
    this.sessionStartupMessageIds = [];
    if (worker) {
      await this.request(
        { op: "shutdown" },
        undefined,
        undefined,
        undefined,
        WEB_TRANSPORT_SHUTDOWN_REQUEST_TIMEOUT_MS,
      ).catch(() => {});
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
    this.desiredPlaybackMessageId = null;
    this.desiredPlaybackIntentId = null;
    this.playbackCritical = false;
    this.activeBackgroundStreamRequests.clear();
    this.preemptedBackgroundStreamRequests.clear();
    this.releaseBackgroundResumeWaiters();
    this.sessionStartupMessageIds = [];
    worker?.terminate();
    this.failPending("Galer Cloud Web transport lease was lost.");
    this.publishTransportInvalidatedIfReady();
  }
}
