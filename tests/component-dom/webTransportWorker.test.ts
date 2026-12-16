import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";
import { WEB_DIRECT_MAX_FILE_BYTES, type WebTransportCatalogReadInput, type WebTransportWorkerCommand } from "../../src/features/cloud/webTransportWorkerProtocol";
import { readBlobAsArrayBuffer } from "../../src/lib/readBlob";
import { P, plainBytes, sameBytes, sealedPart, sendCipher, type SealedPart } from "../helpers/bge1Fixture";
import { boundSession, dispatch, DRAWER_CHAT, fake, FakeLong, loadWorker, long, MtPeerNotFoundError, posted, request, unloadWorker } from "../helpers/fakeMtcute";

vi.mock("@mtcute/web", async () => (await import("../helpers/fakeMtcute")).mtcuteModule);

// Cajones de la sesión: uno escribible (OPEN) y otro sellado (solo lectura). Telegram guarda partes cifradas (BGE1) por mensaje.
const vaultChat = DRAWER_CHAT;
const sealedChat = "-1009876543210";
const channelOf = (chatId: number) => -(chatId + 1_000_000_000_000);
const chatOf = (channelId: number) => -(1_000_000_000_000 + channelId);
const known = new Set<number>(); // canales cuyo peer está en la memoria de mtcute
const notCached = (chat: unknown) => new MtPeerNotFoundError(`Peer ${String(chat)} is not found in local cache`);
const store = new Map<number, { part: SealedPart; documentId: number; fileSize?: number; sealed?: Uint8Array }>();
const mediaOf = (id: number) => {
  const entry = store.get(id)!;
  return { type: "audio", mimeType: "audio/mpeg", fileSize: entry.fileSize ?? entry.part.cipherSize, raw: { id: entry.documentId }, messageId: id };
};
const sendMedia = vi.fn(async (_vault: unknown, _media: any, _options: any) => (
  { id: 91, media: undefined as { fileSize: number; raw: { id: number } } | undefined }
));
// Descargas: con `hold`, cada getFile espera a que la prueba lo suelte; si no, responde en el acto con los bytes cifrados guardados.
type Call = { offset: number; end: number; partSize: number; release(): void };
const calls: Call[] = [];
const downloads = { hold: false };
fake.setup = client => Object.assign(client, {
  getChat: vi.fn(async (peer: any) => {
    if (peer?._ === "inputPeerChannel") {
      if (peer.accessHash?.low !== 42) throw notCached(peer.channelId);
      known.add(peer.channelId);
      return { id: chatOf(peer.channelId) };
    }
    if (!known.has(channelOf(Number(peer)))) throw notCached(peer);
    return { id: Number(peer) };
  }),
  // RPC en bruto: solo el descubrimiento del peer con access hash 0 (regla de Telegram para bots).
  call: vi.fn(async (request: any) => {
    const channelId = request.id?.[0]?.channelId;
    if (request?._ !== "channels.getChannels" || ![1234567890, 9876543210].includes(channelId) ||
        request.id?.[0]?.accessHash?.low !== 0 || request.id?.[0]?.accessHash?.high !== 0) {
      throw new Error(`Unexpected raw RPC: ${request?._}`);
    }
    known.add(channelId);
    return { _: "messages.chats", chats: [{ _: "channel", id: channelId, accessHash: new FakeLong(42, 0) }] };
  }),
  resolvePeer: vi.fn(async (chat: number) => {
    if (!known.has(channelOf(chat))) throw notCached(chat);
    return { _: "inputPeerChannel", channelId: channelOf(chat), accessHash: new FakeLong(42, 0) };
  }),
  getMessages: vi.fn(async (chat: number, ids: number[]) => {
    if (!known.has(channelOf(chat))) throw notCached(chat);
    return ids.map(id => store.has(id) ? { id, text: "", media: mediaOf(id) } : null);
  }),
  getFullChat: vi.fn(),
  downloadAsIterable: vi.fn(async function* (media: { messageId: number }, options: { offset: number; fileSize: number; partSize: number; abortSignal?: AbortSignal }) {
    const entry = store.get(media.messageId)!;
    const bytes = entry.sealed ?? entry.part.sealed;
    let release!: () => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      options.abortSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
    gate.catch(() => {});
    calls.push({ offset: options.offset, end: options.fileSize, partSize: options.partSize, release });
    if (!downloads.hold) release();
    await gate;
    yield bytes.slice(options.offset, Math.min(bytes.byteLength, options.fileSize));
  }),
  uploadFile: vi.fn(async (input: { file: Blob; fileSize: number; progressCallback?: (bytes: number, total: number) => void }) => {
    input.progressCallback?.(input.fileSize, input.fileSize);
    return { _: "inputFile" };
  }),
  sendMedia,
});

/** La sesión del arranque: con un acuse pendiente, DC de medios y los dos cajones. */
const workerSession = (overrides: Record<string, unknown> = {}) => boundSession({
  temp_session_state: { ...boundSession().temp_session_state, queuedAcks: [long(77, 88)] },
  temp_primary_dcs: { main: { id: 2 }, media: { id: 2 } },
  drawers: [{ chatId: vaultChat, writable: true, peer: null }, { chatId: sealedChat, writable: false, peer: null }],
  ...overrides,
});

const originalWorker = globalThis.Worker;
let catalogBridge: CatalogWorkerBridge | undefined;

// Hace de `Worker` para WebTransportWorkerClient: sus órdenes llegan al Worker real de este hilo y sus respuestas vuelven al cliente.
class CatalogWorkerBridge {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage = vi.fn((data: WebTransportWorkerCommand) => {
    queueMicrotask(() => dispatch(data));
  });

  constructor() {
    catalogBridge = this;
  }
}

beforeAll(async () => {
  known.add(1234567890);
  await loadWorker(message => catalogBridge?.onmessage?.(new MessageEvent("message", { data: message })));
  await send({ requestId: "init", op: "initialize", session: workerSession() });
  await send({ requestId: "verify", op: "verify" });
});

afterAll(unloadWorker);

/** Manda una orden al Worker y devuelve todo lo que publicó hasta su respuesta. */
async function send(data: any, timeout = 1000): Promise<any[]> {
  const start = posted.length;
  await request(data, timeout);
  return posted.slice(start);
}

/** Guarda una parte cifrada como el mensaje `messageId` (documento 9000+id) y devuelve una lectura entera de ella. */
async function stored(messageId: number, plainSize: number, chatId = vaultChat): Promise<{ part: SealedPart; input: WebTransportCatalogReadInput }> {
  const part = await sealedPart(plainBytes(plainSize, messageId));
  store.set(messageId, { part, documentId: 9000 + messageId });
  return { part, input: { chatId, messageId, documentId: String(9000 + messageId), cipherSize: part.cipherSize, offset: 0, length: plainSize, cipher: part.cipher } };
}

const plainOf = (result: { buffer: ArrayBuffer }) => new Uint8Array(result.buffer);
const sealedPeer = { channelId: 9876543210, accessHash: { low: 42, high: 0 } };

describe("catalog transfers through the Web Worker", () => {
  const chatId = -1001234567890;
  let client: WebTransportWorkerClient;
  let upload: SealedPart;

  async function sendInput(overrides: Record<string, unknown> = {}) {
    const file = new Blob(["beat"], { type: "audio/mpeg" });
    upload ??= await sealedPart(new Uint8Array(await readBlobAsArrayBuffer(file)));
    return {
      chatId: vaultChat, transportId: "tb-4242", file, filename: "beat.mp3", mime: file.type, caption: "catalog:v1 op=op1 part=master",
      randomId: "-4294967297", size: upload.cipherSize, cipher: sendCipher(upload), ...overrides,
    };
  }

  beforeEach(() => {
    vi.stubGlobal("Worker", CatalogWorkerBridge);
    client = new WebTransportWorkerClient();
    calls.length = 0;
    downloads.hold = false;
    sendMedia.mockClear();
    fake.lastClient().uploadFile.mockClear();
    fake.lastClient().getMessages.mockClear();
    fake.lastClient().downloadAsIterable.mockClear();
  });

  afterEach(() => {
    catalogBridge = undefined;
    vi.stubGlobal("Worker", originalWorker);
  });

  it("encrypts the plain part while uploading, keeps the ticket identity and returns progress and a receipt", async () => {
    const input = await sendInput();
    const progress = vi.fn();
    sendMedia.mockResolvedValueOnce({ id: 93, media: { fileSize: 20, raw: { id: 193 } } });

    await expect(client.catalogSend(input, progress)).resolves.toEqual({
      messageId: 93, documentId: "193", size: 20, senderId: "4242", chatId: String(chatId),
    });
    expect(catalogBridge?.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "catalog_send", input }));
    const uploaded = fake.lastClient().uploadFile.mock.calls[0][0] as { file: Blob; fileSize: number };
    expect(uploaded).toMatchObject({ fileName: "beat.mp3", fileSize: 20, fileMime: "audio/mpeg" });
    // Lo que llega a Telegram son los bytes cifrados, nunca los del archivo.
    expect(sameBytes(new Uint8Array(await readBlobAsArrayBuffer(uploaded.file)), upload.sealed)).toBe(true);
    expect(sendMedia).toHaveBeenCalledExactlyOnceWith(chatId, {
      type: "document", file: { _: "inputFile" }, fileName: "beat.mp3", fileSize: 20,
      fileMime: "audio/mpeg", caption: input.caption,
    }, { silent: true, randomId: new FakeLong(-1, -2, false) });
    expect(progress).toHaveBeenCalledExactlyOnceWith({ uploadedBytes: 20, totalBytes: 20 });
  });

  it("does not upload bytes that are not the declared ones (PART_BYTES_MISMATCH, no effect)", async () => {
    const input = await sendInput();
    await expect(client.catalogSend({ ...input, cipher: { ...input.cipher, declaredSha256: "0".repeat(64) } })).rejects.toMatchObject({
      failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH", retryAfterMs: 0 },
    });
    // Otra clave con el mismo sha declarado: tampoco coincide.
    const other = await sealedPart(upload.plain);
    await expect(client.catalogSend({ ...input, cipher: { ...sendCipher(other), declaredSha256: upload.sha256 } })).rejects.toMatchObject({
      failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" },
    });
    expect(fake.lastClient().uploadFile).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
  });

  it("surfaces an uncertain send failure without resending", async () => {
    sendMedia.mockRejectedValueOnce(new Error("connection closed after send"));
    await expect(client.catalogSend(await sendInput())).rejects.toMatchObject({
      message: "send: connection closed after send",
      failure: { kind: "UNCERTAIN", code: "UNKNOWN", retryAfterMs: 60_000 },
    });
    expect(sendMedia).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized or mis-sized part as permanent before uploading anything", async () => {
    const file = new Blob(["x"], { type: "application/zip" });
    Object.defineProperty(file, "size", { configurable: true, value: WEB_DIRECT_MAX_FILE_BYTES });
    await expect(client.catalogSend(await sendInput({ file, size: WEB_DIRECT_MAX_FILE_BYTES + 1 }))).rejects.toMatchObject({
      failure: { kind: "PERMANENT", code: "FILE_INVALID" },
    });
    // El tamaño del ticket tiene que ser el cifrado del archivo.
    await expect(client.catalogSend(await sendInput({ size: 4 }))).rejects.toMatchObject({
      failure: { kind: "PERMANENT", code: "FILE_SIZE_MISMATCH" },
    });
    expect(fake.lastClient().uploadFile).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
  });

  it("refuses a ticket of another bot (SESSION_BOT_MISMATCH) and a drawer that is foreign or sealed (ROUTE_MISSING) without touching Telegram", async () => {
    const { getMessages, uploadFile } = fake.lastClient();
    await expect(client.catalogSend(await sendInput({ transportId: "tb-5151" }))).rejects.toMatchObject({
      failure: { kind: "UPLOAD_FAILED", code: "SESSION_BOT_MISMATCH" },
    });
    // Otro chat, el mismo escrito de otra forma (se compara el texto exacto) o un cajón sellado: ningún envío.
    for (const foreign of ["-1001111111111", " -1001234567890", "-1001234567890.0", sealedChat]) {
      await expect(client.catalogSend(await sendInput({ chatId: foreign }))).rejects.toMatchObject({
        failure: { kind: "PERMANENT", code: "ROUTE_MISSING" },
      });
    }
    const { input } = await stored(700, 100);
    for (const foreign of ["-1001111111111", " -1001234567890"]) {
      await expect(client.catalogRead({ ...input, chatId: foreign })).rejects.toMatchObject({
        code: "MEDIA_UNAVAILABLE", message: "Galer Cloud object belongs to another storage chat.",
      });
    }
    expect(getMessages).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
  });

  it("reads whole chunks of a part, returns plain bytes and resolves the message once for later reads", async () => {
    const { getMessages, downloadAsIterable } = fake.lastClient();
    const { part, input } = await stored(801, 3 * P + 100);

    const middle = { ...input, offset: P, length: P };
    const result = await client.catalogRead(middle);
    expect(catalogBridge?.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "catalog_read", input: middle }));
    expect(result.totalBytes).toBe(3 * P + 100);
    expect(sameBytes(plainOf(result), part.plain.subarray(P, 2 * P))).toBe(true);
    // Un trozo cifrado entero: 64 KiB desde el trozo 1.
    expect(downloadAsIterable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 801 }), expect.objectContaining({
      offset: 65_536, fileSize: 131_072, partSize: 64,
    }));
    // Hasta el final de la parte (el último trozo es más corto).
    const tail = await client.catalogRead({ ...input, offset: 2 * P, length: P + 100 });
    expect(sameBytes(plainOf(tail), part.plain.subarray(2 * P))).toBe(true);
    expect(getMessages).toHaveBeenCalledExactlyOnceWith(chatId, [801]);
  });

  it("seeks to a chunk boundary with sub-reads that never cross 1 MiB", async () => {
    const { part, input } = await stored(802, 48 * P);
    const result = await client.catalogRead({ ...input, offset: 20 * P, length: 20 * P });
    expect(sameBytes(plainOf(result), part.plain.subarray(20 * P, 40 * P))).toBe(true);
    // Trozos 20..39: 1,25 MiB → 2,5 MiB cifrados; cada getFile es una potencia de dos que no cruza un límite de 1 MiB.
    expect(calls.map(call => [call.offset, call.end, call.partSize])).toEqual([
      [1_310_720, 1_835_008, 512], [1_835_008, 2_097_152, 256], [2_097_152, 2_621_440, 512],
    ]);
  });

  it("keeps every sub-read of a read in flight (up to 8) and decrypts them in order even when they answer out of order", async () => {
    const { part, input } = await stored(803, 160 * P); // 10 MiB cifrados: 20 sub-lecturas de 512 KiB
    downloads.hold = true;
    const reading = client.catalogRead(input);
    await vi.waitFor(() => expect(calls).toHaveLength(8));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toHaveLength(8); // el tope
    expect(calls.map(call => call.offset)).toEqual(Array.from({ length: 8 }, (_, index) => index * 524_288));
    // Responden al revés: nada se entrega hasta la primera; luego cada hueco que se libera pide la siguiente.
    for (const call of calls.slice(1).reverse()) call.release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toHaveLength(8);
    calls[0].release();
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(8));
    downloads.hold = false;
    while (calls.length < 20) {
      for (const call of calls) call.release();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    for (const call of calls) call.release();
    const result = await reading;
    expect(calls.map(call => call.offset)).toEqual(Array.from({ length: 20 }, (_, index) => index * 524_288));
    expect(sameBytes(plainOf(result), part.plain)).toBe(true);
  });

  it("resolves a message once for simultaneous reads and remembers a missing one, but retries after a network failure", async () => {
    const { getMessages } = fake.lastClient();
    const { input } = await stored(805, P);
    let answer!: (value: unknown[]) => void;
    getMessages.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const first = send({ requestId: "joint-1", op: "catalog_read", input });
    const second = send({ requestId: "joint-2", op: "catalog_read", input });
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1));
    answer([{ id: 805, media: mediaOf(805) }]);
    expect(await first).toContainEqual(expect.objectContaining({ requestId: "joint-1", ok: true }));
    expect(await second).toContainEqual(expect.objectContaining({ requestId: "joint-2", ok: true }));
    expect(getMessages).toHaveBeenCalledTimes(1);

    for (const requestId of ["missing-1", "missing-2"]) {
      expect(await send({ requestId, op: "catalog_read", input: { ...input, messageId: 806 } }))
        .toContainEqual(expect.objectContaining({ requestId, ok: false, code: "ROUTE_MISSING" }));
    }
    expect(getMessages).toHaveBeenCalledTimes(2);

    const network = await stored(807, P);
    getMessages.mockRejectedValueOnce(new Error("socket closed")).mockRejectedValueOnce(new Error("socket closed"));
    expect(await send({ requestId: "network-1", op: "catalog_read", input: network.input }))
      .toContainEqual(expect.objectContaining({ requestId: "network-1", ok: false, error: "socket closed" }));
    expect(getMessages).toHaveBeenCalledTimes(4); // un reintento dentro de la misma resolución
    expect(await send({ requestId: "network-2", op: "catalog_read", input: network.input }))
      .toContainEqual(expect.objectContaining({ requestId: "network-2", ok: true }));
  });

  it("rejects a message that is not the catalog object (MEDIA_MISMATCH) and bytes that fail BGE1 (DECRYPT_FAILED)", async () => {
    const { input } = await stored(810, 2 * P);
    await expect(client.catalogRead({ ...input, documentId: "1" })).rejects.toMatchObject({ code: "MEDIA_MISMATCH" });
    const resized = await stored(813, 2 * P);
    store.get(813)!.fileSize = resized.input.cipherSize + 16; // el mensaje es de otro tamaño
    await expect(client.catalogRead(resized.input)).rejects.toMatchObject({ code: "MEDIA_MISMATCH" });
    expect(calls).toHaveLength(0); // nada se descarga de un objeto que no es el del catálogo

    const tampered = await stored(811, 2 * P);
    const bytes = tampered.part.sealed.slice();
    bytes[70_000] ^= 1;
    store.get(811)!.sealed = bytes;
    await expect(client.catalogRead(tampered.input)).rejects.toMatchObject({ code: "DECRYPT_FAILED" });
    // Con otra clave: la etiqueta no cuadra.
    const other = await sealedPart(tampered.part.plain);
    await expect(client.catalogRead({ ...(await stored(812, 2 * P)).input, cipher: other.cipher })).rejects.toMatchObject({ code: "DECRYPT_FAILED" });
  });

  it("rejects ranges that are not whole chunks before touching Telegram, and missing messages and short reads with their own errors", async () => {
    const { getMessages, downloadAsIterable } = fake.lastClient();
    const { input } = await stored(820, 3 * P + 100);
    for (const range of [
      { offset: 1, length: P }, // no empieza en un trozo
      { offset: 0, length: 100 }, // no acaba en un trozo ni en el final de la parte
      { offset: P, length: 3 * P }, // se sale de la parte
      { cipherSize: input.cipherSize + 1 }, // tamaño cifrado que no es el de la parte
    ]) {
      await expect(client.catalogRead({ ...input, ...range })).rejects.toMatchObject({
        code: "TRANSFER_FAILED", message: "Galer Cloud catalog read range is invalid.",
      });
    }
    const big = await stored(821, 257 * P);
    await expect(client.catalogRead({ ...big.input, length: 257 * P })).rejects.toMatchObject({
      code: "TRANSFER_FAILED", message: "Galer Cloud catalog read range is too large.",
    });
    expect(getMessages).not.toHaveBeenCalled();
    await expect(client.catalogRead({ ...input, messageId: 822 })).rejects.toMatchObject({
      code: "ROUTE_MISSING", message: "Galer Cloud object no longer exists.",
    });
    expect(downloadAsIterable).not.toHaveBeenCalled();
    store.get(820)!.sealed = store.get(820)!.part.sealed.slice(0, 1000);
    await expect(client.catalogRead({ ...input, offset: 0, length: P })).rejects.toMatchObject({
      code: "MEDIA_UNAVAILABLE", message: "Galer Cloud returned a short object (1000 of 65536 bytes at 0).",
    });
  });

  it("resolves the sealed drawer's peer in the background after verify, hands it to the page and the first read reuses it", async () => {
    const { call } = fake.lastClient();
    const sealedDiscoveries = () => call.mock.calls.filter(([rpc]: any[]) => rpc.id?.[0]?.channelId === 9876543210);
    await vi.waitFor(() => expect(sealedDiscoveries()).toHaveLength(1));
    await vi.waitFor(() => expect(posted).toContainEqual({ event: "drawer-peers", botId: "4242", peers: [{ chatId: sealedChat, peer: sealedPeer }] }));
    const { part, input } = await stored(830, P, sealedChat);
    expect(sameBytes(plainOf(await client.catalogRead(input)), part.plain)).toBe(true);
    await client.catalogRead(input);
    expect(sealedDiscoveries()).toHaveLength(1);
    expect(fake.lastClient().getMessages).toHaveBeenCalledWith(-1009876543210, [830]);
  });

  it("a sealed drawer whose peer cannot be resolved fails its read with a clear PEER_NOT_RESOLVED once the resolution deadline passes", async () => {
    const { call } = fake.lastClient();
    const realNow = Date.now; let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const lostChat = "-1005555555555";
    try {
      await send({ requestId: "lost-init", op: "initialize", session: workerSession({ drawers: [{ chatId: vaultChat, writable: true, peer: null }, { chatId: lostChat, writable: false, peer: null }] }) });
      const lost = fake.lastClient();
      lost.call.mockImplementation(async (rpc: any) => {
        if (rpc.id?.[0]?.channelId === 5555555555) { skew += 30_000; throw new Error("CHANNEL_PRIVATE"); }
        return call.getMockImplementation()!(rpc);
      });
      await send({ requestId: "lost-verify", op: "verify" });
      const { input } = await stored(840, P, lostChat);
      await expect(client.catalogRead(input)).rejects.toMatchObject({ code: "PEER_NOT_RESOLVED", message: "Galer Cloud storage for this file is not reachable right now." });
    } finally {
      clock.mockRestore();
      await send({ requestId: "lost-restore-init", op: "initialize", session: workerSession() });
      await send({ requestId: "lost-restore-verify", op: "verify" });
    }
  });

  it("cancels the targeted in-flight catalog read with the shared cancel command", async () => {
    const { downloadAsIterable } = fake.lastClient();
    const { input } = await stored(804, P);
    downloads.hold = true;
    const requestId = crypto.randomUUID();
    const reading = client.catalogRead(input, requestId);
    const outcome = reading.catch((error: Error) => error);
    await vi.waitFor(() => expect(downloadAsIterable).toHaveBeenCalledTimes(1));
    const signal = downloadAsIterable.mock.calls[0][1].abortSignal as AbortSignal;
    expect(await send({ requestId: "cancel-unknown", op: "cancel", targetRequestId: "unknown" })).toContainEqual({
      requestId: "cancel-unknown", ok: true, result: { cancelled: false },
    });
    expect(signal.aborted).toBe(false);
    client.cancelCatalogRead(requestId);
    expect(catalogBridge?.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "cancel", targetRequestId: requestId,
    }));
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await expect(outcome).resolves.toMatchObject({ message: expect.stringMatching(/abort/i) });
    expect(await send({ requestId: "cancel-finished", op: "cancel", targetRequestId: requestId })).toContainEqual({
      requestId: "cancel-finished", ok: true, result: { cancelled: false },
    });
  });

  it("does not send through a session that changed bot before the effect: no sendMedia, no upload on the new session, no-effect failure", async () => {
    const before = fake.lastClient();
    let finishUpload: (() => void) | undefined;
    before.uploadFile.mockImplementationOnce(() => new Promise(resolve => { finishUpload = () => resolve({ _: "inputFile" }); }));
    const sending = client.catalogSend(await sendInput()).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(before.uploadFile).toHaveBeenCalledTimes(1));
      await send({ requestId: "other-bot-init", op: "initialize", session: workerSession({ expected_bot_id: "5151" }) });
      const after = fake.lastClient();
      expect(after).not.toBe(before);
      expect(await send({ requestId: "other-bot-verify", op: "verify" })).toContainEqual(expect.objectContaining({ requestId: "other-bot-verify", ok: true }));
      finishUpload?.();
      await expect(sending).resolves.toMatchObject({ failure: { kind: "UPLOAD_FAILED", code: "SESSION_CHANGED" } });
      expect(sendMedia).not.toHaveBeenCalled();
      expect(after.uploadFile).not.toHaveBeenCalled();
    } finally {
      finishUpload?.();
      await send({ requestId: "restore-init", op: "initialize", session: workerSession() });
      await send({ requestId: "restore-verify", op: "verify" });
    }
  });
});

describe("Galer Cloud single-file Web Worker", () => {
  it("continues the bound temporary MTProto session and allows post-bind initConnection without exposing permanent credentials", () => {
    const first = fake.clients[0];
    const bound = first.connection._session;
    expect(first.options?.crypto?.options?.wasmInput).toMatch(/mtcute\.wasm/);
    expect(first.options).toMatchObject({ apiId: 12345, apiHash: "" });
    expect(first.importSession).toHaveBeenCalledOnce();
    expect(first.connect).toHaveBeenCalledOnce();
    expect(first.connection.connectSnapshot).toEqual({
      low: 123456,
      high: 789,
      unsigned: false,
      seqNo: 2,
      lastMessageId: expect.objectContaining({ low: 333, high: 444, unsigned: false }),
      timeOffset: 5,
      serverSalt: expect.objectContaining({ low: 55, high: 66, unsigned: false }),
      queuedAcks: [expect.objectContaining({ low: 77, high: 88, unsigned: false })],
      initConnectionCalled: false,
    });
    expect(bound.initConnectionCalled).toBe(false);
    expect(bound._sessionId).toMatchObject({ low: 123456, high: 789, unsigned: false });
    expect(bound._seqNo).toBe(2);
    expect(first.connection._salts.currentSalt).toMatchObject({ low: 55, high: 66, unsigned: false });
    expect(bound.recentOutgoingMsgIds.has(expect.objectContaining({ low: 111, high: 222, unsigned: false }))).toBe(false);

    bound.resetState();
    expect(bound._sessionId).toMatchObject({ low: 9, high: 9, unsigned: false });
    expect(bound.initConnectionCalled).toBe(false);
  });

  it("acquires the writable drawer's uncached peer with the bot zero-hash RPC before the first read and restores it for a new client", async () => {
    const session = workerSession({ user_id: "usr-peer-test", lease_state: "RESERVED", temp_session_state: boundSession().temp_session_state });
    const { input } = await stored(701, 3);
    await send({ requestId: "peer-shutdown-old", op: "shutdown" });
    known.clear();
    expect(await send({ requestId: "peer-init-fresh", op: "initialize", session }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-init-fresh", ok: true }));
    const firstClient = fake.lastClient();
    // El descubrimiento del cajón sellado queda colgado: ni la verificación ni el primer Play lo esperan.
    let releaseSealed!: () => void; const sealedGate = new Promise<void>(resolve => { releaseSealed = resolve; });
    const discover = firstClient.call.getMockImplementation()!;
    firstClient.call.mockImplementation(async (rpc: any) => { if (rpc.id?.[0]?.channelId === 9876543210) await sealedGate; return discover(rpc); });
    const mark = posted.length;
    expect(await send({ requestId: "peer-identity-fresh", op: "verify_identity" }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-identity-fresh", ok: true }));
    const verified = (await send({ requestId: "peer-verify-fresh", op: "verify" }, 1500)).find(message => message.ok === true);
    // `verify` devuelve los escribibles; el sellado se resuelve después, en segundo plano.
    expect(verified.result).toEqual([{ chatId: vaultChat, peer: { channelId: 1234567890, accessHash: { low: 42, high: 0 } } }]);
    expect(firstClient.call).toHaveBeenCalledWith({
      _: "channels.getChannels",
      id: [expect.objectContaining({ _: "inputChannel", channelId: 1234567890, accessHash: expect.objectContaining({ low: 0, high: 0 }) })],
    });
    expect(firstClient.call).toHaveBeenCalledWith(expect.objectContaining({ id: [expect.objectContaining({ channelId: 9876543210 })] }));
    expect(firstClient.getChat).not.toHaveBeenCalled();
    expect(firstClient.getMessages).not.toHaveBeenCalled();
    expect(await send({ requestId: "peer-read-fresh", op: "catalog_read", input }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-read-fresh", ok: true }));
    expect(firstClient.getMessages).toHaveBeenCalledWith(-1001234567890, [701]);
    expect(firstClient.getFullChat).not.toHaveBeenCalled();
    expect(posted.slice(mark).some(message => message.event === "drawer-peers")).toBe(false);
    releaseSealed();
    await vi.waitFor(() => expect(posted.at(-1)).toEqual({ event: "drawer-peers", botId: "4242", peers: [{ chatId: sealedChat, peer: sealedPeer }] }));

    await send({ requestId: "peer-shutdown-fresh", op: "shutdown" });
    known.clear(); // A replacement Worker has no local peer cache.
    // La página le pasa los peers que recuerda de los dos cajones: el Worker nuevo no repite ningún descubrimiento.
    const hinted = { ...session, drawers: [{ chatId: vaultChat, writable: true, peer: verified.result[0].peer }, { chatId: sealedChat, writable: false, peer: sealedPeer }] };
    await send({ requestId: "peer-init-replacement", op: "initialize", session: hinted });
    const replacement = fake.lastClient();
    const restored = await send({ requestId: "peer-verify-replacement", op: "verify" });
    expect(restored.find(message => message.ok === true)?.result).toEqual(verified.result);
    expect(replacement.getChat).toHaveBeenCalledWith(expect.objectContaining({ _: "inputPeerChannel", channelId: 1234567890 }));
    await vi.waitFor(() => expect(replacement.getChat).toHaveBeenCalledWith(expect.objectContaining({ _: "inputPeerChannel", channelId: 9876543210 })));
    expect(replacement.call).not.toHaveBeenCalled();
    expect(await send({ requestId: "peer-read-replacement", op: "catalog_read", input }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-read-replacement", ok: true }));
    expect(replacement.getFullChat).not.toHaveBeenCalled();
  });

  it("keeps the sealed drawer's peer across a key renewal of the same bot: the new client only checks it, with no new discovery", async () => {
    await send({ requestId: "renew-shutdown-old", op: "shutdown" });
    known.clear();
    await send({ requestId: "renew-init-fresh", op: "initialize", session: workerSession() });
    await send({ requestId: "renew-identity-fresh", op: "verify_identity" });
    await send({ requestId: "renew-verify-fresh", op: "verify" });
    const before = fake.lastClient();
    await vi.waitFor(() => expect(before.call).toHaveBeenCalledWith(expect.objectContaining({ id: [expect.objectContaining({ channelId: 9876543210 })] })));
    await vi.waitFor(() => expect(posted.at(-1)).toMatchObject({ event: "drawer-peers", peers: [{ chatId: sealedChat, peer: sealedPeer }] }));

    expect(await send({ requestId: "renew-staged", op: "initialize", renewal: true, session: workerSession({ temp_session_id: long(654321, 789) }) }))
      .toContainEqual(expect.objectContaining({ requestId: "renew-staged", ok: true }));
    const renewed = fake.lastClient();
    expect(renewed).not.toBe(before);
    await send({ requestId: "renew-identity", op: "verify_identity" });
    await send({ requestId: "renew-verify", op: "verify" });
    await vi.waitFor(() => expect(renewed.getChat).toHaveBeenCalledWith(expect.objectContaining({ _: "inputPeerChannel", channelId: 9876543210 })));
    expect(renewed.call).not.toHaveBeenCalled();
    const { part, input } = await stored(850, P, sealedChat);
    const read = (await send({ requestId: "renew-read-sealed", op: "catalog_read", input })).find(message => message.requestId === "renew-read-sealed" && "ok" in message);
    expect(read).toMatchObject({ ok: true }); expect(sameBytes(plainOf(read.result), part.plain)).toBe(true);
    expect(renewed.getMessages).toHaveBeenCalledWith(-1009876543210, [850]);
    expect(renewed.call).not.toHaveBeenCalled();
  });
});

describe("Galer Cloud Worker bound temporary session (M10: comportamiento)", () => {
  it("remembers the bind message id and never lets permanent secrets reach the MTProto client", async () => {
    const ids = (set: Set<any>) => [...set].map(value => [value.low, value.high]);
    const secretSession = workerSession({ bot_token: "123:SECRET-BOT-TOKEN", telegram_api_hash: "SECRET-API-HASH", permanentKeyBytes: new Uint8Array(256).fill(9) });
    await send({ requestId: "bound-secrets", op: "initialize", session: secretSession });

    const client = fake.lastClient();
    expect(ids(client.connection._session.recentOutgoingMsgIds)).toContainEqual([111, 222]);
    expect(ids(client.connection._session.recentIncomingMsgIds)).toContainEqual([77, 88]);
    const options = client.options;
    expect(options).toMatchObject({ apiId: 12345, apiHash: "" });
    expect(JSON.stringify(options, (_key, value) => value instanceof Uint8Array ? `bytes:${value.byteLength}` : value)).not.toMatch(/SECRET/);
    const imported = client.importSession.mock.calls.at(-1) as unknown[];
    expect(JSON.stringify(imported, (_key, value) => value instanceof Uint8Array ? `bytes:${value.byteLength}:${value[0]}` : value)).not.toMatch(/SECRET|bytes:256:9/);
    expect((imported[0] as { authKey: Uint8Array }).authKey).toEqual(new Uint8Array(256).fill(7));
  });

  it("refuses to open the productive socket when the lease, its drawers or the bound session state are incomplete or malformed", async () => {
    const clientsBefore = fake.clients.length;
    for (const [label, patch] of [
      ["no-state", { temp_session_state: undefined }],
      ["no-session-id", { temp_session_id: undefined }],
      ["no-api-id", { temp_api_id: 0 }],
      ["short-key", { temp_auth_key: new Uint8Array(32) }],
      ["no-lease", { session_id: undefined }],
      ["no-transport", { transport_id: "" }],
      ["no-drawers", { drawers: [] }],
      ["bad-drawer", { drawers: [{ chatId: "1234567890", writable: true, peer: null }] }],
      ["drawer-without-mode", { drawers: [{ chatId: vaultChat, peer: null }] }],
    ] as const) {
      const out = await send({ requestId: `bound-bad-${label}`, op: "initialize", session: workerSession(patch) });
      expect(out.find(message => message.requestId === `bound-bad-${label}`)).toMatchObject({ ok: false, code: "SESSION_INVALID" });
    }
    expect(fake.clients).toHaveLength(clientsBefore); // ningún cliente MTProto: ningún socket
  });
});
