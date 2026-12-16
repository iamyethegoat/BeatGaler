import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";
import { WEB_DIRECT_MAX_FILE_BYTES, type WebTransportWorkerCommand } from "../../src/features/cloud/webTransportWorkerProtocol";
import { boundSession, dispatch, fake, FakeLong, loadWorker, long, MtPeerNotFoundError, posted, request, unloadWorker } from "../helpers/fakeMtcute";

vi.mock("@mtcute/web", async () => (await import("../helpers/fakeMtcute")).mtcuteModule);

// Vault de prueba: 701 (audio) existe; el peer del vault puede no estar en la caché local (peerAvailable = false).
const vaultChat = "-1001234567890"; // el chat de almacenamiento de la sesión: cada lectura y envío lo nombra
const audioMedia = { type: "audio", mimeType: "audio/mpeg", fileSize: 5 };
let peerAvailable = true;
const notCached = () => new MtPeerNotFoundError("Peer -1001234567890 is not found in local cache");
const sendMedia = vi.fn(async (_vault: unknown, _media: any, _options: any) => (
  { id: 91, media: undefined as { fileSize: number; raw: { id: number } } | undefined }
));
fake.setup = client => Object.assign(client, {
  getChat: vi.fn(async (peer: any) => {
    if (!peerAvailable) {
      if (peer?._ === "inputPeerChannel" && peer.accessHash?.low === 42) peerAvailable = true;
      else throw notCached();
    }
    return { id: -1001234567890 };
  }),
  // RPC en bruto: solo el descubrimiento del peer con access hash 0 (regla de Telegram para bots).
  call: vi.fn(async (request: any) => {
    if (request?._ !== "channels.getChannels" || request.id?.[0]?.channelId !== 1234567890 ||
        request.id?.[0]?.accessHash?.low !== 0 || request.id?.[0]?.accessHash?.high !== 0) {
      throw new Error(`Unexpected raw RPC: ${request?._}`);
    }
    peerAvailable = true;
    return { _: "messages.chats", chats: [{ _: "channel", id: 1234567890, accessHash: new FakeLong(42, 0) }] };
  }),
  resolvePeer: vi.fn(async () => {
    if (!peerAvailable) throw notCached();
    return { _: "inputPeerChannel", channelId: 1234567890, accessHash: new FakeLong(42, 0) };
  }),
  getMessages: vi.fn(async (_vault: unknown, ids: number[]) => {
    if (!peerAvailable) throw notCached();
    return ids.map(id => id === 701 ? { id, text: "", media: audioMedia } : null);
  }),
  getFullChat: vi.fn(),
  downloadAsIterable: vi.fn(async function* (_media: unknown, options: { offset?: number }) {
    if ((options?.offset || 0) < 5) yield new Uint8Array([3, 4, 5]);
  }),
  uploadFile: vi.fn(async (input: { file: Blob; progressCallback?: (bytes: number, total: number) => void }) => {
    input.progressCallback?.(input.file.size, input.file.size);
    return { _: "inputFile" };
  }),
  sendMedia,
});

/** La sesión del arranque: con un acuse pendiente y DC de medios. */
const workerSession = (overrides: Record<string, unknown> = {}) => boundSession({
  temp_session_state: { ...boundSession().temp_session_state, queuedAcks: [long(77, 88)] },
  temp_primary_dcs: { main: { id: 2 }, media: { id: 2 } },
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

describe("catalog transfers through the Web Worker", () => {
  const chatId = -1001234567890;
  const messageId = 801;
  const media = { type: "audio", mimeType: "audio/mpeg", fileSize: 8195 };
  let client: WebTransportWorkerClient;

  function sendInput() {
    const file = new Blob(["beat"], { type: "audio/mpeg" });
    return { chatId: vaultChat, file, filename: "beat.mp3", mime: file.type, caption: "catalog:v1 op=op1 part=master", randomId: "-4294967297", size: file.size };
  }

  beforeEach(() => {
    vi.stubGlobal("Worker", CatalogWorkerBridge);
    client = new WebTransportWorkerClient();
    sendMedia.mockClear();
    fake.lastClient().uploadFile.mockClear();
    fake.lastClient().getMessages.mockClear();
    fake.lastClient().downloadAsIterable.mockClear();
  });

  afterEach(() => {
    catalogBridge = undefined;
    vi.stubGlobal("Worker", originalWorker);
  });

  it("passes the ticket identity and original file through to Telegram and returns progress and a receipt", async () => {
    const input = sendInput();
    const progress = vi.fn();
    sendMedia.mockResolvedValueOnce({ id: 93, media: { fileSize: 4, raw: { id: 193 } } });

    await expect(client.catalogSend(input, progress)).resolves.toEqual({
      messageId: 93, documentId: "193", size: 4, senderId: "4242", chatId: String(chatId),
    });
    expect(catalogBridge?.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "catalog_send", input }));
    expect(fake.lastClient().uploadFile).toHaveBeenCalledExactlyOnceWith({
      file: input.file, fileName: "beat.mp3", fileSize: 4, fileMime: "audio/mpeg", progressCallback: expect.any(Function),
    });
    expect(sendMedia).toHaveBeenCalledExactlyOnceWith(chatId, {
      type: "document", file: { _: "inputFile" }, fileName: "beat.mp3", fileSize: 4,
      fileMime: "audio/mpeg", caption: input.caption,
    }, { silent: true, randomId: new FakeLong(-1, -2, false) });
    expect(progress).toHaveBeenCalledExactlyOnceWith({ uploadedBytes: 4, totalBytes: 4 });
  });

  it("surfaces an uncertain send failure without resending", async () => {
    sendMedia.mockRejectedValueOnce(new Error("connection closed after send"));
    await expect(client.catalogSend(sendInput())).rejects.toMatchObject({
      message: "send: connection closed after send",
      failure: { kind: "UNCERTAIN", code: "UNKNOWN", retryAfterMs: 60_000 },
    });
    expect(sendMedia).toHaveBeenCalledTimes(1);
  });

  it("reads an aligned range, clips EOF and resolves the message once for later reads", async () => {
    const { getMessages, downloadAsIterable } = fake.lastClient();
    getMessages.mockResolvedValueOnce([{ id: messageId, media }]);
    downloadAsIterable.mockImplementationOnce(async function* () { yield new Uint8Array([6, 7, 8]); });

    const input = { chatId: vaultChat, messageId, offset: 8192, length: 4096 };
    const result = await client.catalogRead(input);
    expect(catalogBridge?.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "catalog_read", input }));
    expect(result.totalBytes).toBe(8195);
    expect([...new Uint8Array(result.buffer)]).toEqual([6, 7, 8]);
    expect(downloadAsIterable).toHaveBeenCalledExactlyOnceWith(media, expect.objectContaining({
      offset: 8192, fileSize: 8195, partSize: 4,
    }));
    const again = await send({ requestId: "catalog-cached-media", op: "catalog_read", input: { chatId: vaultChat, messageId, offset: 0, length: 3 } });
    expect(again).toContainEqual(expect.objectContaining({ requestId: "catalog-cached-media", ok: true }));
    expect(getMessages).toHaveBeenCalledExactlyOnceWith(chatId, [messageId]);
  });

  it("resolves a message once for simultaneous reads and remembers a missing one, but retries after a network failure", async () => {
    const { getMessages } = fake.lastClient();
    let answer!: (value: unknown[]) => void;
    getMessages.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const first = send({ requestId: "joint-1", op: "catalog_read", input: { chatId: vaultChat, messageId: 805, offset: 0, length: 3 } });
    const second = send({ requestId: "joint-2", op: "catalog_read", input: { chatId: vaultChat, messageId: 805, offset: 0, length: 3 } });
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1));
    answer([{ id: 805, media }]);
    expect(await first).toContainEqual(expect.objectContaining({ requestId: "joint-1", ok: true }));
    expect(await second).toContainEqual(expect.objectContaining({ requestId: "joint-2", ok: true }));
    expect(getMessages).toHaveBeenCalledTimes(1);

    for (const requestId of ["missing-1", "missing-2"]) {
      expect(await send({ requestId, op: "catalog_read", input: { chatId: vaultChat, messageId: 806, offset: 0, length: 3 } }))
        .toContainEqual(expect.objectContaining({ requestId, ok: false, code: "ROUTE_MISSING" }));
    }
    expect(getMessages).toHaveBeenCalledTimes(2);

    getMessages.mockRejectedValueOnce(new Error("socket closed")).mockRejectedValueOnce(new Error("socket closed"));
    expect(await send({ requestId: "network-1", op: "catalog_read", input: { chatId: vaultChat, messageId: 807, offset: 0, length: 3 } }))
      .toContainEqual(expect.objectContaining({ requestId: "network-1", ok: false, error: "socket closed" }));
    expect(getMessages).toHaveBeenCalledTimes(4); // un reintento dentro de la misma resolución
    getMessages.mockResolvedValueOnce([{ id: 807, media }]);
    expect(await send({ requestId: "network-2", op: "catalog_read", input: { chatId: vaultChat, messageId: 807, offset: 0, length: 3 } }))
      .toContainEqual(expect.objectContaining({ requestId: "network-2", ok: true }));
  });

  it("rejects an oversized catalog part as permanent before uploading anything", async () => {
    const file = new Blob(["x"], { type: "application/zip" });
    Object.defineProperty(file, "size", { configurable: true, value: WEB_DIRECT_MAX_FILE_BYTES + 1 });
    await expect(client.catalogSend({ ...sendInput(), file, size: WEB_DIRECT_MAX_FILE_BYTES + 1 })).rejects.toMatchObject({
      failure: { kind: "PERMANENT", code: "FILE_INVALID" },
    });
    expect(fake.lastClient().uploadFile).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
  });

  it("refuses a read or a send for a chat outside its session without touching Galer Cloud", async () => {
    const { getMessages, uploadFile } = fake.lastClient();
    // Otro chat, o el mismo escrito de otra forma: se compara el texto exacto.
    for (const foreign of ["-1009999999999", " -1001234567890", "-1001234567890.0"]) {
      await expect(client.catalogRead({ chatId: foreign, messageId: 701, offset: 0, length: 3 })).rejects.toMatchObject({
        code: "MEDIA_UNAVAILABLE", message: "Galer Cloud object belongs to another storage chat.",
      });
      await expect(client.catalogSend({ ...sendInput(), chatId: foreign })).rejects.toMatchObject({
        failure: { kind: "PERMANENT", code: "CHAT_MISMATCH" },
      });
    }
    expect(getMessages).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
  });

  it("rejects invalid ranges, missing messages and short reads with their distinct errors", async () => {
    const { getMessages, downloadAsIterable } = fake.lastClient();
    await expect(client.catalogRead({ chatId: vaultChat, messageId: 802, offset: 1, length: 4096 })).rejects.toMatchObject({
      code: "TRANSFER_FAILED", message: "Galer Cloud catalog read range is invalid.",
    });
    expect(getMessages).not.toHaveBeenCalled();
    await expect(client.catalogRead({ chatId: vaultChat, messageId: 802, offset: 0, length: 4096 })).rejects.toMatchObject({
      code: "ROUTE_MISSING", message: "Galer Cloud object no longer exists.",
    });
    expect(downloadAsIterable).not.toHaveBeenCalled();
    getMessages.mockResolvedValueOnce([{ id: 803, media }]);
    await expect(client.catalogRead({ chatId: vaultChat, messageId: 803, offset: 0, length: 4096 })).rejects.toMatchObject({
      code: "MEDIA_UNAVAILABLE", message: "Galer Cloud returned a short object (3 of 4096 bytes).",
    });
  });

  it("cancels the targeted in-flight catalog read with the shared cancel command", async () => {
    const { getMessages, downloadAsIterable } = fake.lastClient();
    getMessages.mockResolvedValueOnce([{ id: 804, media }]);
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    downloadAsIterable.mockImplementationOnce(async function* (_media: unknown, { abortSignal }: { abortSignal: AbortSignal }) {
      const abort = () => release();
      abortSignal.addEventListener("abort", abort, { once: true });
      try {
        await released;
        abortSignal.throwIfAborted();
      } finally {
        abortSignal.removeEventListener("abort", abort);
      }
    });

    const requestId = crypto.randomUUID();
    const reading = client.catalogRead({ chatId: vaultChat, messageId: 804, offset: 0, length: 4096 }, requestId);
    const outcome = reading.catch((error: Error) => error);
    try {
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
    } finally {
      release();
    }
  });

  it("does not send through a session that changed bot before the effect: no sendMedia, no upload on the new session, no-effect failure", async () => {
    const before = fake.lastClient();
    let finishUpload: (() => void) | undefined;
    before.uploadFile.mockImplementationOnce(() => new Promise(resolve => { finishUpload = () => resolve({ _: "inputFile" }); }));
    const sending = client.catalogSend(sendInput()).catch((error: unknown) => error);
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

  it("acquires an uncached vault peer with the bot zero-hash RPC before the first catalog read and restores it for a new client", async () => {
    const session = workerSession({ user_id: "usr-peer-test", transport_id: "Bot01", lease_state: "ASSIGNING", temp_session_state: boundSession().temp_session_state });
    await send({ requestId: "peer-shutdown-old", op: "shutdown" });
    peerAvailable = false;
    expect(await send({ requestId: "peer-init-fresh", op: "initialize", session }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-init-fresh", ok: true }));
    const firstClient = fake.lastClient();
    firstClient.getMessages.mockClear();
    firstClient.getFullChat.mockClear();
    expect(await send({ requestId: "peer-identity-fresh", op: "verify_identity" }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-identity-fresh", ok: true }));
    const verification = send({ requestId: "peer-verify-fresh", op: "verify" }, 1500);
    expect(firstClient.getMessages).not.toHaveBeenCalled();
    const verified = (await verification).find(message => message.ok === true);
    expect(verified.result).toEqual({ channelId: 1234567890, accessHash: { low: 42, high: 0 } });
    expect(firstClient.call).toHaveBeenCalledWith({
      _: "channels.getChannels",
      id: [expect.objectContaining({ _: "inputChannel", channelId: 1234567890, accessHash: expect.objectContaining({ low: 0, high: 0 }) })],
    });
    expect(firstClient.getChat).not.toHaveBeenCalled();
    expect(await send({ requestId: "peer-read-fresh", op: "catalog_read", input: { chatId: vaultChat, messageId: 701, offset: 0, length: 3 } }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-read-fresh", ok: true }));
    expect(firstClient.getMessages).toHaveBeenCalledWith(-1001234567890, [701]);
    expect(firstClient.getFullChat).not.toHaveBeenCalled();

    await send({ requestId: "peer-shutdown-fresh", op: "shutdown" });
    peerAvailable = false; // A replacement Worker has no local peer cache.
    await send({ requestId: "peer-init-replacement", op: "initialize", session: { ...session, vault_peer: verified.result } });
    const replacement = fake.lastClient();
    const restored = await send({ requestId: "peer-verify-replacement", op: "verify" });
    expect(restored.find(message => message.ok === true)?.result).toEqual(verified.result);
    expect(replacement.getChat).toHaveBeenCalledWith(expect.objectContaining({ _: "inputPeerChannel", channelId: 1234567890 }));
    expect(await send({ requestId: "peer-read-replacement", op: "catalog_read", input: { chatId: vaultChat, messageId: 701, offset: 0, length: 3 } }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-read-replacement", ok: true }));
    expect(replacement.getFullChat).not.toHaveBeenCalled();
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

  it("refuses to open the productive socket when the bound session state is incomplete or the key is malformed", async () => {
    const clientsBefore = fake.clients.length;
    for (const [label, patch] of [
      ["no-state", { temp_session_state: undefined }],
      ["no-session-id", { temp_session_id: undefined }],
      ["no-api-id", { temp_api_id: 0 }],
      ["short-key", { temp_auth_key: new Uint8Array(32) }],
    ] as const) {
      const out = await send({ requestId: `bound-bad-${label}`, op: "initialize", session: workerSession(patch) });
      expect(out.find(message => message.requestId === `bound-bad-${label}`)).toMatchObject({ ok: false, code: "SESSION_INVALID" });
    }
    expect(fake.clients).toHaveLength(clientsBefore); // ningún cliente MTProto: ningún socket
  });
});
