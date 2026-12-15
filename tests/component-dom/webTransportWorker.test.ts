import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";
import { WEB_DIRECT_MAX_FILE_BYTES, type WebTransportWorkerCommand } from "../../src/features/cloud/webTransportWorkerProtocol";

const transport = vi.hoisted(() => {
  const audioMedia = { type: "audio", mimeType: "audio/mpeg", fileSize: 5 };
  const projectMedia = { type: "document", mimeType: "application/zip", fileSize: 5 };
  let peerAvailable = true;
  let clientOptions: any = null;
  let lastClient: any = null;
  const importSession = vi.fn(async () => undefined);
  class FakeLong {
    constructor(public low: number, public high: number, public unsigned = false) {}
    static fromString(decimal: string, unsigned: boolean) {
      const value = BigInt(decimal);
      return new FakeLong(Number(BigInt.asIntN(32, value)), Number(BigInt.asIntN(32, value >> 32n)), unsigned);
    }
  }
  class MtPeerNotFoundError extends Error {}
  const boundSession: any = {
    initConnectionCalled: false,
    _sessionId: new FakeLong(1, 2, false),
    _seqNo: 0,
    _lastMessageId: new FakeLong(0, 0, false),
    _timeOffset: 0,
    queuedAcks: [],
    recentOutgoingMsgIds: new Set(),
    recentIncomingMsgIds: new Set(),
    lastSessionCreatedUid: new FakeLong(0, 0, false),
    resetState() {
      this._sessionId = new FakeLong(9, 9, false);
      this._seqNo = 0;
      this._lastMessageId = new FakeLong(0, 0, false);
      this.initConnectionCalled = false;
    },
  };
  class SessionConnection {
    params = { isMainConnection: true, isMainDcConnection: true, dc: { id: 2 } };
    _session = boundSession;
    _salts = { currentSalt: new FakeLong(0, 0, false) };
    connect() {
      connectSnapshot = {
        low: this._session._sessionId.low,
        high: this._session._sessionId.high,
        unsigned: this._session._sessionId.unsigned,
        seqNo: this._session._seqNo,
        lastMessageId: this._session._lastMessageId,
        timeOffset: this._session._timeOffset,
        serverSalt: this._salts.currentSalt,
        queuedAcks: [...this._session.queuedAcks],
        initConnectionCalled: this._session.initConnectionCalled,
      };
    }
    reset() { this._session.initConnectionCalled = false; }
  }
  const boundConnection = new SessionConnection();
  let connectSnapshot: any = null;
  const connect = vi.fn(async () => { boundConnection.connect(); });
  const onUsableAdd = vi.fn();
  const network = {
    _dcConnections: new Map([
      [2, {
        main: {
          _connections: [boundConnection],
          onUsable: { add: onUsableAdd },
        },
      }],
    ]),
  };
  const sendMedia = vi.fn(async (_vault: unknown, _media: any, options: any) => {
    options.progressCallback?.(2, 5);
    options.progressCallback?.(5, 5);
    return { id: 91, media: undefined as { fileSize: number; raw: { id: number } } | undefined };
  });
  class TelegramClient {
    // Como en mtcute: las conexiones del cliente llevan su proveedor criptográfico en `params.crypto` (el gancho de la sesión vinculada lo usa).
    constructor(options: any) { clientOptions = options; this.storage = options.storage; lastClient = this; (boundConnection.params as any).crypto = options.crypto; }
    storage: any;
    onConnectionState = { add: vi.fn(), remove: vi.fn() };
    onError = { add: vi.fn(), remove: vi.fn() };
    importSession = importSession;
    connect = connect;
    startUpdatesLoop = vi.fn(async () => undefined);
    mt = { network };
    getMe = vi.fn(async () => ({ id: 4242, isBot: true }));
    getChat = vi.fn(async (peer: any) => {
      if (!peerAvailable) {
        if (peer?._ === "inputPeerChannel" && peer.accessHash?.low === 42) peerAvailable = true;
        else throw new MtPeerNotFoundError("Peer -1001234567890 is not found in local cache");
      }
      return { id: -1001234567890 };
    });
    call = vi.fn(async (request: any) => {
      if (request?._ !== "channels.getChannels" || request.id?.[0]?.channelId !== 1234567890 ||
          request.id?.[0]?.accessHash?.low !== 0 || request.id?.[0]?.accessHash?.high !== 0) {
        throw new Error(`Unexpected raw RPC: ${request?._}`);
      }
      peerAvailable = true;
      return {
        _: "messages.chats",
        chats: [{ _: "channel", id: 1234567890, accessHash: new FakeLong(42, 0) }],
      };
    });
    resolvePeer = vi.fn(async () => {
      if (!peerAvailable) throw new MtPeerNotFoundError("Peer -1001234567890 is not found in local cache");
      return { _: "inputPeerChannel", channelId: 1234567890, accessHash: new FakeLong(42, 0) };
    });
    getMessages = vi.fn(async (_vault: unknown, ids: number[]) => {
      if (!peerAvailable) throw new MtPeerNotFoundError("Peer -1001234567890 is not found in local cache");
      return ids.map(id => id === 701
        ? { id, text: "", media: audioMedia }
        : id === 702
          ? { id, text: "", media: projectMedia }
          : null);
    });
    getFullChat = vi.fn();
    downloadChunk = vi.fn(async () => new Uint8Array([1, 2]));
    downloadAsIterable = vi.fn(async function* (_media: unknown, options: { offset?: number }) {
      if ((options?.offset || 0) < 5) yield new Uint8Array([3, 4, 5]);
    });
    uploadFile = vi.fn(async (input: { file: Blob; progressCallback?: (bytes: number, total: number) => void }) => {
      input.progressCallback?.(input.file.size, input.file.size);
      return { _: "inputFile" };
    });
    sendMedia = sendMedia;
    destroy = vi.fn(async () => {});
  }
  return {
    FakeLong,
    importSession,
    connect,
    boundSession,
    boundConnection,
    onUsableAdd,
    sendMedia,
    setPeerAvailable: (value: boolean) => { peerAvailable = value; },
    isPeerAvailable: () => peerAvailable,
    MtPeerNotFoundError,
    TelegramClient,
    SessionConnection,
    getConnectSnapshot: () => connectSnapshot,
    WebCryptoProvider: class {
      constructor(public readonly options: unknown) {}
    },
    getClientOptions: () => clientOptions,
    getLastClient: () => lastClient,
  };
});

vi.mock("@mtcute/web", () => ({
  TelegramClient: transport.TelegramClient,
  Long: transport.FakeLong,
  MtPeerNotFoundError: transport.MtPeerNotFoundError,
  SessionConnection: transport.SessionConnection,
  WebCryptoProvider: transport.WebCryptoProvider,
  MemoryStorage: class { peers = { getById: async () => transport.isPeerAvailable() ? { _: "inputPeerChannel" } : null }; },
  InputMedia: {
    document: (file: File, options: unknown) => ({ type: "document", file, ...options as object }),
  },
}));

const originalOnMessage = globalThis.onmessage;
const originalWorker = globalThis.Worker;
const posted: any[] = [];
let catalogBridge: CatalogWorkerBridge | undefined;

class CatalogWorkerBridge {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage = vi.fn((data: WebTransportWorkerCommand) => {
    queueMicrotask(() => dispatch(data));
  });

  constructor() {
    catalogBridge = this;
  }
}

function dispatch(data: WebTransportWorkerCommand): void {
  globalThis.onmessage?.(new MessageEvent("message", { data }));
}

beforeAll(async () => {
  vi.stubGlobal("postMessage", (message: any) => {
    posted.push(message);
    catalogBridge?.onmessage?.(new MessageEvent("message", { data: message }));
    if (message?.event === "download-chunk") {
      queueMicrotask(() => {
        (globalThis.onmessage as any)?.({
          data: { requestId: `ack-${message.downloadedBytes}`, op: "stream_ack", targetRequestId: message.requestId },
        });
      });
    }
  });
  await import("../../src/features/cloud/webTransport.worker");
  await send({
    requestId: "init",
    op: "initialize",
    session: {
      chat_id: "-1001234567890",
      transport_user_id: "4242",
      expected_bot_id: "4242",
      temp_api_id: 12345,
      temp_auth_key: new Uint8Array(256).fill(7),
      temp_session_id: { low: 123456, high: 789, unsigned: false },
      temp_session_state: {
        seqNo: 2,
        lastMessageId: { low: 333, high: 444, unsigned: false },
        timeOffset: 5,
        serverSalt: { low: 55, high: 66, unsigned: false },
        queuedAcks: [{ low: 77, high: 88, unsigned: false }],
        bindMsgId: { low: 111, high: 222, unsigned: false },
        lastSessionCreatedUid: { low: 0, high: 0, unsigned: false },
      },
      temp_primary_dcs: { main: { id: 2 }, media: { id: 2 } },
    },
  });
  await send({ requestId: "verify", op: "verify" });
});

afterAll(() => {
  globalThis.onmessage = originalOnMessage;
  vi.unstubAllGlobals();
});

async function send(data: any, timeout = 1000): Promise<any[]> {
  const start = posted.length;
  dispatch(data);
  await vi.waitFor(() => {
    expect(posted.slice(start).some(message => message.requestId === data.requestId && "ok" in message)).toBe(true);
  }, { timeout });
  return posted.slice(start);
}

describe("catalog transfers through the Web Worker", () => {
  const chatId = -1001234567890;
  const messageId = 801;
  const media = { type: "audio", mimeType: "audio/mpeg", fileSize: 8195 };
  let client: WebTransportWorkerClient;

  function sendInput() {
    const file = new Blob(["beat"], { type: "audio/mpeg" });
    return { file, filename: "beat.mp3", mime: file.type, caption: "catalog:v1 op=op1 part=master", randomId: "-4294967297", size: file.size };
  }

  beforeEach(() => {
    vi.stubGlobal("Worker", CatalogWorkerBridge);
    client = new WebTransportWorkerClient();
    transport.sendMedia.mockClear();
    transport.getLastClient().uploadFile.mockClear();
    transport.getLastClient().getMessages.mockClear();
    transport.getLastClient().downloadAsIterable.mockClear();
  });

  afterEach(() => {
    catalogBridge = undefined;
    vi.stubGlobal("Worker", originalWorker);
  });

  it("passes the ticket identity and original file through to Telegram and returns progress and a receipt", async () => {
    const input = sendInput();
    const progress = vi.fn();
    transport.sendMedia.mockResolvedValueOnce({ id: 93, media: { fileSize: 4, raw: { id: 193 } } });

    await expect(client.catalogSend(input, progress)).resolves.toEqual({
      messageId: 93, documentId: "193", size: 4, senderId: "4242", chatId: String(chatId),
    });
    expect(catalogBridge?.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "catalog_send", input }));
    expect(transport.getLastClient().uploadFile).toHaveBeenCalledExactlyOnceWith({
      file: input.file, fileName: "beat.mp3", fileSize: 4, fileMime: "audio/mpeg", progressCallback: expect.any(Function),
    });
    expect(transport.sendMedia).toHaveBeenCalledExactlyOnceWith(chatId, {
      type: "document", file: { _: "inputFile" }, fileName: "beat.mp3", fileSize: 4,
      fileMime: "audio/mpeg", caption: input.caption,
    }, { silent: true, randomId: new transport.FakeLong(-1, -2, false) });
    expect(progress).toHaveBeenCalledExactlyOnceWith({ uploadedBytes: 4, totalBytes: 4 });
  });

  it("surfaces an uncertain send failure without resending", async () => {
    transport.sendMedia.mockRejectedValueOnce(new Error("connection closed after send"));
    await expect(client.catalogSend(sendInput())).rejects.toMatchObject({
      message: "send: connection closed after send",
      failure: { kind: "UNCERTAIN", code: "UNKNOWN", retryAfterMs: 60_000 },
    });
    expect(transport.sendMedia).toHaveBeenCalledTimes(1);
  });

  it("reads an aligned range, clips EOF and shares media resolution with playback", async () => {
    const { getMessages, downloadAsIterable } = transport.getLastClient();
    getMessages.mockResolvedValueOnce([{ id: messageId, media }]);
    downloadAsIterable.mockImplementationOnce(async function* () { yield new Uint8Array([6, 7, 8]); });

    const input = { messageId, offset: 8192, length: 4096 };
    const result = await client.catalogRead(input);
    expect(catalogBridge?.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "catalog_read", input }));
    expect(result.totalBytes).toBe(8195);
    expect([...new Uint8Array(result.buffer)]).toEqual([6, 7, 8]);
    expect(downloadAsIterable).toHaveBeenCalledExactlyOnceWith(media, expect.objectContaining({
      offset: 8192, fileSize: 8195, partSize: 4,
    }));
    const playback = await send({ requestId: "catalog-shared-stream", op: "stream", input: { messageId } });
    expect(playback).toContainEqual(expect.objectContaining({ requestId: "catalog-shared-stream", ok: true }));
    expect(getMessages).toHaveBeenCalledExactlyOnceWith(chatId, [messageId]);
  });

  it("rejects invalid ranges, missing messages and short reads with their distinct errors", async () => {
    const { getMessages, downloadAsIterable } = transport.getLastClient();
    await expect(client.catalogRead({ messageId: 802, offset: 1, length: 4096 })).rejects.toMatchObject({
      code: "TRANSFER_FAILED", message: "Galer Cloud catalog read range is invalid.",
    });
    expect(getMessages).not.toHaveBeenCalled();
    await expect(client.catalogRead({ messageId: 802, offset: 0, length: 4096 })).rejects.toMatchObject({
      code: "ROUTE_MISSING", message: "Galer Cloud object no longer exists.",
    });
    expect(downloadAsIterable).not.toHaveBeenCalled();
    getMessages.mockResolvedValueOnce([{ id: 803, media }]);
    await expect(client.catalogRead({ messageId: 803, offset: 0, length: 4096 })).rejects.toMatchObject({
      code: "MEDIA_UNAVAILABLE", message: "Galer Cloud returned a short object (3 of 4096 bytes).",
    });
  });

  it("cancels the targeted in-flight catalog read with the shared cancel command", async () => {
    const { getMessages, downloadAsIterable } = transport.getLastClient();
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
    const reading = client.catalogRead({ messageId: 804, offset: 0, length: 4096 }, requestId);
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
});

describe("Galer Cloud single-file Web Worker", () => {
  beforeEach(() => {
    transport.sendMedia.mockClear();
  });

  it("continues the bound temporary MTProto session and allows post-bind initConnection without exposing permanent credentials", () => {
    expect(transport.getClientOptions()?.crypto?.options?.wasmInput).toMatch(/mtcute\.wasm/);
    expect(transport.getClientOptions()).toMatchObject({ apiId: 12345, apiHash: "" });
    expect(transport.importSession).toHaveBeenCalledOnce();
    expect(transport.connect).toHaveBeenCalledOnce();
    expect(transport.getConnectSnapshot()).toEqual({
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
    expect(transport.boundSession.initConnectionCalled).toBe(false);
    expect(transport.boundSession._sessionId).toMatchObject({ low: 123456, high: 789, unsigned: false });
    expect(transport.boundSession._seqNo).toBe(2);
    expect(transport.boundConnection._salts.currentSalt).toMatchObject({ low: 55, high: 66, unsigned: false });
    expect(transport.boundSession.recentOutgoingMsgIds.has(expect.objectContaining({ low: 111, high: 222, unsigned: false }))).toBe(false);

    transport.boundSession.resetState();
    expect(transport.boundSession._sessionId).toMatchObject({ low: 9, high: 9, unsigned: false });
    expect(transport.boundSession.initConnectionCalled).toBe(false);
  });

  it("sends the original File once and returns one stored-file manifest", async () => {
    const file = new File(["audio"], "beat.mp3", { type: "audio/mpeg" });
    const messages = await send({
      requestId: "upload",
      op: "upload",
      input: { file, filename: file.name, beatId: "beat-1", kind: "MASTER", threadId: 77 },
    });

    expect(transport.sendMedia).toHaveBeenCalledOnce();
    expect(transport.sendMedia.mock.calls[0][0]).toBe(-1001234567890);
    expect(transport.sendMedia.mock.calls[0][1]).toMatchObject({
      file,
      fileSize: 5,
      fileName: "beat.mp3",
      type: "document",
    });
    expect(transport.sendMedia.mock.calls[0][2]).toMatchObject({
      replyTo: 77,
      threadId: 77,
    });
    const progress = messages.filter(message => message.event === "progress");
    expect(progress.at(-1)?.progress).toEqual({ uploadedBytes: 5, totalBytes: 5 });
    const completed = messages.find(message => message.ok === true);
    expect(completed.result).toMatchObject({
      telegram_file_id: "direct:91",
      telegram_message_id: 91,
      original_size: 5,
      transport: "direct-web",
      parts: [{ telegram_message_id: 91, size: 5 }],
    });
    expect(completed.result.parts).toHaveLength(1);
  });

  it("streams MASTER chunks progressively from one authorized message", async () => {
    const messages = await send({
      requestId: "stream-master",
      op: "stream",
      input: { messageId: 701, mimeType: "audio/mpeg" },
    });
    const chunks = messages.filter(message => message.event === "download-chunk");
    const completed = messages.find(message => message.requestId === "stream-master" && message.ok === true);

    expect(chunks).toHaveLength(2);
    expect(Array.from(new Uint8Array(chunks[0].chunk))).toEqual([1, 2]);
    expect(chunks.at(-1)).toMatchObject({ downloadedBytes: 5, totalBytes: 5 });
    expect(completed.result).toEqual({ messageId: 701, totalBytes: 5, mimeType: "audio/mpeg" });
  });

  it("streams non-audio Cloud objects without rewriting their MIME type", async () => {
    const messages = await send({
      requestId: "stream-project",
      op: "stream",
      input: { messageId: 702, mimeType: "application/zip" },
    });
    const completed = messages.find(message => message.requestId === "stream-project" && message.ok === true);

    expect(completed.result).toEqual({ messageId: 702, totalBytes: 5, mimeType: "application/zip" });
  });

  it("passes a large browser File once and still creates one cloud file", async () => {
    const file = new File(["x"], "PROJECT.zip", { type: "application/zip" });
    Object.defineProperty(file, "size", { configurable: true, value: 10 * 1024 * 1024 + 1 });

    const messages = await send({
      requestId: "large-upload",
      op: "upload",
      input: { file, filename: file.name, beatId: "beat-2", kind: "PROJECT", threadId: 77 },
    });

    expect(messages.find(message => message.ok === false)).toBeUndefined();
    expect(transport.sendMedia).toHaveBeenCalledOnce();
    expect(transport.sendMedia.mock.calls[0][1]).toMatchObject({ file, fileSize: 10 * 1024 * 1024 + 1 });
    const completed = messages.find(message => message.ok === true);
    expect(completed.result.parts).toHaveLength(1);
    expect(completed.result.original_size).toBe(10 * 1024 * 1024 + 1);
  });

  it("accepts one complete 1.9 GB file and rejects anything larger", async () => {
    const limitFile = new File(["x"], "full-project.zip", { type: "application/zip" });
    Object.defineProperty(limitFile, "size", { configurable: true, value: WEB_DIRECT_MAX_FILE_BYTES });
    const accepted = await send({
      requestId: "limit-upload",
      op: "upload",
      input: { file: limitFile, filename: limitFile.name, beatId: "beat-3", kind: "PROJECT", threadId: 77 },
    });

    expect(accepted.find(message => message.ok === false)).toBeUndefined();
    expect(transport.sendMedia).toHaveBeenCalledOnce();
    expect(transport.sendMedia.mock.calls[0][1]).toMatchObject({ file: limitFile, fileSize: WEB_DIRECT_MAX_FILE_BYTES });

    transport.sendMedia.mockClear();
    const oversized = new File(["x"], "too-large.zip", { type: "application/zip" });
    Object.defineProperty(oversized, "size", { configurable: true, value: WEB_DIRECT_MAX_FILE_BYTES + 1 });
    const rejected = await send({
      requestId: "oversized-upload",
      op: "upload",
      input: { file: oversized, filename: oversized.name, beatId: "beat-4", kind: "PROJECT", threadId: 77 },
    });

    expect(transport.sendMedia).not.toHaveBeenCalled();
    expect(rejected.find(message => message.ok === false)?.error).toContain("1.9 GB");
  });

  it("acquires an uncached vault peer with the bot zero-hash RPC before the first catalog read and restores it for a new client", async () => {
    const session = {
      user_id: "usr-peer-test", chat_id: "-1001234567890", transport_id: "Bot01",
      transport_user_id: "4242", expected_bot_id: "4242", lease_state: "ASSIGNING" as const,
      temp_api_id: 12345, temp_auth_key: new Uint8Array(256).fill(7),
      temp_session_id: { low: 123456, high: 789, unsigned: false },
      temp_session_state: {
        seqNo: 2, lastMessageId: { low: 333, high: 444, unsigned: false }, timeOffset: 5,
        serverSalt: { low: 55, high: 66, unsigned: false }, queuedAcks: [],
        bindMsgId: { low: 111, high: 222, unsigned: false },
        lastSessionCreatedUid: { low: 0, high: 0, unsigned: false },
      },
      temp_primary_dcs: { main: { id: 2 }, media: { id: 2 } },
    };
    await send({ requestId: "peer-shutdown-old", op: "shutdown" });
    transport.setPeerAvailable(false);
    expect(await send({ requestId: "peer-init-fresh", op: "initialize", startupMessageIds: [], session }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-init-fresh", ok: true }));
    const firstClient = transport.getLastClient();
    firstClient.getMessages.mockClear();
    firstClient.getFullChat.mockClear();
    const traceContext = { correlation_id: "peer-proof", account_label: "01" };
    const identity = await send({ requestId: "peer-identity-fresh", op: "verify_identity", stage1TraceContext: traceContext });
    expect(identity.find(message => message.event === "stage1-trace" && message.trace?.stage === "WORKER_GET_ME_IDENTITY")?.trace?.detail)
      .toMatchObject({ expected_bot_id: "4242", actual_bot_id: "4242", vault_chat_id: "-1001234567890", channel_id: "1234567890" });
    const membership = {
      state: "bot_visible" as const,
      source: "bot_api_getChat" as const,
      vault_chat_id: "-1001234567890",
      channel_id: "1234567890",
      transport_id: "Bot01",
      expected_bot_id: "4242",
    };
    const verification = send({ requestId: "peer-verify-fresh", op: "verify", membership, stage1TraceContext: traceContext }, 1500);
    expect(firstClient.getMessages).not.toHaveBeenCalled();
    const verified = (await verification).find(message => message.ok === true);
    expect(verified.result).toEqual({ channelId: 1234567890, accessHash: { low: 42, high: 0 } });
    expect(firstClient.call).toHaveBeenCalledWith({
      _: "channels.getChannels",
      id: [expect.objectContaining({ _: "inputChannel", channelId: 1234567890, accessHash: expect.objectContaining({ low: 0, high: 0 }) })],
    });
    expect(firstClient.getChat).not.toHaveBeenCalled();
    const verificationMessages = await verification;
    expect(verificationMessages.find(message => message.event === "stage1-trace" && message.trace?.stage === "WORKER_PEER_BOOTSTRAP_ZERO_HASH_BEGIN")?.trace?.detail)
      .toMatchObject({ attempt: 1, vault_chat_id: "-1001234567890", channel_id: 1234567890, expected_bot_id: "4242", actual_bot_id: "4242", membership_state: "bot_visible" });
    expect(verificationMessages.some(message => message.event === "stage1-trace" && message.trace?.stage === "WORKER_PEER_BOOTSTRAP_PEER_STORED")).toBe(true);
    expect(verificationMessages.some(message => message.event === "stage1-trace" && message.trace?.stage === "WORKER_PEER_BOOTSTRAP_RESOLVE_PEER_READY")).toBe(true);
    expect(await send({ requestId: "peer-read-fresh", op: "catalog_read", input: { messageId: 701, offset: 0, length: 3 } }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-read-fresh", ok: true }));
    expect(firstClient.getMessages).toHaveBeenCalledWith(-1001234567890, [701]);
    expect(firstClient.getFullChat).not.toHaveBeenCalled();

    await send({ requestId: "peer-shutdown-fresh", op: "shutdown" });
    transport.setPeerAvailable(false); // A replacement Worker has no local peer cache.
    await send({ requestId: "peer-init-replacement", op: "initialize", startupMessageIds: [], session: { ...session, vault_peer: verified.result } });
    const replacement = transport.getLastClient();
    const restored = await send({ requestId: "peer-verify-replacement", op: "verify" });
    expect(restored.find(message => message.ok === true)?.result).toEqual(verified.result);
    expect(replacement.getChat).toHaveBeenCalledWith(expect.objectContaining({ _: "inputPeerChannel", channelId: 1234567890 }));
    expect(await send({ requestId: "peer-read-replacement", op: "catalog_read", input: { messageId: 701, offset: 0, length: 3 } }))
      .toContainEqual(expect.objectContaining({ requestId: "peer-read-replacement", ok: true }));
    expect(replacement.getFullChat).not.toHaveBeenCalled();
  });
});

describe("Galer Cloud Worker bound temporary session (M10: comportamiento)", () => {
  const baseSession = {
    chat_id: "-1001234567890",
    transport_user_id: "4242",
    expected_bot_id: "4242",
    temp_api_id: 12345,
    temp_auth_key: new Uint8Array(256).fill(7),
    temp_session_id: { low: 123456, high: 789, unsigned: false },
    temp_session_state: {
      seqNo: 2,
      lastMessageId: { low: 333, high: 444, unsigned: false },
      timeOffset: 5,
      serverSalt: { low: 55, high: 66, unsigned: false },
      queuedAcks: [{ low: 77, high: 88, unsigned: false }],
      bindMsgId: { low: 111, high: 222, unsigned: false },
      lastSessionCreatedUid: { low: 0, high: 0, unsigned: false },
    },
    temp_primary_dcs: { main: { id: 2 }, media: { id: 2 } },
  };

  it("remembers the bind message id and never lets permanent secrets reach the MTProto client", async () => {
    const ids = (set: Set<any>) => [...set].map(value => [value.low, value.high]);
    transport.boundSession.recentOutgoingMsgIds.clear();
    const secretSession = { ...baseSession, bot_token: "123:SECRET-BOT-TOKEN", telegram_api_hash: "SECRET-API-HASH", permanentKeyBytes: new Uint8Array(256).fill(9) };
    await send({ requestId: "bound-secrets", op: "initialize", startupMessageIds: [], session: secretSession });

    expect(ids(transport.boundSession.recentOutgoingMsgIds)).toContainEqual([111, 222]);
    expect(ids(transport.boundSession.recentIncomingMsgIds)).toContainEqual([77, 88]);
    const options = transport.getClientOptions();
    expect(options).toMatchObject({ apiId: 12345, apiHash: "" });
    expect(JSON.stringify(options, (_key, value) => value instanceof Uint8Array ? `bytes:${value.byteLength}` : value)).not.toMatch(/SECRET/);
    const imported = transport.importSession.mock.calls.at(-1) as unknown[];
    expect(JSON.stringify(imported, (_key, value) => value instanceof Uint8Array ? `bytes:${value.byteLength}:${value[0]}` : value)).not.toMatch(/SECRET|bytes:256:9/);
    expect((imported[0] as { authKey: Uint8Array }).authKey).toEqual(new Uint8Array(256).fill(7));
  });

  it("refuses to open the productive socket when the bound session state is incomplete or the key is malformed", async () => {
    transport.connect.mockClear();
    for (const [label, patch] of [
      ["no-state", { temp_session_state: undefined }],
      ["no-session-id", { temp_session_id: undefined }],
      ["no-api-id", { temp_api_id: 0 }],
      ["short-key", { temp_auth_key: new Uint8Array(32) }],
    ] as const) {
      const out = await send({ requestId: `bound-bad-${label}`, op: "initialize", startupMessageIds: [], session: { ...baseSession, ...patch } });
      expect(out.find(message => message.requestId === `bound-bad-${label}`)).toMatchObject({ ok: false, code: "SESSION_INVALID" });
    }
    expect(transport.connect).not.toHaveBeenCalled();
  });
});
