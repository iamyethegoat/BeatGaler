// E70 — Direct B (Web): núcleo puro del envío directo navegador → Telegram y de la clasificación de fallos.
// Se ejecuta DENTRO del Worker de datos existente (mtcute 0.31.0, identidad de bot con clave temporal) pero no importa mtcute: recibe el
// cliente y los constructores, de modo que las reglas (identidad de envío, orden subida→envío, clasificación fail-closed) se prueban con dobles.
//
// Reglas (espejo de CONTRATO C7.3–C7.8 y del ERROR_TABLE de cloud-server/catalog/transport-gateway.js):
//  - la subida del archivo (`uploadFile`) NO crea mensajes: cualquier fallo allí es «sin efecto» (UPLOAD_FAILED, reintentable);
//  - el envío (`sendMedia`) lleva el `randomId` y el caption que fijó el servidor en el ticket (persistidos ANTES del efecto);
//  - un error RPC explícito en el envío es la respuesta a esa petición (sin efecto): FLOOD/SLOWMODE/…→ REJECTED; permisos → PERMANENT;
//    clave/sesión revocada → REVOKED; TODO lo demás (red, timeout, respuesta sin id, error desconocido) → UNCERTAIN: el efecto pudo ocurrir y
//    NUNCA se reenvía por iniciativa del cliente (RESEND_POLICY.uncertain = BLOCKED; reconcilia el servidor).
// Ola 2 (BGE1): lo que llega a Telegram son los bytes CIFRADOS. Una clave cifra un solo contenido: antes de cifrar cada parte de subida, el
// núcleo compara el SHA-256 de su texto en claro con el de la pasada que fijó lo declarado y, si no coincide (el archivo cambió), ni la cifra ni
// la sube (PART_BYTES_MISMATCH, sin efecto); así nunca salen dos contenidos con los mismos nonces. Además lleva el SHA-256 ordenado de lo
// cifrado y no envía el mensaje si no es el declarado en el ticket.
import { sleep } from "../../../lib/async";
import { readBlobAsArrayBuffer } from "../../../lib/readBlob";
import { sha256Digest } from "./catalogDigest";
import type { DirectCipher, DirectSendCipher } from "./catalogDirectTypes";
import { CHUNKS_PER_UPLOAD_PART, UPLOAD_PART_PLAIN_BYTES, cipherSizeOf, encryptPart } from "./catalogFileCipher";
import { Sha256 } from "./catalogSha256";

export type DirectFailureKind = "REJECTED" | "UPLOAD_FAILED" | "PERMANENT" | "REVOKED" | "UNCERTAIN";
export interface DirectFailure { kind: DirectFailureKind; code: string; retryAfterMs: number }
export class DirectSendError extends Error {
  constructor(readonly failure: DirectFailure, message?: string) {
    super(message ?? `${failure.kind}: ${failure.code}`);
    this.name = "DirectSendError";
  }
}

const REJECTED_RE = /^(FLOOD_WAIT_(\d+)|SLOWMODE_WAIT_(\d+)|FILE_REFERENCE_EXPIRED|FILE_PART_\d+_MISSING|FILE_PARTS_INVALID|FILE_PART_INVALID|FILE_PART_SIZE_INVALID|MEDIA_EMPTY|[A-Z_]+_MIGRATE_\d+)$/;
const PERMANENT_RE = /^(CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHAT_SEND_MEDIA_FORBIDDEN|CHAT_RESTRICTED|USER_BANNED_IN_CHANNEL|CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID|CHAT_ID_INVALID|INPUT_USER_DEACTIVATED|MESSAGE_TOO_LONG|MEDIA_INVALID|DOCUMENT_INVALID|MEDIA_CAPTION_TOO_LONG|TOPIC_CLOSED|TOPIC_DELETED|MSG_ID_INVALID|MESSAGE_ID_INVALID)$/;
const REVOKED_RE = /^(AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_PERM_EMPTY|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|USER_DEACTIVATED_BAN|API_ID_INVALID|ACTIVE_USER_REQUIRED|BOT_INVALID|TEMP_AUTH_KEY_EMPTY)$/;
const DEFAULT_WAIT_MS = 5_000;

function rpcText(error: unknown): string {
  const e = error as { text?: unknown; errorMessage?: unknown; code?: unknown; message?: unknown } | null;
  for (const candidate of [e?.text, e?.errorMessage, e?.message]) if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  return "";
}

/** `stage`: en `upload` ningún fallo tiene efecto; en `send` solo un error RPC explícito prueba la ausencia de efecto. */
export function classifyDirectError(error: unknown, stage: "upload" | "send"): DirectFailure {
  const text = rpcText(error);
  const token = /[A-Z][A-Z0-9_]{3,}/.exec(text)?.[0] ?? "";
  if (REVOKED_RE.test(token)) return { kind: "REVOKED", code: token, retryAfterMs: 0 };
  if (stage === "upload") {
    if (PERMANENT_RE.test(token)) return { kind: "PERMANENT", code: token, retryAfterMs: 0 };
    const wait = /^FLOOD_WAIT_(\d+)$/.exec(token);
    return { kind: "UPLOAD_FAILED", code: token || "UPLOAD_ERROR", retryAfterMs: wait ? Math.max(1_000, Number(wait[1]) * 1_000) : DEFAULT_WAIT_MS };
  }
  const rejected = REJECTED_RE.exec(token);
  if (rejected) {
    const seconds = Number(rejected[2] ?? rejected[3] ?? 0);
    return { kind: "REJECTED", code: token, retryAfterMs: seconds > 0 ? Math.max(1_000, seconds * 1_000) : DEFAULT_WAIT_MS };
  }
  if (PERMANENT_RE.test(token)) return { kind: "PERMANENT", code: token, retryAfterMs: 0 };
  // RANDOM_ID_DUPLICATE significa que ya existe un efecto con esta identidad: conciliar, no reenviar.
  return { kind: "UNCERTAIN", code: token || "UNKNOWN", retryAfterMs: 60_000 };
}

export interface DirectSendInput {
  /** Datos en claro de la parte (`cipher.partPlainSize` bytes). */
  file: Blob;
  filename: string;
  mime: string;
  caption: string;
  /** int64 con signo, en texto decimal, fijado por el servidor. */
  randomId: string;
  /** Tamaño cifrado (= cipherSizeOf(file.size)). */
  size: number;
  cipher: DirectSendCipher;
}
export interface DirectSendReceipt { messageId: number; documentId: string | null; size: number }

export interface DirectSendDeps {
  client: {
    uploadFile(params: { file: Blob; fileName: string; fileSize: number; fileMime: string; progressCallback?: (uploaded: number, total: number) => void }): Promise<unknown>;
    sendMedia(chatId: number, media: unknown, params: { silent: boolean; randomId: unknown; progressCallback?: (uploaded: number, total: number) => void }): Promise<unknown>;
  };
  /** Construye InputMedia.document(uploaded, …) con el SDK real (inyectado). */
  makeMedia(uploaded: unknown, options: { fileName: string; fileMime: string; fileSize: number; caption: string }): unknown;
  /** Texto decimal → Long con signo (SDK real). */
  toLong(decimal: string): unknown;
  chatId: number;
  onProgress?(uploadedBytes: number, totalBytes: number): void;
  /** E78: subida por partes reanudable para archivos grandes (≥ RESUMABLE_MIN_BYTES). Sin ella, todo va por `uploadFile`. */
  resumable?: ResumableUploadDeps & {
    /** Progreso conservado entre intentos del MISMO envío (misma identidad random_id): un reintento continúa, no empieza de cero. */
    load(randomId: string): ResumableUploadState | null;
    save(randomId: string, state: ResumableUploadState | null): void;
    /** InputFile del SDK para un archivo ya subido por partes. */
    makeInputFile(state: ResumableUploadState, fileName: string): unknown;
  };
}

// ---------- E78: subida por partes reanudable ----------
// Evidencia de proveedor (E77, sandbox real): Telegram acepta partes de un mismo archivo subidas con claves de autorización distintas del mismo
// bot y permite publicarlo con otra clave. Por eso una renovación de la clave temporal (que sustituye el cliente MTProto del Worker) no obliga a
// empezar de cero: se conserva la identidad del archivo (file_id) y las partes confirmadas, se repite solo la parte en curso y se continúa.
// Subir partes nunca crea mensajes: cualquier fallo aquí es SIN efecto. El archivo se lee por trozos (jamás entero en memoria).
// BGE1: la parte de subida n son 8 trozos cifrados, los datos [n·524.160, …) cifrados desde el trozo n·8. Es determinista: repetir una parte
// tras una renovación da los mismos bytes.
export const RESUMABLE_MIN_BYTES = 10 * 1024 * 1024; // tamaño cifrado; por debajo, la subida simple termina en segundos
export const UPLOAD_PART_BYTES = 512 * 1024;
export const UPLOAD_MAX_PARTS = 4000; // límite del proveedor (≈ 2000 MiB con partes de 512 KiB; el tope de PROJECT del plan es 1,9 GB)
/** Partes subidas cuyo SHA espera a una anterior: como mucho estas en memoria (una parte no empieza más allá de esta ventana). */
const SHA_WINDOW_PARTS = 8;
/**
 * SHA-256 ordenado de los bytes cifrados ya subidos: `next` es la primera parte sin encadenar y `ahead`, las subidas después de ella.
 * `digest` queda fijado al encadenar la última. Vive con el progreso: si la subida vuelve a empezar desde cero, el SHA también.
 */
interface CipherShaState { hasher: Sha256; next: number; ahead: Map<number, Uint8Array>; digest: string | null }
/** `plainPartSha256s`: el SHA-256 en claro de cada parte, fijado con el progreso; toda parte se compara con él antes de cifrarse. */
export interface ResumableUploadState { fileId: unknown; keyId: string; size: number; partBytes: number; totalParts: number; plainPartSha256s: readonly string[]; done: Set<number>; sha: CipherShaState }
type UploadCipher = DirectCipher & Pick<DirectSendCipher, "plainPartSha256s">;
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, i) => value === b[i]);
/** El progreso anterior solo vale para el mismo contenido cifrado con la misma clave (mismo tamaño, troceado y SHA en claro por parte). */
function resumeOrStart(previous: ResumableUploadState | null, size: number, cipher: UploadCipher, newFileId: () => unknown): ResumableUploadState {
  const totalParts = Math.ceil(size / UPLOAD_PART_BYTES);
  if (previous && previous.size === size && previous.keyId === cipher.keyId && previous.partBytes === UPLOAD_PART_BYTES && previous.totalParts === totalParts &&
    sameList(previous.plainPartSha256s, cipher.plainPartSha256s)) return previous;
  return { fileId: newFileId(), keyId: cipher.keyId, size, partBytes: UPLOAD_PART_BYTES, totalParts, plainPartSha256s: cipher.plainPartSha256s, done: new Set<number>(),
    sha: { hasher: new Sha256(), next: 0, ahead: new Map(), digest: null } };
}
/** Los bytes no son los declarados (otro archivo o clave): sin efecto y sin enviar. */
const bytesMismatch = () => new DirectSendError({ kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH", retryAfterMs: 0 }, "upload: file bytes differ from the declared SHA-256");
export interface ResumableUploadDeps {
  /** Sube UNA parte con el cliente vigente en ese momento (tras una renovación de clave es otro cliente). */
  savePart(args: { fileId: unknown; index: number; totalParts: number; bytes: Uint8Array }): Promise<void>;
  /** Espera a que vuelva a haber cliente listo (renovación de clave en curso). Rechaza si no vuelve en plazo. */
  waitReady(): Promise<void>;
  newFileId(): unknown;
  sleep?(ms: number): Promise<void>;
  concurrency?: number;
  maxAttemptsPerPart?: number;
}
export async function uploadResumable(deps: ResumableUploadDeps, file: Blob, cipher: UploadCipher, previous: ResumableUploadState | null, onProgress?: (uploadedBytes: number, totalBytes: number) => void): Promise<ResumableUploadState> {
  const plainSize = file.size;
  if (plainSize <= 0 || plainSize !== cipher.partPlainSize) throw new DirectSendError({ kind: "PERMANENT", code: "FILE_SIZE_MISMATCH", retryAfterMs: 0 });
  const size = cipherSizeOf(plainSize);
  const totalParts = Math.ceil(size / UPLOAD_PART_BYTES);
  if (totalParts > UPLOAD_MAX_PARTS) throw new DirectSendError({ kind: "PERMANENT", code: "FILE_TOO_LARGE", retryAfterMs: 0 });
  const state = resumeOrStart(previous, size, cipher, deps.newFileId);
  const pause = deps.sleep ?? sleep;
  const maxAttempts = deps.maxAttemptsPerPart ?? 6;
  const uploadedBytes = () => Math.min(size, state.done.size * UPLOAD_PART_BYTES);
  onProgress?.(uploadedBytes(), size);
  let cursor = 0; let failure: unknown = null;
  let advanced: Array<() => void> = []; // quien espera a que el SHA avance (ventana llena) o a un fallo
  const wake = () => { const waiting = advanced; advanced = []; for (const resume of waiting) resume(); };
  // La parte siguiente sin subir, sin salirse de la ventana del SHA. No hay bloqueo: la primera parte sin encadenar ya está en curso.
  const take = async (): Promise<number | null> => {
    for (;;) {
      if (failure !== null) return null;
      while (cursor < totalParts && state.done.has(cursor)) cursor++;
      if (cursor >= totalParts) return null;
      if (cursor < state.sha.next + SHA_WINDOW_PARTS) return cursor++;
      await new Promise<void>((resume) => advanced.push(resume));
    }
  };
  const chain = (index: number, bytes: Uint8Array) => {
    const sha = state.sha;
    sha.ahead.set(index, bytes);
    const before = sha.next;
    for (let part = sha.ahead.get(sha.next); part; part = sha.ahead.get(sha.next)) { sha.hasher.update(part); sha.ahead.delete(sha.next); sha.next++; }
    if (sha.next === state.totalParts && sha.digest === null) sha.digest = sha.hasher.digestHex();
    if (sha.next !== before) wake();
  };
  async function worker(): Promise<void> {
    for (let index = await take(); index !== null && failure === null; index = await take()) {
      let bytes: Uint8Array;
      try {
        const from = index * UPLOAD_PART_PLAIN_BYTES;
        const plain = new Uint8Array(await readBlobAsArrayBuffer(file.slice(from, Math.min(plainSize, from + UPLOAD_PART_PLAIN_BYTES))));
        if (await sha256Digest(plain) !== state.plainPartSha256s[index]) throw bytesMismatch(); // el archivo cambió: ni se cifra ni se sube
        bytes = await encryptPart(cipher.key, cipher.keyId, cipher.partIndex, plain, plainSize, index * CHUNKS_PER_UPLOAD_PART);
      } catch (error) { failure = error; wake(); return; }
      for (let attempt = 1; failure === null; attempt++) {
        try { await deps.savePart({ fileId: state.fileId, index, totalParts, bytes }); state.done.add(index); chain(index, bytes); onProgress?.(uploadedBytes(), size); break; } catch (error) {
          const c = classifyDirectError(error, "upload");
          if (c.kind === "PERMANENT" || c.kind === "REVOKED" || attempt >= maxAttempts) { failure = error; wake(); return; }
          // Rechazo temporal, corte de red o sustitución del cliente: se espera a que haya cliente listo y se REPITE la misma parte (idempotente).
          await pause(Math.min(5_000, c.retryAfterMs > 0 && c.kind === "REJECTED" ? c.retryAfterMs : 300 * attempt));
          try { await deps.waitReady(); } catch (notReady) { failure = notReady; wake(); return; }
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(deps.concurrency ?? 3, totalParts)) }, () => worker()));
  if (failure !== null) throw failure; // el progreso (y su SHA) queda en `state`: el llamador lo conserva para el siguiente intento
  return state;
}

const RANDOM_ID_RE = /^-?(0|[1-9][0-9]{0,18})$/;

const KEY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const validCipher = (c: DirectSendCipher | undefined): boolean => Boolean(c && typeof c.key === "object" && c.key !== null &&
  KEY_ID_RE.test(String(c.keyId)) && Number.isInteger(c.partIndex) && c.partIndex >= 0 && Number.isSafeInteger(c.partPlainSize) && c.partPlainSize > 0 &&
  SHA256_RE.test(String(c.declaredSha256)) && Array.isArray(c.plainPartSha256s) &&
  c.plainPartSha256s.length === Math.ceil(c.partPlainSize / UPLOAD_PART_PLAIN_BYTES) && c.plainPartSha256s.every((sha) => SHA256_RE.test(String(sha))));

export async function runDirectSend(deps: DirectSendDeps, input: DirectSendInput): Promise<DirectSendReceipt> {
  if (!RANDOM_ID_RE.test(input.randomId)) throw new DirectSendError({ kind: "PERMANENT", code: "RANDOM_ID_INVALID", retryAfterMs: 0 });
  const cipher = input.cipher;
  if (!validCipher(cipher)) throw new DirectSendError({ kind: "PERMANENT", code: "CIPHER_INVALID", retryAfterMs: 0 });
  if (!input.file || input.file.size <= 0 || input.file.size !== cipher.partPlainSize || cipherSizeOf(input.file.size) !== input.size) {
    throw new DirectSendError({ kind: "PERMANENT", code: "FILE_SIZE_MISMATCH", retryAfterMs: 0 });
  }
  // Marcador de una parte de operación o del MAIN de prefijos (E75); ambos los fija el servidor en su ticket.
  if (!/^catalog:v1 (op=[A-Za-z0-9_-]{1,80} part=[A-Za-z0-9._:-]{1,64}|pack=pk-[A-Za-z0-9_-]{8,60})$/.test(input.caption)) throw new DirectSendError({ kind: "PERMANENT", code: "CAPTION_INVALID", retryAfterMs: 0 });
  const progress = (uploaded: number, total: number) => deps.onProgress?.(Math.min(input.size, Math.round(uploaded)), total || input.size);
  let uploaded: unknown;
  const resumable = input.size >= RESUMABLE_MIN_BYTES ? deps.resumable : undefined;
  try {
    if (resumable) {
      const keep = resumeOrStart(resumable.load(input.randomId), input.size, cipher, resumable.newFileId);
      resumable.save(input.randomId, keep); // se guarda ANTES de subir: un fallo a mitad conserva lo confirmado
      const state = await uploadResumable(resumable, input.file, cipher, keep, progress);
      if (state.sha.digest !== cipher.declaredSha256) { resumable.save(input.randomId, null); throw bytesMismatch(); }
      await resumable.waitReady(); // el envío final usa el cliente vigente (pudo renovarse la clave durante la subida)
      uploaded = resumable.makeInputFile(state, input.filename);
    } else {
      // Archivo pequeño: se cifra entero, se comprueba y se sube de una vez.
      const plain = new Uint8Array(await readBlobAsArrayBuffer(input.file));
      const sealed = await encryptPart(cipher.key, cipher.keyId, cipher.partIndex, plain, plain.byteLength, 0);
      if (await sha256Digest(sealed) !== cipher.declaredSha256) throw bytesMismatch();
      uploaded = await deps.client.uploadFile({ file: new Blob([sealed as BlobPart]), fileName: input.filename, fileSize: input.size, fileMime: input.mime, progressCallback: progress });
    }
  } catch (error) {
    if (error instanceof DirectSendError) throw error;
    throw new DirectSendError(classifyDirectError(error, "upload"), `upload: ${rpcText(error) || "failed"}`);
  }
  const media = deps.makeMedia(uploaded, { fileName: input.filename, fileMime: input.mime, fileSize: input.size, caption: input.caption });
  let message: unknown;
  try {
    message = await deps.client.sendMedia(deps.chatId, media, { silent: true, randomId: deps.toLong(input.randomId) });
  } catch (error) {
    throw new DirectSendError(classifyDirectError(error, "send"), `send: ${rpcText(error) || "failed"}`);
  }
  const m = message as { id?: unknown; media?: { fileSize?: unknown; raw?: { id?: { toString(): string } } } } | null;
  const messageId = Number(m?.id);
  // Sin id de mensaje no se sabe si el efecto ocurrió: incierto.
  if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new DirectSendError({ kind: "UNCERTAIN", code: "NO_MESSAGE_ID", retryAfterMs: 60_000 });
  resumable?.save(input.randomId, null); // enviado: el progreso ya no hace falta
  const reported = Number(m?.media?.fileSize);
  const docId = m?.media?.raw?.id ? String(m.media.raw.id.toString()) : null;
  return { messageId, documentId: docId && /^-?[0-9]{1,20}$/.test(docId) ? docId : null, size: Number.isSafeInteger(reported) && reported > 0 ? reported : input.size };
}
