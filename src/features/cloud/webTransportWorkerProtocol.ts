import type { WebTransportMembershipProof, WebTransportSession } from "./webTransportSession";
import type { WebVaultPeerRef } from "./webVaultPeerCache";
import type { TempAuthBinding, TempAuthMetadata, TempAuthSessionState } from "./webTempAuth";

/** Clave temporal preparada en el Worker (el handshake MTProto no bloquea la página). `handle` solo vale para bind/release. */
export interface WebTransportTempAuthPrepared { handle: string; dcId: number; metadata: TempAuthMetadata }
export interface WebTransportTempAuthBound { authKey: Uint8Array; primaryDcs: unknown; sessionState: TempAuthSessionState }

export interface WebTransportUploadInput {
  file: File;
  filename: string;
  beatId: string;
  kind: "MASTER" | "WAV" | "LOOP" | "PROJECT" | "STEMS" | "ARTWORK" | "OTHER";
  threadId: number;
}

/** E70 (Direct B): envío al vault con la identidad (random_id) y el caption fijados por el servidor en el ticket. */
export interface WebTransportCatalogSendInput {
  file: Blob;
  filename: string;
  mime: string;
  caption: string;
  randomId: string;
  size: number;
}
/**
 * E70: lectura de un rango de un mensaje del vault (hasta WEB_CATALOG_READ_MAX_BYTES por llamada; el llamador encadena rangos).
 * `priority`: "audio" usa los carriles de datos sin tope y pasa delante de las lecturas de fondo (portadas, prefijos), que no ocupan más de
 * `carriles − 2` a la vez. `hash`: SHA-256 calculado en el Worker; una lectura de un solo trozo (offset 0 y `final`) lo calcula con WebCrypto
 * al terminar; si hay varios, se encadena según llegan entre trozos consecutivos de la misma lectura (`session`) y el trozo `final` devuelve
 * el resumen. Un hueco o desorden entre trozos descarta la sesión (sin resumen).
 */
export interface WebTransportCatalogReadInput {
  messageId: number;
  offset: number;
  length: number;
  priority?: "audio" | "background";
  hash?: { session: string; final: boolean };
}
export interface WebTransportCatalogReadResult { buffer: ArrayBuffer; totalBytes: number; /** Solo en el trozo final de una lectura con `hash` íntegra. */ sha256?: string }
export const WEB_CATALOG_READ_MAX_BYTES = 16 * 1024 * 1024;
export interface WebTransportCatalogSendResult { messageId: number; documentId: string | null; size: number; senderId: string; chatId: string }
export interface WebTransportDirectFailure { kind: "REJECTED" | "UPLOAD_FAILED" | "PERMANENT" | "REVOKED" | "UNCERTAIN"; code: string; retryAfterMs: number }

export const WEB_DIRECT_MAX_FILE_BYTES = 1900 * 1024 * 1024;
export const WEB_PLAYBACK_FIRST_CHUNK_KB = 64;
export const WEB_PLAYBACK_FIRST_CHUNK_BYTES = WEB_PLAYBACK_FIRST_CHUNK_KB * 1024;
export const DEFAULT_PLAYBACK_DATA_LANES = 7;
export const WEB_PLAYBACK_DATA_LANES = DEFAULT_PLAYBACK_DATA_LANES;
export const STARTUP_PREFIX_BYTES = 64 * 1024;
export const WEB_PLAYBACK_PREFETCH_TARGET_SECONDS = Number.POSITIVE_INFINITY;
export const WEB_PLAYBACK_PREFETCH_MAX_BYTES = STARTUP_PREFIX_BYTES;

export type WebTransportErrorCode =
  | "ROUTE_MISSING"
  | "MEDIA_UNAVAILABLE"
  | "TRANSFER_FAILED"
  | "SESSION_INVALID"
  | "PEER_NOT_RESOLVED"
  | "CANCELLED";

export interface WebTransportStoredFile {
  telegram_file_id: string;
  telegram_message_id: number;
  index: number;
  size: number;
  filename: string;
}
export interface WebTransportUploadResult {
  telegram_file_id: string;
  telegram_message_id: number;
  filename: string;
  original_size: number;
  parts: [WebTransportStoredFile];
  transport: "direct-web";
}
export interface WebTransportProgress { uploadedBytes: number; totalBytes: number; }
export interface WebTransportPrefetchInput { messageId: number; mimeType?: string | null; offsetBytes?: number; /** Diagnostics only; never affects scheduling. */ traceIntentId?: number; }
export interface WebTransportPrefetchResult {
  messageId: number;
  totalBytes: number;
  mimeType: string;
  prefix: ArrayBuffer;
  playableSeconds?: number;
  targetMet?: boolean;
}
export interface WebTransportPrefetchBatchInput {
  inputs: WebTransportPrefetchInput[];
  targetPlayableSeconds?: number;
  maxBytesPerFile?: number;
  maxConcurrency?: number;
}
export interface WebTransportPrefetchChunk {
  messageId: number;
  totalBytes: number;
  mimeType: string;
  offsetBytes: number;
  chunk: ArrayBuffer;
  downloadedBytes: number;
  playableSeconds: number;
  targetMet: boolean;
}
export interface WebTransportPrefetchTerminal {
  messageId: number;
  status: "READY" | "FAILED";
  code?: WebTransportErrorCode;
  error?: string;
  preempted?: boolean;
}
export type WebTransportPrefetchBatchItemResult =
  | { ok: true; result: WebTransportPrefetchResult & { playableSeconds: number; targetMet: boolean } }
  | { ok: false; messageId: number; error: string; code?: WebTransportErrorCode; preempted?: boolean };
export interface WebTransportPrefetchBatchResult { results: WebTransportPrefetchBatchItemResult[]; }
export interface WebTransportStreamInput {
  messageId: number;
  mimeType?: string | null;
  offsetBytes?: number;
  purpose?: "playback" | "export" | "other";
  /** Diagnostics only; never affects transport behavior. */
  traceIntentId?: number;
}
export interface WebTransportStreamResult { messageId: number; totalBytes: number; mimeType: string; }

export type WebTransportWorkerCommand = (
  | {
      requestId: string;
      op: "initialize";
      startupMessageIds: number[];
      /** Renovación de la clave de la MISMA sesión (replaceCredentials): el cliente nuevo releva al vigente sin cortar lecturas. */
      renewal?: boolean;
      session: Pick<WebTransportSession,
        | "chat_id"
        | "user_id"
        | "transport_id"
        | "transport_user_id"
        | "lease_state"
        | "temp_auth_key"
        | "temp_session_id"
        | "temp_session_state"
        | "temp_primary_dcs"
      > & {
        expected_bot_id: string;
        temp_api_id: number;
        vault_peer?: WebVaultPeerRef | null;
      };
    }
  | { requestId: string; op: "verify_identity" }
  | { requestId: string; op: "verify"; membership?: WebTransportMembershipProof | null }
  | { requestId: string; op: "prefetch"; input: WebTransportPrefetchInput }
  | { requestId: string; op: "prefetch_batch"; input: WebTransportPrefetchBatchInput }
  | { requestId: string; op: "prefetch_batch_cancel"; targetRequestId: string; messageId?: number }
  | { requestId: string; op: "playback_focus"; messageId: number; traceIntentId?: number }
  | { requestId: string; op: "playback_stable"; messageId: number; traceIntentId?: number }
  | { requestId: string; op: "playback_release"; messageId: number; traceIntentId?: number }
  | { requestId: string; op: "stream"; input: WebTransportStreamInput }
  | { requestId: string; op: "stream_ack"; targetRequestId: string }
  | { requestId: string; op: "cancel"; targetRequestId: string }
  | { requestId: string; op: "upload"; input: WebTransportUploadInput }
  | { requestId: string; op: "catalog_send"; input: WebTransportCatalogSendInput }
  | { requestId: string; op: "catalog_read"; input: WebTransportCatalogReadInput }
  | { requestId: string; op: "temp_auth_prepare"; dcId: number }
  | { requestId: string; op: "temp_auth_bind"; handle: string; binding: TempAuthBinding }
  | { requestId: string; op: "temp_auth_release"; handle: string }
  | { requestId: string; op: "shutdown" }) & {
    stage1TraceContext?: { correlation_id: string; account_label: string; task2_passive_ping_trace?: boolean };
  };

/** Despertador compartido (Worker y página): `wait(maxMs?)` termina en el siguiente `wakeAll()` o al vencer su plazo, si lo tiene. */
export function createWakeup(): { wait(maxMs?: number): Promise<void>; wakeAll(): void } {
  const waiters = new Set<() => void>();
  return {
    wait: maxMs => new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); waiters.delete(done); resolve(); };
      const timer = maxMs === undefined ? undefined : setTimeout(done, Math.max(0, maxMs));
      waiters.add(done);
    }),
    wakeAll: () => { for (const wake of Array.from(waiters)) wake(); },
  };
}

export type WebTransportWorkerRequest = WebTransportWorkerCommand extends infer Command
  ? Command extends { requestId: string }
    ? Omit<Command, "requestId">
    : never
  : never;

export type WebTransportWorkerResponse =
  | { requestId: string; ok: true; result?: unknown }
  | { requestId: string; ok: false; error: string; code?: WebTransportErrorCode; failure?: WebTransportDirectFailure }
  | { requestId: string; event: "progress"; progress: WebTransportProgress }
  | { requestId: string; event: "download-chunk"; chunk: ArrayBuffer; downloadedBytes: number; totalBytes: number }
  /** Latido de una lectura del catálogo: bytes de este trozo ya recibidos (también al obtener carril). Mide la inactividad, no el plazo total. */
  | { requestId: string; event: "read-progress"; loadedBytes: number }
  | { requestId: string; event: "prefetch-chunk"; progress: WebTransportPrefetchChunk }
  | { requestId: string; event: "prefetch-terminal"; terminal: WebTransportPrefetchTerminal }
  | { requestId: string; event: "stage1-trace"; trace: { stage: string; at_ms: number; monotonic_ms?: number; correlation_id: string; account_label: string; detail?: Record<string, unknown> } };
