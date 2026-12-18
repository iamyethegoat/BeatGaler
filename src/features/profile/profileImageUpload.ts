import { drawCoverCanvas } from "../../lib/coverImage";
import { sleep } from "../../lib/async";
import { prepareEncryptedPart } from "../library/catalog/catalogCipherPrep";
import type { CatalogWriteHeaders } from "../library/catalog/catalogCommandsApi";
import { DIRECT_WAIT, type DirectPort } from "../library/catalog/catalogDirectTypes";
import { BGE1_SCHEME, fileKeyToText, generateFileKey, importFileKey, importFileKeyText } from "../library/catalog/catalogFileCipher";
import { CatalogApiError, catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "../library/catalog/catalogHttp";
import type { MediaEncryption } from "../library/catalog/catalogMediaClient";

const IMAGE_SIZE = 512;
const IMAGE_MAX_BYTES = 200_000;
type ProfileImage = { imageId: string; revision: string };
type Ticket = {
  imageId: string;
  sessionId: string;
  randomId: string;
  caption: string;
  chatId: string;
  botId: string;
  filename: string;
  mime: string;
  size: number;
  plainSize: number;
};
type Begin = { sessionId: string; plainSize: number; sizeBytes: number; sha256: string; keyId: string; key: string };
type ImageAccess = ProfileImage & { mime: string; encryption: MediaEncryption<string> };

async function profileWebp(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = drawCoverCanvas(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, IMAGE_SIZE);
    for (const quality of [0.9, 0.75, 0.6, 0.45, 0.3, 0.15, 0]) {
      const encoded = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", quality));
      if (encoded?.type !== "image/webp") break;
      if (encoded.size > 0 && encoded.size <= IMAGE_MAX_BYTES) return encoded;
    }
    throw new Error("Could not prepare a WebP profile photo");
  } finally {
    bitmap.close();
  }
}

export function createProfileImageUpload({ direct, resize = profileWebp, ...options }: CatalogHttpOptions & {
  headers: () => CatalogWriteHeaders;
  direct: DirectPort;
  resize?: (file: Blob) => Promise<Blob>;
}) {
  const http = createCatalogHttp(options, 20_000);

  async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      const { era, epoch } = options.headers();
      headers["X-Catalog-Era"] = era;
      headers["X-Catalog-Epoch"] = epoch;
      headers["Content-Type"] = "application/json";
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
    }
    const response = await http.send(body !== undefined ? "POST" : "GET", `/catalog/v1${path}`, { headers, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }

  async function upload(file: Blob, { signal, onWait }: { signal?: AbortSignal; onWait?: (ms: number) => void } = {}) {
    const plain = await resize(file);
    if (plain.type !== "image/webp" || !plain.size || plain.size > IMAGE_MAX_BYTES) throw new Error("Invalid profile photo");
    signal?.throwIfAborted();
    const fresh = generateFileKey();
    let ticket: Ticket | undefined;
    try {
      const key = await importFileKey(fresh.raw);
      const { cipherSize, cipherSha256, plainPartSha256s } = await prepareEncryptedPart(plain, key, fresh.keyId);
      let waited = false;
      let reopened = false;
      for (;;) {
        signal?.throwIfAborted();
        if (!await direct.ready(signal, { maxWaitMs: DIRECT_WAIT.sendMs })) throw new Error("Direct unavailable");
        const lease = direct.lease();
        if (!lease) throw new Error("Direct unavailable");
        signal?.throwIfAborted();
        const body: Begin = { sessionId: lease.sessionId, plainSize: plain.size, sizeBytes: cipherSize, sha256: cipherSha256, keyId: fresh.keyId, key: fileKeyToText(fresh.raw) };
        try {
          // Allow a started begin to return its ticket so a closed editor can cancel it.
          ticket = await request<Ticket>("/profile-images", body);
          if (ticket.sessionId !== lease.sessionId || ticket.botId !== lease.transportId) throw new Error("Invalid profile image lease");
          break;
        } catch (error) {
          if (!(error instanceof CatalogApiError)) throw error;
          const retryAfterMs = error.detail.retryAfterMs;
          if (error.code === "IMAGE_UPLOAD_IN_PROGRESS" && !waited && typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
            waited = true;
            onWait?.(retryAfterMs);
            await sleep(retryAfterMs, signal);
            onWait?.(0);
            continue;
          }
          if (error.code !== "SESSION_LEASE_INVALID" || reopened || !direct.reopen) throw error;
          reopened = true;
          await direct.reopen(lease.sessionId, signal);
        }
      }
      fresh.raw.fill(0);
      signal?.throwIfAborted();
      if (ticket.caption !== `catalog:v1 image=${ticket.imageId}` || ticket.size !== cipherSize || ticket.plainSize !== plain.size) throw new Error("Invalid profile image ticket");
      const { messageId } = await direct.send({
        blob: plain, filename: ticket.filename, mime: ticket.mime, caption: ticket.caption, randomId: ticket.randomId,
        chatId: ticket.chatId, transportId: ticket.botId, size: ticket.size,
        cipher: { key, keyId: fresh.keyId, partIndex: 0, partPlainSize: plain.size, declaredSha256: cipherSha256, plainPartSha256s },
      }, { signal });
      signal?.throwIfAborted();
      const publish = { receipt: { messageId } };
      const path = `/profile-images/${encodeURIComponent(ticket.imageId)}/publish`;
      let result: { image: ProfileImage };
      try {
        result = await request<typeof result>(path, publish);
      } catch (error) {
        if (error instanceof CatalogApiError && error.status < 500) throw error;
        signal?.throwIfAborted();
        result = await request<typeof result>(path, publish);
      }
      return { ...result, preview: plain };
    } catch (error) {
      if (ticket) {
        const code = signal?.aborted ? "UPLOAD_CANCELLED" : error instanceof CatalogApiError ? error.code : "UPLOAD_FAILED";
        await request(`/profile-images/${encodeURIComponent(ticket.imageId)}/cancel`, { code }).catch(() => {});
      }
      throw error;
    } finally {
      fresh.raw.fill(0);
    }
  }

  async function load(signal?: AbortSignal, profile?: { handle: string; imageId: string }): Promise<Blob> {
    const path = profile ? `/public/profiles/${encodeURIComponent(profile.handle)}` : "/me/profile";
    const access = await request<ImageAccess>(path + "/image/access", undefined, signal);
    if (profile && profile.imageId !== access.imageId) throw new Error("Profile photo changed");
    const part = access.encryption?.parts?.[0];
    if (access.encryption?.scheme !== BGE1_SCHEME || !part?.documentId || !part.messageId || !part.chatId) throw new Error("Invalid profile image access");
    const key = await importFileKeyText(access.encryption.key);
    const { blob } = await direct.read({
      chatId: part.chatId, messageId: part.messageId, documentId: part.documentId, size: part.cipherSize, mime: access.mime,
      cipher: { key, keyId: access.encryption.keyId, partIndex: part.partIndex, partPlainSize: part.plainSize },
    }, { signal });
    return blob.slice(0, blob.size, access.mime);
  }

  return Object.freeze({ upload, load });
}
export type ProfileImageUpload = ReturnType<typeof createProfileImageUpload>;
