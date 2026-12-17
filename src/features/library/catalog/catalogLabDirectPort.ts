// E77 — SOLO LABORATORIO (desarrollo): doble del puerto Direct B para el LAB de navegador con Telegram SIMULADO.
// El navegador real no puede hablar MTProto con un Telegram falso, así que en `vite dev` con VITE_CATALOG_LAB_DIRECT el puerto habla HTTP con el
// «Telegram» en memoria que levanta scripts/catalog-lab/lab-preload.cjs (un proceso de pruebas, no el Cloud). Mismo contrato que el puerto real:
// el Cloud sigue sin ver bytes. Nunca entra en un build de producción (la rama que lo carga exige import.meta.env.DEV).
// Ola 2 (BGE1): el «Telegram» del LAB guarda bytes cifrados; como aquí no hay Worker, este doble cifra y descifra en la página con W1.
// Ola 2 (arriendos): la sesión es un arriendo real del Cloud (reserva y vínculo por /catalog/v1/direct/session); solo la clave temporal
// MTProto es simulada (el Cloud del LAB no la construye), así que los tickets nombran la sesión igual que con el puerto real.
import { readBlobAsArrayBuffer } from "../../../lib/readBlob";
import { catalogDirectControlRequest } from "../../cloud/webTransportSession";
import { sha256Digest } from "./catalogDigest";
import { DirectSendError, type DirectFailure } from "./catalogDirectCore";
import { DirectUnavailableError, type DirectLease, type DirectPort, type DirectReadOptions, type DirectReadRef, type DirectSendRequest } from "./catalogDirectTypes";
import { DIRECT_SESSION_PATH, releaseDirectOnPageHide, stopCatalogDirectSession } from "./catalogDirectPort";
import { CatalogCipherError, CipherStreamDecryptor, cipherSizeOf, encryptPart } from "./catalogFileCipher";

// POST del envío con los eventos de bytes enviados del propio transporte (XMLHttpRequest.upload): el aviso de subida del LAB avanza con bytes
// reales, igual que con el puerto real (progreso de saveFilePart/saveBigFilePart del Worker MTProto). Sin XHR (pruebas) → fetch sin progreso.
function labPost(target: string, body: Blob, onProgress?: (uploadedBytes: number, totalBytes: number) => void): Promise<Response> {
  if (typeof XMLHttpRequest === "undefined" || !onProgress) return fetch(target, { method: "POST", body });
  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", target); xhr.responseType = "text";
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.lengthComputable ? e.total : body.size);
    xhr.onload = () => resolve(new Response(xhr.responseText, { status: xhr.status, headers: { "Content-Type": xhr.getResponseHeader("Content-Type") ?? "application/json" } }));
    xhr.onerror = () => reject(new TypeError("lab telegram unreachable"));
    xhr.send(body);
  });
}

// Vida pedida para el vínculo del arriendo (dentro del tope del Cloud) y antelación con la que se prolonga.
const LAB_LEASE_S = 600;
const LAB_RENEW_MARGIN_S = 120;
interface LabSession { session_id?: string; transport_id?: string }
interface Opening { reserved?: string; ready?: Promise<boolean> }

export function createLabDirectPort(base: string): DirectPort {
  const url = (path: string, q: Record<string, string | number>) => `${base.replace(/\/$/, "")}/lab-telegram/${path}?${new URLSearchParams(Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])))}`;
  let current: (DirectLease & { expiresAt: number }) | null = null;
  let opening: Opening | null = null;
  let closed = false;
  let sends = 0;
  const nowS = () => Math.floor(Date.now() / 1000);
  async function release() {
    const sessionIds = new Set([opening?.reserved, current?.sessionId]);
    opening = null;
    current = null;
    await Promise.all([...sessionIds].filter((id): id is string => !!id).map(stopCatalogDirectSession));
  }
  const removePageHide = releaseDirectOnPageHide(() => { void release(); }, () => sends > 0);
  // Reserva (si no hay arriendo vivo) y vincula; vincular de nuevo el mismo arriendo (rebind) solo alarga su vida.
  async function open(attempt: Opening): Promise<boolean> {
    const previous = current && current.expiresAt > nowS() + 30 ? current : null;
    const sessionId = previous?.sessionId ?? (await catalogDirectControlRequest<LabSession>(DIRECT_SESSION_PATH, {})).session_id;
    if (!sessionId) return false;
    if (opening !== attempt) {
      if (!previous) await stopCatalogDirectSession(sessionId);
      return false;
    }
    attempt.reserved = sessionId;
    const expiresAt = nowS() + LAB_LEASE_S;
    const bound = await catalogDirectControlRequest<LabSession>(DIRECT_SESSION_PATH, { sessionId, tempAuthMetadata: { expiresAt }, ...(previous ? { rebind: true } : {}) });
    if (opening !== attempt || bound.session_id !== sessionId) return false;
    current = { sessionId, transportId: String(bound.transport_id ?? ""), expiresAt };
    return true;
  }
  const port: DirectPort = {
    async ready() {
      if (closed) return false;
      if (current && current.expiresAt - LAB_RENEW_MARGIN_S > nowS()) return true;
      if (opening?.ready) return opening.ready;
      const attempt: Opening = {};
      opening = attempt;
      attempt.ready = open(attempt).catch(() => false).then(async ready => {
        if (opening === attempt) {
          opening = null;
          if (!ready && attempt.reserved && attempt.reserved !== current?.sessionId) await stopCatalogDirectSession(attempt.reserved);
        }
        return ready;
      });
      return attempt.ready;
    },
    async close() {
      closed = true;
      removePageHide();
      await release();
    },
    lease: () => (current && current.expiresAt > nowS() ? { sessionId: current.sessionId, transportId: current.transportId } : null),
    async reopen(sessionId: string) {
      if (current?.sessionId === sessionId) current = null;
      return port.ready();
    },
    async read(ref: DirectReadRef, o: DirectReadOptions = {}) {
      const { key, keyId, partIndex, partPlainSize } = ref.cipher;
      const offset = Math.max(0, o.offset ?? 0); const length = Math.min(o.length ?? partPlainSize - offset, partPlainSize - offset);
      if (length <= 0) return { blob: new Blob([]), sha256: null };
      const decryptor = new CipherStreamDecryptor(key, keyId, partIndex, partPlainSize, offset, length);
      const { cipherOffset, cipherLength } = decryptor.range;
      let r: Response;
      try { r = await fetch(url("read", { chatId: ref.chatId, messageId: ref.messageId, offset: cipherOffset, length: cipherLength }), { signal: o.signal }); } catch (error) { if (o.signal?.aborted) throw error; throw new DirectUnavailableError("SESSION", "lab telegram unreachable"); }
      if (!r.ok) throw new DirectUnavailableError("SESSION", `lab telegram read ${r.status}`);
      const sealed = new Uint8Array(await r.arrayBuffer());
      let pieces: Uint8Array[];
      try { pieces = await decryptor.push(sealed); decryptor.finish(); } catch (error) {
        throw error instanceof CatalogCipherError ? Object.assign(new Error(`lab telegram object failed BGE1 (${error.code})`), { code: "DECRYPT_FAILED" }) : error;
      }
      const full = o.hash === true && offset === 0 && length === partPlainSize && sealed.byteLength === ref.size;
      return { blob: new Blob(pieces as BlobPart[]), sha256: full ? await sha256Digest(sealed) : null };
    },
    async send(input: DirectSendRequest, o = {}) {
      sends += 1;
      try {
        const { key, keyId, partIndex, partPlainSize, declaredSha256 } = input.cipher;
        if (input.blob.size !== partPlainSize || cipherSizeOf(partPlainSize) !== input.size) throw new DirectSendError({ kind: "PERMANENT", code: "FILE_SIZE_MISMATCH", retryAfterMs: 0 });
        const sealed = await encryptPart(key, keyId, partIndex, new Uint8Array(await readBlobAsArrayBuffer(input.blob)), partPlainSize, 0);
        if (await sha256Digest(sealed) !== declaredSha256) throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH", retryAfterMs: 0 });
        let r: Response;
        try { r = await labPost(url("send", { chatId: input.chatId, randomId: input.randomId, caption: input.caption, filename: input.filename, mime: input.mime }), new Blob([sealed as BlobPart]), o.onProgress); } catch { throw new DirectSendError({ kind: "UNCERTAIN", code: "LAB_NETWORK", retryAfterMs: 60_000 }); }
        const body = (await r.json().catch(() => ({}))) as { messageId?: number; documentId?: string | null; size: number; senderId?: string; chatId?: string; failure?: DirectFailure };
        if (!r.ok || !body.messageId) throw new DirectSendError(body.failure ?? { kind: "UNCERTAIN", code: "LAB_NO_RECEIPT", retryAfterMs: 60_000 });
        return { messageId: body.messageId, documentId: body.documentId ?? null, size: Number(body.size), senderId: String(body.senderId), chatId: String(body.chatId) };
      } finally { sends -= 1; }
    },
  };
  return Object.freeze(port);
}
