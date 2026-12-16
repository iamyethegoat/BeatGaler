import type { WebTransportSession } from "./webTransportSession";
import type { WebVaultPeerRef } from "./webVaultPeerCache";
import type { TempAuthBinding, TempAuthMetadata, TempAuthSessionState } from "./webTempAuth";

/** Clave temporal preparada en el Worker (el handshake MTProto no bloquea la página). `handle` solo vale para bind/release. */
export interface WebTransportTempAuthPrepared { handle: string; dcId: number; metadata: TempAuthMetadata }
export interface WebTransportTempAuthBound { authKey: Uint8Array; primaryDcs: unknown; sessionState: TempAuthSessionState }

/** Chat de almacenamiento de cada lectura y envío (hoy, el vault de la sesión); el Worker rechaza sin tocar Telegram uno ajeno a su sesión. */
type StorageChatTarget = { chatId: string };
/** E70 (Direct B): envío con la identidad (random_id) y el caption fijados por el servidor en el ticket. */
export interface WebTransportCatalogSendInput extends StorageChatTarget {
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
export interface WebTransportCatalogReadInput extends StorageChatTarget {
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

export type WebTransportErrorCode =
  | "ROUTE_MISSING"
  | "MEDIA_UNAVAILABLE"
  | "TRANSFER_FAILED"
  | "SESSION_INVALID"
  | "PEER_NOT_RESOLVED"
  | "CANCELLED";

export interface WebTransportProgress { uploadedBytes: number; totalBytes: number; }

export type WebTransportWorkerCommand =
  | {
      requestId: string;
      op: "initialize";
      /** Renovación de la clave de la MISMA sesión (replaceCredentials): el cliente nuevo releva al vigente sin cortes (ver `renewal` del Worker). */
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
  | { requestId: string; op: "verify" }
  /** Cancela una lectura del catálogo en curso. */
  | { requestId: string; op: "cancel"; targetRequestId: string }
  | { requestId: string; op: "catalog_send"; input: WebTransportCatalogSendInput }
  | { requestId: string; op: "catalog_read"; input: WebTransportCatalogReadInput }
  | { requestId: string; op: "temp_auth_prepare"; dcId: number }
  | { requestId: string; op: "temp_auth_bind"; handle: string; binding: TempAuthBinding }
  | { requestId: string; op: "temp_auth_release"; handle: string }
  | { requestId: string; op: "shutdown" };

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
  /** Latido de una lectura del catálogo: bytes de este trozo ya recibidos (también al obtener carril). Mide la inactividad, no el plazo total. */
  | { requestId: string; event: "read-progress"; loadedBytes: number };
