// Subir y reemplazar archivos: una operación con sus partes. Por cada parte, un ticket del Cloud (con la identidad del envío ya guardada),
// el envío del navegador a Telegram y el recibo; después, el commit. Reglas fail-closed del cliente:
//  - rechazo sin efecto (SEND_REJECTED / UPLOAD_FAILED) → esperar y pedir OTRO ticket para la MISMA parte (el servidor conserva la
//    identidad random_id); número de intentos acotado;
//  - resultado incierto (UNCERTAIN o 409 PART_UNCERTAIN) → nunca reenviar: la reconciliación la hace el worker; el cliente solo observa;
//  - 409 PART_BYTES_MISMATCH → el archivo reseleccionado no es el declarado: se pide volver a elegirlo, sin efecto en el proveedor;
//  - rechazo permanente → error visible; no se improvisa otra identidad.
// Todo lo que se sube va cifrado con una clave nueva por contenido (una por slot de cada operación; el MAIN cifra el suyo en
// catalogMainPack). Antes de crear la operación se cifra una vez sin guardar lo cifrado (prepareEncryptedPart, en su propio Worker) para fijar
// tamaños y SHA-256, más el SHA-256 en claro de cada parte de subida; el Worker de transporte compara cada parte antes de cifrarla y no sube
// nada si el contenido no es el declarado (PART_BYTES_MISMATCH). La clave en crudo solo viaja al Cloud en el cuerpo de POST /operations y nunca
// entra en un error ni en un log.
// Con `target` (Cowork) la misma operación REPLACE va a /cowork/:grantId/operations del DUEÑO: era y época de su biblioteca en
// toda petición (también en las lecturas), If-Match "<versión del beat>" y la versión del permiso al crearla. Sin `target`, nada cambia.
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { CatalogApiError } from "./catalogApi";
import { catalogHttpError, createCatalogHttp, readCatalogJson } from "./catalogHttp";
import { DirectSendError, type DirectFailure } from "./catalogDirectCore";
import { DIRECT_UNAVAILABLE_MESSAGE, DIRECT_WAIT, DirectUnavailableError, type DirectPort, type DirectSendRequest } from "./catalogDirectTypes";
import { prepareEncryptedPart, type EncryptedPartPrep } from "./catalogCipherPrep";
import { cipherSizeOf, generateFileKey, importFileKey } from "./catalogFileCipher";
import { abortError, sleep as wait } from "../../../lib/async";
import type { CoworkTarget } from "./catalogCoworkApi";

type TransferKind = "IMPORT" | "REPLACE";
export type TransferRole = "MASTER" | "WAV" | "ARTWORK" | "PROJECT" | "SAMPLES" | "STEMS" | "LOOP";
export interface TransferPartSpec {
  partKey: string;
  slotKey: string;
  role: TransferRole;
  partIndex: number;
  /** Bytes en claro de la parte. */
  plainSize: number;
  /** SHA-256 en claro del contenido entero del slot: identifica el audio (caché de prefijos, MAIN). */
  plainSha256: string;
  /** Tamaño y SHA-256 de los bytes CIFRADOS, los que guarda Galer Cloud (= cipherSizeOf(plainSize)). */
  size: number;
  sha256: string;
  filename?: string | null;
  mime?: string | null;
}
/** Clave de un slot tal como la recibe el Cloud: `key` es la clave en crudo en base64url. Solo existe dentro del cuerpo de la petición. */
interface TransferKey { slotKey: string; keyId: string; key: string; plainSha256: string }
/** Clave de archivo de un slot: `raw` son sus 32 bytes. Fuera de este navegador solo la recibe el Cloud; el invitado la guarda con su beat. */
export interface SlotKey { slotKey: string; keyId: string; raw: Uint8Array }
export interface TransferIntent {
  kind: TransferKind;
  parts: TransferPartSpec[];
  /** Una clave por slot de `parts`. */
  keys: TransferKey[];
  metadata?: Record<string, unknown> | null;
  beatId?: string;
  expectedVersion?: string;
  /** Solo IMPORT: el beat que trae un invitado al crear su cuenta; entra hasta un beat por encima del límite del plan. */
  guest?: true;
}
type TransferOperationStatus = "PREPARED" | "TRANSFERRING" | "VERIFYING" | "READY" | "COMMITTED" | "RECONCILE" | "CONFLICT" | "CANCELED" | "FAILED" | "BLOCKED";
interface TransferPartDto { partKey: string; slotKey: string; role: string; partIndex: number; dispatchState: "PENDING" | "DISPATCHED" | "RECEIPT" | "VERIFIED" | "FAILED"; verified: boolean; attempts: number }
export interface TransferOperationDto {
  operationId: string;
  kind: TransferKind;
  status: TransferOperationStatus;
  beatId: string;
  parts: TransferPartDto[];
  progress: { total: number; verified: number; receipts: number };
  reservation: { state: string; expiresAt: string } | null;
  result: { beatId: string; version: string; revision: string } | null;
  lastError: string | null;
  /** Solo en GET: cancelarla la termina sin efecto en el proveedor (ninguna parte pudo enviarse); el cliente la descarta (discardIfUnsent). */
  discardable?: boolean;
  replay?: boolean;
  created?: boolean;
  upload?: UploadOutcome;
}
// El navegador envió a Telegram; el recibo es un candidato (nivel CLIENT) que el worker verifica con el proveedor.
type UploadOutcome = { state: "RECEIPT"; partKey: string; attempt: number; level: "CLIENT"; verification: "PENDING_PROVIDER" };
/**
 * Ticket de envío directo: identidad persistida por el servidor ANTES del efecto. El servidor ata la parte al bot del arriendo que
 * nombra la petición (`botId`); `size` y `declaredSha256` son los de los bytes cifrados.
 */
export interface SendTicket { operationId: string; partKey: string; attempt: number; randomId: string; caption: string; chatId: string; botId: string; sessionId?: string; filename: string | null; mime: string; size: number; plainSize?: number; declaredSha256: string; level: "CLIENT" }
/**
 * Clave BGE1 de una parte al subirla: la CryptoKey no es exportable; `partIndex` es el de la parte dentro de su slot. `cipherSha256` y
 * `plainPartSha256s` salen de la misma pasada (sealContent): solo se sube si el ticket declara ese `cipherSha256`.
 */
export interface PartCipher { key: CryptoKey; keyId: string; partIndex: number; cipherSha256: string; plainPartSha256s: readonly string[] }
export type UploadPartResult = { state: "RECEIPT"; attempt: number; operation: TransferOperationDto } | { state: "UNCERTAIN"; attempt: number; operation: TransferOperationDto | null };
export type CommitResult = { status: "COMMITTED"; operation: TransferOperationDto } | { status: "CONFLICT" | "BLOCKED" | "CANCELED" | "FAILED" | "RECONCILE"; operation: TransferOperationDto; error: CatalogApiError | null } | { status: "TIMEOUT"; operation: TransferOperationDto | null };

/** Why an operation ended FAILED, as the server wrote it down: the answer to the commit may have gone to its worker, not to this page. */
export const rejectionOf = (op: TransferOperationDto): CatalogApiError | null =>
  op.status === "FAILED" && op.lastError ? new CatalogApiError(409, op.lastError, "The server did not accept this upload.", { operationId: op.operationId }) : null;

export interface CatalogTransferOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: () => string;
  token?: () => string | null;
  csrf?: () => string | null;
  /** Cabeceras de la biblioteca (era/época del contexto resuelto). */
  headers: () => { era: string; epoch: string };
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Intentos máximos por parte ante rechazos sin efecto (cada uno pide un ticket nuevo con la misma identidad). */
  maxSendAttempts?: number;
  pollIntervalMs?: number;
  maxPollMs?: number;
  idempotencyKey?: () => string;
  /** Direct B: puerto navegador ↔ Telegram. Único transporte de archivos; sin él (o sin sesión) la subida falla con DIRECT_UNAVAILABLE. */
  direct?: DirectPort | null;
  /** Reemplazar archivos del beat de otra persona con su permiso Cowork. El envío usa la sesión Direct propia. */
  target?: CoworkTarget | null;
}

const INFLIGHT: ReadonlySet<string> = new Set(["PREPARED", "TRANSFERRING", "VERIFYING", "READY"]);
const TRANSFER_DEFAULTS = Object.freeze({ timeoutMs: 20_000, maxSendAttempts: 5, pollIntervalMs: 1500, maxPollMs: 10 * 60_000 });
/** Clave nueva para un slot: una clave cifra un solo contenido (invariante del nonce de BGE1). */
export function newSlotKey(slotKey: string): SlotKey {
  const { keyId, raw } = generateFileKey();
  return { slotKey, keyId, raw };
}
/** Un contenido listo para subir cifrado: su clave (CryptoKey no exportable) y los tamaños y SHA-256 en claro y cifrado fijados con ella. */
export interface SealedContent extends EncryptedPartPrep { keyId: string; key: CryptoKey }
/**
 * Cifra el contenido una vez, sin guardar lo cifrado (prepareEncryptedPart, en su propio Worker), para declarar sus tamaños y SHA-256 antes de
 * crear la operación. Parte 0 de su slot: hoy cada slot sube en una sola parte.
 */
export async function sealContent(blob: Blob, fileKey: { keyId: string; raw: Uint8Array }): Promise<SealedContent> {
  const key = await importFileKey(fileKey.raw);
  return { keyId: fileKey.keyId, key, ...(await prepareEncryptedPart(blob, key, fileKey.keyId, 0)) };
}
const bytesMismatch = (detail: Record<string, unknown>) => new CatalogApiError(409, "PART_BYTES_MISMATCH", "The selected file doesn't match the declared one; select the same file again.", detail);

export function createCatalogTransfer(options: CatalogTransferOptions) {
  const http = createCatalogHttp(options, TRANSFER_DEFAULTS.timeoutMs);
  const sleep = options.sleep ?? wait;
  const maxSendAttempts = options.maxSendAttempts ?? TRANSFER_DEFAULTS.maxSendAttempts;
  const pollIntervalMs = options.pollIntervalMs ?? TRANSFER_DEFAULTS.pollIntervalMs;
  const maxPollMs = options.maxPollMs ?? TRANSFER_DEFAULTS.maxPollMs;
  const newKey = options.idempotencyKey ?? defaultIdempotencyKey;
  const target = options.target ?? null;
  const base = target ? `/catalog/v1/cowork/${encodeURIComponent(target.grantId)}/operations` : "/catalog/v1/operations";
  const operationPath = (operationId: string, tail = "") => `${base}/${encodeURIComponent(operationId)}${tail}`;

  interface Reply<T> { status: number; body: T; headers: Headers }
  // Política: toda escritura lleva CSRF y era/época (con `target`, también las lecturas y siempre las del dueño); Content-Type si hay
  // cuerpo; cabeceras propias del comando (Idempotency-Key…).
  // Un 429/503 con Retry-After lo expone como detail.retry_after_ms (salvo que el servidor ya lo envíe) y la respuesta conserva cabeceras.
  async function request<T>(method: "GET" | "POST" | "PUT", path: string, { body, signal, extraHeaders = {} }: { body?: unknown; signal?: AbortSignal; extraHeaders?: Record<string, string> } = {}): Promise<Reply<T>> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (method !== "GET") {
      const c = http.csrf();
      if (c) headers["X-BeatGaler-CSRF"] = c;
    }
    if (method !== "GET" || target) {
      const h = target ?? options.headers();
      headers["X-Catalog-Era"] = h.era; headers["X-Catalog-Epoch"] = h.epoch;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await http.send(method, path, { headers, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) {
      const detail = { ...((payload.detail as Record<string, unknown>) ?? {}) };
      const ra = response.headers.get("retry-after");
      if (ra && detail.retry_after_ms === undefined) detail.retry_after_ms = Number(ra) * 1000;
      throw catalogHttpError(response, payload, detail);
    }
    return { status: response.status, body: payload as T, headers: response.headers };
  }

  async function createOperation(intent: TransferIntent, { idempotencyKey = newKey(), signal }: { idempotencyKey?: string; signal?: AbortSignal } = {}): Promise<TransferOperationDto> {
    if (!target) return (await request<TransferOperationDto>("POST", base, { body: intent, signal, extraHeaders: { "Idempotency-Key": idempotencyKey } })).body;
    // Un colaborador solo reemplaza, y siempre sobre la versión del beat que leyó.
    if (intent.kind !== "REPLACE" || !intent.beatId || !intent.expectedVersion) throw new CatalogApiError(400, "INPUT_INVALID", "A collaborator can only replace files of a beat they read.", { reason: "COWORK_REPLACE" });
    return (await request<TransferOperationDto>("POST", base, { body: { ...intent, grantVersion: target.grantVersion }, signal,
      extraHeaders: { "Idempotency-Key": idempotencyKey, "If-Match": `"${intent.expectedVersion}"` } })).body;
  }
  async function getOperation(operationId: string, signal?: AbortSignal): Promise<TransferOperationDto> {
    return (await request<TransferOperationDto>("GET", operationPath(operationId), { signal })).body;
  }
  /**
   * Envío directo de una parte: ticket (identidad persistida y despacho ANTES del efecto) → envío del navegador a Telegram → recibo.
   *  - El ticket nombra el arriendo Direct vigente: el servidor ata la parte a su bot y el Worker sube con ese bot (o falla sin efecto).
   *  - Fallo sin efecto (rechazo, flood, subida) → se informa y se pide otro ticket con la MISMA identidad (random_id), tras la espera.
   *  - Los bytes cifrados no son los declarados (otro archivo) → se informa y no se envía nada (PART_BYTES_MISMATCH, sin reintento).
   *  - Incierto (respuesta perdida, error desconocido, Worker perdido) → se informa y NO se reenvía: reconcilia el servidor (C7.8).
   *  - PERMANENT/REVOKED → error visible. El recibo es un candidato; el commit exige la verificación del proveedor.
   */
  async function uploadPartDirect(direct: DirectPort, { operationId, partKey, blob, cipher, signal, onProgress }: { operationId: string; partKey: string; blob: Blob; cipher: PartCipher; signal?: AbortSignal; onProgress?: (uploadedBytes: number) => void }): Promise<UploadPartResult> {
    const base = operationPath(operationId, `/parts/${encodeURIComponent(partKey)}`);
    const uncertain = async (attempt: number): Promise<UploadPartResult> => ({ state: "UNCERTAIN", attempt, operation: await getOperation(operationId, signal).catch(() => null) });
    let lastError: CatalogApiError | null = null;
    let reopened = false;
    for (let attempt = 1; attempt <= maxSendAttempts; attempt++) {
      const lease = direct.lease();
      if (!lease) throw new CatalogApiError(503, "DIRECT_UNAVAILABLE", DIRECT_UNAVAILABLE_MESSAGE, { reason: "SESSION_NOT_READY", partKey });
      let ticket: SendTicket;
      try { ticket = (await request<SendTicket>("POST", `${base}/send-ticket`, { body: { sessionId: lease.sessionId }, signal })).body; } catch (error) {
        if (error instanceof CatalogApiError && error.code === "PART_UNCERTAIN") return uncertain(attempt);
        // Sin ticket no hubo efecto. Si el arriendo sigue siendo el de la sesión abierta, ya no vale (soltado o caducado): se reabre la sesión
        // una vez y se repite con el arriendo nuevo. Si cambió entre la lectura y el ticket (renovación con relevo), se repite con el vigente.
        if (error instanceof CatalogApiError && error.code === "SESSION_LEASE_INVALID" && attempt < maxSendAttempts) {
          lastError = error;
          if (!reopened && direct.reopen && direct.lease()?.sessionId === lease.sessionId) { reopened = true; await direct.reopen(lease.sessionId, signal).catch(() => false); }
          else await sleep(1_000);
          continue;
        }
        throw error;
      }
      const report = async (outcome: DirectFailure["kind"], code: string, retryMs: number): Promise<boolean> => {
        try { await request("POST", `${base}/send-report`, { body: { attempt: ticket.attempt, outcome, code, retryAfterMs: retryMs || null } }); return true; } catch { return false; }
      };
      const size = cipherSizeOf(blob.size);
      if (Number(ticket.size) !== size) {
        await report("UPLOAD_FAILED", "BYTES_MISMATCH", 0);
        throw bytesMismatch({ declared: ticket.size, received: size });
      }
      // Lo declarado es otro contenido (p. ej. una reanudación con otro archivo): sus SHA por parte no lo protegen; no se cifra ni se sube nada.
      if (ticket.declaredSha256 !== cipher.cipherSha256) {
        await report("UPLOAD_FAILED", "PART_BYTES_MISMATCH", 0);
        throw bytesMismatch({ declared: ticket.declaredSha256, partKey });
      }
      let sent;
      try {
        if (signal?.aborted) throw abortError();
        // El avance es la fracción que el transporte Direct B confirma haber enviado (sobre su propio total, el cifrado), llevada a la escala del archivo en claro.
        sent = await direct.send({ blob, filename: ticket.filename || partKey, mime: ticket.mime, caption: ticket.caption, randomId: ticket.randomId, chatId: ticket.chatId, transportId: ticket.botId, size,
          cipher: { ...cipher, partPlainSize: blob.size, declaredSha256: ticket.declaredSha256 } } satisfies DirectSendRequest,
        { signal, onProgress: onProgress ? (uploaded, total) => onProgress(Math.max(0, Math.min(blob.size, Math.round((uploaded * blob.size) / (total > 0 ? total : size))))) : undefined });
      } catch (error) {
        // Sin efecto posible: sesión no disponible o cancelación ANTES del envío. Todo lo demás desconocido es incierto (fail-closed).
        const failure: DirectFailure = error instanceof DirectSendError ? error.failure
          : error instanceof DirectUnavailableError || (error as { name?: string } | null)?.name === "AbortError" ? { kind: "UPLOAD_FAILED", code: error instanceof DirectUnavailableError ? "DIRECT_UNAVAILABLE" : "ABORTED", retryAfterMs: 5_000 }
          : { kind: "UNCERTAIN", code: "UNKNOWN", retryAfterMs: 60_000 };
        const reported = await report(failure.kind, failure.code, failure.retryAfterMs);
        if (!reported || failure.kind === "UNCERTAIN") return uncertain(ticket.attempt);
        if (signal?.aborted) throw error;
        if (failure.code === "PART_BYTES_MISMATCH") throw bytesMismatch({ declared: ticket.declaredSha256, partKey });
        if (failure.kind === "PERMANENT") throw new CatalogApiError(403, "SEND_REJECTED_PERMANENT", "Galer Cloud rejected the upload permanently.", { rpc: failure.code, partKey });
        if (failure.kind === "REVOKED") throw new CatalogApiError(503, "CREDENTIAL_REVOKED", "The direct session was revoked; try again.", { rpc: failure.code, partKey });
        lastError = new CatalogApiError(503, failure.kind === "UPLOAD_FAILED" ? "UPLOAD_FAILED" : "SEND_REJECTED", `Upload rejected with no effect (${failure.code}).`, { retry_after_ms: failure.retryAfterMs, same_identity: true, rpc: failure.code });
        if (attempt < maxSendAttempts) await sleep(failure.retryAfterMs || 5_000);
        continue;
      }
      // Recibo candidato: se reintenta ante fallos de red (idempotente por hash); si no se logra persistir, el servidor lo conciliará.
      const receipt = { messageId: sent.messageId, documentId: sent.documentId, size: sent.size, senderId: sent.senderId, chatId: sent.chatId };
      for (let tries = 1; ; tries++) {
        try {
          const r = await request<TransferOperationDto>("PUT", `${base}/direct-receipt`, { body: { attempt: ticket.attempt, receipt }, signal });
          return { state: "RECEIPT", attempt: ticket.attempt, operation: r.body };
        } catch (error) {
          if (error instanceof CatalogApiError && !(error.status >= 500)) throw error; // RECEIPT_CONFLICT, OPERATION_TRANSITION_INVALID…: visible
          if (tries >= 3) return uncertain(ticket.attempt);
          await sleep(Math.min(5_000, 500 * 2 ** tries));
        }
      }
    }
    throw lastError ?? new CatalogApiError(503, "SEND_REJECTED", "The transfer could not finish after several attempts.", {});
  }

  /**
   * Sube una parte (MASTER, WAV, portada o PROJECT): SIEMPRE navegador → Telegram por Direct B; el Cloud nunca recibe bytes.
   * La disponibilidad se decide UNA vez y antes de cualquier efecto: sin sesión directa en un plazo razonable → error claro y nada enviado.
   */
  async function uploadPart({ operationId, partKey, blob, cipher, signal, onProgress }: { operationId: string; partKey: string; /** En claro: el Worker lo cifra al subir. */ blob: Blob; cipher: PartCipher; signal?: AbortSignal; /** Bytes de ESTA parte ya enviados por Direct B. */ onProgress?: (uploadedBytes: number) => void }): Promise<UploadPartResult> {
    const direct = options.direct ?? null;
    const available = direct ? await direct.ready(signal, { maxWaitMs: DIRECT_WAIT.sendMs }).catch((error) => { if (signal?.aborted) throw error; return false; }) : false;
    if (!direct || !available) throw new CatalogApiError(503, "DIRECT_UNAVAILABLE", DIRECT_UNAVAILABLE_MESSAGE, { reason: direct ? "SESSION_NOT_READY" : "NO_DIRECT", partKey });
    return uploadPartDirect(direct, { operationId, partKey, blob, cipher, signal, onProgress });
  }

  /** Commit idempotente: 200 → COMMITTED; 202 → observar hasta un estado terminal o agotar el tiempo (sin reenviar nada). */
  async function commit(operationId: string, { signal }: { signal?: AbortSignal } = {}): Promise<CommitResult> {
    const started = Date.now();
    const terminal = (op: TransferOperationDto, error: CatalogApiError | null): CommitResult | null => {
      if (op.status === "COMMITTED") return { status: "COMMITTED", operation: op };
      if (!INFLIGHT.has(op.status)) return { status: op.status as "CONFLICT" | "BLOCKED" | "CANCELED" | "FAILED" | "RECONCILE", operation: op, error: error && error.code !== "OPERATION_TRANSITION_INVALID" ? error : rejectionOf(op) ?? error };
      return null;
    };
    const postCommit = async () => (await request<TransferOperationDto>("POST", operationPath(operationId, "/commit"), { signal })).body;
    let op: TransferOperationDto | null = null;
    try {
      op = await postCommit();
      const t = terminal(op, null); if (t) return t;
    } catch (error) {
      if (!(error instanceof CatalogApiError) || !["VERSION_CONFLICT", "OPERATION_TRANSITION_INVALID", "RESERVATION_INVALID", "QUOTA_EXCEEDED", "NAME_TAKEN"].includes(error.code)) throw error;
      const current = await getOperation(operationId, signal);
      return terminal(current, error) ?? { status: current.status === "READY" ? "FAILED" : "RECONCILE", operation: current, error };
    }
    while (Date.now() - started < maxPollMs) {
      if (signal?.aborted) break;
      await sleep(pollIntervalMs);
      op = await getOperation(operationId, signal);
      const t = terminal(op, null); if (t) return t;
      if (op.status === "READY") {
        try { const t2 = terminal(await postCommit(), null); if (t2) return t2; } catch (error) {
          if (!(error instanceof CatalogApiError)) throw error;
          const current = await getOperation(operationId, signal);
          const t3 = terminal(current, error); if (t3) return t3;
        }
      }
    }
    return { status: "TIMEOUT", operation: op };
  }
  async function cancel(operationId: string, signal?: AbortSignal): Promise<TransferOperationDto> {
    return (await request<TransferOperationDto>("POST", operationPath(operationId, "/cancel"), { signal })).body;
  }
  async function renewReservation(operationId: string, signal?: AbortSignal): Promise<TransferOperationDto> {
    // Solo una importación reserva plaza; la operación de un colaborador no tiene reserva que renovar.
    if (target) throw new CatalogApiError(404, "NOT_FOUND", "A collaborator's replace holds no reservation.", { operationId });
    return (await request<TransferOperationDto>("POST", operationPath(operationId, "/reservation/renew"), { signal })).body;
  }

  return Object.freeze({ createOperation, getOperation, uploadPart, commit, cancel, renewReservation });
}
export type CatalogTransfer = ReturnType<typeof createCatalogTransfer>;
