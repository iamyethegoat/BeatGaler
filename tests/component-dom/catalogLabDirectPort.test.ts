// @vitest-environment node
// Doble del puerto Direct B del LAB de navegador: el «Telegram» en memoria (scripts/prueba-manual/cloud.cjs) guarda bytes CIFRADOS; el doble
// cifra al enviar y descifra al leer en la página, con el mismo contrato que el puerto real. Aquí el «Telegram» es un fetch simulado.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLabDirectPort } from "../../src/features/library/catalog/catalogLabDirectPort";
import * as webSession from "../../src/features/auth/webSession";
import { P, plainBytes, sealedPart, sha256Hex } from "../helpers/bge1Fixture";

function labTelegram() {
  const messages = new Map<number, Uint8Array>(); const posts: string[] = []; let next = 100;
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); const q = url.searchParams;
    if (url.pathname.endsWith("/lab-telegram/send")) {
      posts.push(q.get("randomId")!);
      const sealed = new Uint8Array(await (init!.body as Blob).arrayBuffer()); const messageId = ++next; messages.set(messageId, sealed);
      return Response.json({ messageId, documentId: String(9000 + messageId), size: sealed.byteLength, senderId: "20", chatId: q.get("chatId") });
    }
    const sealed = messages.get(Number(q.get("messageId")));
    if (!sealed) return new Response("", { status: 404 });
    const offset = Number(q.get("offset")); return new Response(sealed.slice(offset, offset + Number(q.get("length"))));
  }) as typeof fetch);
  return { messages, posts };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("suelta el arriendo con keepalive al salir y abre uno nuevo si la página vuelve", async () => {
  const browser = new EventTarget();
  vi.stubGlobal("window", browser);
  vi.spyOn(webSession, "getBeatGalerAuthToken").mockReturnValue("test-token");
  vi.spyOn(webSession, "getResolvedCloudApiBase").mockReturnValue("https://test.invalid");
  let reservations = 0;
  const stops: { sessionId: string; keepalive?: boolean }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (input.endsWith("/stop")) {
      stops.push({ sessionId: body.sessionId, keepalive: init.keepalive });
      return Response.json({ released: true });
    }
    return Response.json({ session_id: body.sessionId ?? `s${++reservations}`, transport_id: "fake" });
  }));
  const port = createLabDirectPort("https://test.invalid");
  try {
    for (let i = 1; i <= 10; i++) {
      expect(await port.ready()).toBe(true);
      expect(port.lease()?.sessionId).toBe(`s${i}`);
      browser.dispatchEvent(new Event("pagehide"));
      expect(port.lease()).toBeNull();
    }
    expect(stops).toEqual(Array.from({ length: 10 }, (_, index) => ({ sessionId: `s${index + 1}`, keepalive: true })));
  } finally { await port.close(); }
});

describe("createLabDirectPort (BGE1)", () => {
  it("envía la parte cifrada (lo que guarda el LAB es lo declarado) y lee rangos en claro; el hash es el de lo cifrado y solo de la parte completa", async () => {
    const lab = labTelegram(); const port = createLabDirectPort("http://lab.invalid");
    const part = await sealedPart(plainBytes(2 * P + 300, 3), 1);
    const sent = await port.send({ blob: new Blob([part.plain as BlobPart]), filename: "a", mime: "audio/mpeg", caption: "catalog:v1 op=a part=b", randomId: "-5", chatId: "-1001", transportId: "Bot20", size: part.cipherSize, cipher: { ...part.cipher, declaredSha256: part.sha256 } });
    expect(sent.size).toBe(part.cipherSize); expect(lab.messages.get(sent.messageId)).toEqual(part.sealed);
    const ref = { chatId: "-1001", messageId: sent.messageId, documentId: sent.documentId!, size: part.cipherSize, cipher: part.cipher };
    const full = await port.read(ref, { hash: true });
    expect(new Uint8Array(await full.blob.arrayBuffer())).toEqual(part.plain); expect(full.sha256).toBe(sha256Hex(part.sealed));
    const mid = await port.read(ref, { offset: P - 10, length: 30, hash: true });
    expect(new Uint8Array(await mid.blob.arrayBuffer())).toEqual(part.plain.subarray(P - 10, P + 20)); expect(mid.sha256).toBeNull();
  });

  it("lo cifrado no coincide con lo declarado → PART_BYTES_MISMATCH sin enviar; tamaños incoherentes → FILE_SIZE_MISMATCH; bytes alterados → DECRYPT_FAILED", async () => {
    const lab = labTelegram(); const port = createLabDirectPort("http://lab.invalid");
    const part = await sealedPart(plainBytes(500, 8));
    const request = { blob: new Blob([part.plain as BlobPart]), filename: "a", mime: "x", caption: "catalog:v1 op=a part=b", randomId: "-6", chatId: "-1001", transportId: "Bot20", size: part.cipherSize, cipher: { ...part.cipher, declaredSha256: "0".repeat(64) } };
    await expect(port.send(request)).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" } });
    await expect(port.send({ ...request, size: 500 })).rejects.toMatchObject({ failure: { kind: "PERMANENT", code: "FILE_SIZE_MISMATCH" } });
    expect(lab.posts).toEqual([]);
    const tampered = part.sealed.slice(); tampered[40] ^= 1; lab.messages.set(7, tampered);
    await expect(port.read({ chatId: "-1001", messageId: 7, documentId: "1", size: part.cipherSize, cipher: part.cipher })).rejects.toMatchObject({ code: "DECRYPT_FAILED" });
  });
});
