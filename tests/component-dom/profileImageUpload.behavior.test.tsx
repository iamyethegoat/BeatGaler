// @vitest-environment jsdom
import React, { act } from "react";
import { Blob as NodeBlob } from "node:buffer";
import { webcrypto } from "node:crypto";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cipherSizeOf } from "../../src/features/library/catalog/catalogFileCipher";
import { EditProfileObject } from "../../src/features/profile/EditProfileObject";
import { createMyProfileApi } from "../../src/features/profile/myProfileApi";
import { createProfileImageUpload } from "../../src/features/profile/profileImageUpload";
import { createBge1Telegram } from "../helpers/bge1Telegram";
import { profileOf } from "../helpers/ola4FakeServer";
import { sha256Hex } from "../helpers/bge1Fixture";

const imageId = "pi-00000000-0000-0000-0000-000000000001";
const caption = `catalog:v1 image=${imageId}`;
const plain = Uint8Array.from({ length: 8192 }, (_, i) => i % 251);
const webp = () => new Blob([plain], { type: "image/webp" });
const reply = (status: number, data: object) => new Response(JSON.stringify(data), { status });
type Begin = { sessionId: string; plainSize: number; sizeBytes: number; sha256: string; keyId: string; key: string };

function server({ busy = false, badReceipt = false, lostPublish = false }: { busy?: boolean; badReceipt?: boolean; lostPublish?: boolean } = {}) {
  const dataPlane = createBge1Telegram();
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let staged: Begin | null = null;
  let published: { messageId: number; begin: Begin } | null = null;
  const image = { imageId, revision: "1797206400000" };
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ path, body });
    if (init?.method === "POST") {
      expect(init.headers).toMatchObject({ "X-Catalog-Era": "era-1", "X-Catalog-Epoch": "1", "X-BeatGaler-CSRF": "csrf", "Content-Type": "application/json" });
      expect(typeof init.body).toBe("string");
    }
    if (path === "/catalog/v1/profile-images") {
      expect(Object.keys(body).sort()).toEqual(["key", "keyId", "plainSize", "sessionId", "sha256", "sizeBytes"]);
      if (busy) { busy = false; return reply(409, { code: "IMAGE_UPLOAD_IN_PROGRESS", detail: { retryAfterMs: 15 } }); }
      if (body.plainSize > 1024 * 1024 || body.sizeBytes !== cipherSizeOf(body.plainSize)) return reply(400, { code: "INPUT_INVALID" });
      staged = body;
      return reply(201, { imageId, sessionId: body.sessionId, randomId: "-42", caption, chatId: "-1001", botId: "Bot20",
        filename: "photo.image.bin", mime: "application/octet-stream", size: body.sizeBytes, plainSize: body.plainSize });
    }
    if (path === `/catalog/v1/profile-images/${imageId}/publish`) {
      const { messageId } = body.receipt;
      const message = dataPlane.objects.get(messageId);
      if (published?.messageId === messageId) return reply(200, { image, replay: true });
      if (badReceipt || !message || !staged || message.caption !== caption || message.sealed.length !== staged.sizeBytes ||
          sha256Hex(message.sealed) !== staged.sha256) return reply(409, { code: "IMAGE_VERIFY_FAILED" });
      published = { messageId, begin: staged };
      staged = null;
      if (lostPublish) throw new Error("Reply lost after publish");
      return reply(200, { image });
    }
    if (path === `/catalog/v1/profile-images/${imageId}/cancel`) {
      const cancelled = Boolean(staged);
      staged = null;
      return reply(200, { cancelled });
    }
    if (path === "/catalog/v1/me/profile/image/access" && published) {
      const { begin, messageId } = published;
      const { documentId, chatId } = dataPlane.objects.get(messageId)!;
      return reply(201, { ...image, mime: "image/webp", encryption: { scheme: "BGE1", keyId: begin.keyId, key: begin.key, parts: [{
        partIndex: 0, plainSize: begin.plainSize, cipherSize: begin.sizeBytes, cipherSha256: begin.sha256, documentId, chatId, messageId,
      }] } });
    }
    return reply(404, { code: "NOT_FOUND" });
  });
  const http = { fetchImpl, baseUrl: () => "https://catalog.invalid", token: () => null, csrf: () => "csrf",
    headers: () => ({ era: "era-1", epoch: "1" }) };
  const direct = { ...dataPlane.port, send: vi.fn(dataPlane.port.send) };
  const photos = createProfileImageUpload({ ...http, direct, resize: async () => webp() });
  return { photos, calls, dataPlane, direct, http, isStaged: () => Boolean(staged) };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network"); }));
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("profile photo upload", () => {
  it("waits for an active ticket, sends once over BGE1 and replays a lost publish using the same receipt", async () => {
    const world = server({ busy: true, lostPublish: true });
    const onWait = vi.fn();
    const result = await world.photos.upload(webp(), { onWait });
    expect(result.image.imageId).toBe(imageId);
    expect(onWait.mock.calls).toEqual([[15], [0]]);
    expect(world.calls.map(({ path }) => path)).toEqual([
      "/catalog/v1/profile-images", "/catalog/v1/profile-images",
      `/catalog/v1/profile-images/${imageId}/publish`, `/catalog/v1/profile-images/${imageId}/publish`,
    ]);
    expect(world.calls[2].body).toEqual(world.calls[3].body);
    expect(world.direct.send).toHaveBeenCalledTimes(1);
    expect(world.dataPlane.sent[0]).toMatchObject({ size: cipherSizeOf(plain.length), caption });
    const loaded = await world.photos.load();
    expect(loaded.type).toBe("image/webp");
    expect(new Uint8Array(await loaded.arrayBuffer())).toEqual(plain);
  });

  it.each(["send", "publish"])("cancels the same ticket if %s fails", async (stage) => {
    const world = server({ badReceipt: stage === "publish" });
    if (stage === "send") world.direct.send.mockRejectedValueOnce(new Error("Direct failed"));
    await expect(world.photos.upload(webp())).rejects.toThrow();
    expect(world.calls.at(-1)?.path).toBe(`/catalog/v1/profile-images/${imageId}/cancel`);
    expect(world.isStaged()).toBe(false);
    expect(world.direct.send).toHaveBeenCalledTimes(1);
  });

  it("center-crops the chosen file to 512×512 and reduces WebP quality until it fits", async () => {
    const world = server();
    const close = vi.fn();
    const drawImage = vi.fn();
    const bitmap = { width: 1200, height: 800, close };
    vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage } as unknown as CanvasRenderingContext2D));
    const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementationOnce((emit) => emit(new Blob([new Uint8Array(201_000)], { type: "image/webp" })))
      .mockImplementationOnce((emit) => emit(webp()));
    try {
      const photos = createProfileImageUpload({ ...world.http, direct: world.direct });
      await photos.upload(new Blob(["original"], { type: "image/png" }));
      expect(drawImage).toHaveBeenCalledWith(bitmap, 200, 0, 800, 800, 0, 0, 512, 512);
      expect(encode.mock.calls.map(([, type, quality]) => [type, quality])).toEqual([["image/webp", 0.9], ["image/webp", 0.75]]);
      expect(world.calls[0].body.plainSize).toBe(plain.byteLength);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      encode.mockRestore();
      canvas.mockRestore();
    }
  });

  it("publishes from Change photo without saving the profile handle and displays the result", async () => {
    const world = server();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onPhotoSaved = vi.fn();
    const onSaved = vi.fn();
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn(() => "blob:https://catalog.invalid/photo");
      static revokeObjectURL = revoke;
    });
    try {
      act(() => root.render(<EditProfileObject api={createMyProfileApi(world.http)} photos={world.photos}
        read={{ profile: profileOf(), suggestion: "mika1234" }} xConnected={false}
        onPhotoSaved={onPhotoSaved} onSaved={onSaved} onClose={vi.fn()} onStale={vi.fn()} />));
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      const choose = vi.spyOn(input, "click");
      act(() => [...host.querySelectorAll("button")].find((node) => node.textContent === "Change photo")!.click());
      expect(choose).toHaveBeenCalledTimes(1);
      Object.defineProperty(input, "files", { value: [new File(["image"], "photo.png", { type: "image/png" })] });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
      await act(async () => vi.waitFor(() => expect(onPhotoSaved).toHaveBeenCalledTimes(1)));
      expect(host.querySelector('img[alt="Profile photo"]')?.getAttribute("src")).toBe("blob:https://catalog.invalid/photo");
      expect(onSaved).not.toHaveBeenCalled();
      expect(world.calls.every(({ path }) => path.startsWith("/catalog/v1/profile-images"))).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
      expect(revoke).toHaveBeenCalledWith("blob:https://catalog.invalid/photo");
    }
  });
});
