import type { DirectCipher, DirectSendCipher } from "../library/catalog/catalogDirectTypes";
import type { WebTransportSession } from "./webTransportSession";
import type { WebVaultPeerRef } from "./webVaultPeerCache";
import type { TempAuthBinding, TempAuthMetadata, TempAuthSessionState } from "./webTempAuth";

/** Clave temporal preparada en el Worker (el handshake MTProto no bloquea la página). `handle` solo vale para bind/release. */
export interface WebTransportTempAuthPrepared { handle: string; dcId: number; metadata: TempAuthMetadata }
export interface WebTransportTempAuthBound { authKey: Uint8Array; primaryDcs: unknown; sessionState: TempAuthSessionState }

/** Cajón (canal de almacenamiento compartido) de la sesión. `peer`: el que la página recuerda para el bot de la sesión, si lo hay. */
interface WebTransportDrawer { chatId: string; writable: boolean; peer: WebVaultPeerRef | null }
/** Peers de cajones resueltos por el Worker, para que la página los recuerde por bot y chat: `verify` devuelve los escribibles. */
export type WebTransportVerifiedPeers = Array<{ chatId: string; peer: WebVaultPeerRef }>;

/** Chat de almacenamiento de cada lectura y envío: un cajón de la sesión; el Worker rechaza sin tocar Telegram uno ajeno a ella. */
type StorageChatTarget = { chatId: string };
/** E70 (Direct B): envío con la identidad (random_id) y el caption fijados por el servidor en el ticket. */
export interface WebTransportCatalogSendInput extends StorageChatTarget {
  /** Bot del ticket (`transport_bots.id`): si no es el de la sesión, SESSION_BOT_MISMATCH sin efecto. */
  transportId: string;
  /** Datos en claro: el Worker los cifra al subir. */
  file: Blob;
  filename: string;
  mime: string;
  caption: string;
  randomId: string;
  /** Tamaño cifrado. */
  size: number;
  cipher: DirectSendCipher;
}
/**
 * Lectura de un rango EN CLARO de una parte cifrada: `offset` múltiplo de 65.520 y fin en múltiplo de 65.520 o en el final de la parte; como
 * mucho 256 trozos (WEB_CATALOG_READ_MAX_BYTES cifrados) por llamada; el llamador encadena rangos.
 * `documentId` y `cipherSize` los fija PostgreSQL: un mensaje que no coincide es MEDIA_MISMATCH.
 * `priority`: "audio" usa los carriles de datos sin tope y pasa delante de las lecturas de fondo (portadas, prefijos), que no ocupan más de
 * `carriles − 2` a la vez. `hash`: SHA-256 de los bytes CIFRADOS, calculado en el Worker según llegan; se encadena entre llamadas consecutivas
 * de la misma lectura (`session`) y la llamada `final` devuelve el resumen. Un hueco o desorden entre llamadas descarta la sesión (sin resumen).
 */
export interface WebTransportCatalogReadInput extends StorageChatTarget {
  messageId: number;
  documentId: string;
  cipherSize: number;
  offset: number;
  length: number;
  priority?: "audio" | "background";
  hash?: { session: string; final: boolean };
  cipher: DirectCipher;
}
/** `buffer`: datos en claro; `totalBytes`: tamaño en claro de la parte; `sha256`: de los bytes cifrados, solo en la llamada final de una lectura con `hash` íntegra. */
export interface WebTransportCatalogReadResult { buffer: ArrayBuffer; totalBytes: number; sha256?: string }
/** Bytes cifrados como máximo por lectura (256 trozos BGE1). */
export const WEB_CATALOG_READ_MAX_BYTES = 16 * 1024 * 1024;
export interface WebTransportCatalogSendResult { messageId: number; documentId: string | null; size: number; senderId: string; chatId: string }
export interface WebTransportDirectFailure { kind: "REJECTED" | "UPLOAD_FAILED" | "PERMANENT" | "REVOKED" | "UNCERTAIN"; code: string; retryAfterMs: number }

/** Tope del tamaño CIFRADO de una parte. */
export const WEB_DIRECT_MAX_FILE_BYTES = 1900 * 1024 * 1024;

export type WebTransportErrorCode =
  | "ROUTE_MISSING"
  | "MEDIA_UNAVAILABLE"
  /** El mensaje no es el objeto que fijó PostgreSQL (otro documento u otro tamaño). Permanente. */
  | "MEDIA_MISMATCH"
  /** BGE1 rechazó los bytes (etiqueta, truncado, bytes de más o trozo con otra longitud). Permanente: nunca se reintenta en silencio. */
  | "DECRYPT_FAILED"
  | "TRANSFER_FAILED"
  | "SESSION_INVALID"
  | "PEER_NOT_RESOLVED"
  | "CANCELLED";

export interface WebTransportProgress { uploadedBytes: number; totalBytes: number; }

export type WebTransportWorkerCommand =
  | {
      requestId: string;
      op: "initialize";
      /** Renovación de la clave (replaceCredentials): el cliente nuevo releva al vigente sin cortes (ver `renewal` del Worker). */
      renewal?: boolean;
      /** Con `renewal`: el arriendo nuevo sustituye al vigente con otro bot (la página ya comprobó que lo reemplaza). */
      handover?: boolean;
      /**
       * Ola 3: sesión de solo lectura del visitante de un enlace (bot VISITOR). Ningún cajón admite envíos (`catalog_send` → ROUTE_MISSING), el
       * peer de cada cajón se resuelve en su primera lectura y un FLOOD_WAIT de más de 5 s se avisa con el evento `flood`.
       */
      readOnly?: boolean;
      session: Pick<WebTransportSession,
        | "session_id"
        | "user_id"
        | "transport_id"
        | "transport_user_id"
        | "lease_state"
        | "temp_auth_key"
        | "temp_session_id"
        | "temp_session_state"
        | "temp_primary_dcs"
      > & {
        drawers: WebTransportDrawer[];
        expected_bot_id: string;
        temp_api_id: number;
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
  /** Latido de una lectura del catálogo: bytes cifrados de esta llamada ya recibidos (también al obtener carril). Mide la inactividad, no el plazo total. */
  | { requestId: string; event: "read-progress"; loadedBytes: number }
  /** Sin petición: tras `verify`, los peers de los cajones de solo lectura (SEALED) que el Worker resolvió en segundo plano para `botId`. */
  | { event: "drawer-peers"; botId: string; peers: WebTransportVerifiedPeers }
  /** Sin petición, solo en una sesión `readOnly`: Telegram pidió esperar `retryAfterMs` (> 5 s) al bot del arriendo `sessionId`. */
  | { event: "flood"; sessionId: string; botId: string; retryAfterMs: number };
