// @vitest-environment jsdom
// Ola 3 (W2): sesión de solo lectura del visitante de un enlace en el Worker de datos real, a través de WebTransportWorkerClient({ visitor }).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";
import type { WebTransportSession } from "../../src/features/cloud/webTransportSession";
import type { WebTransportWorkerCommand } from "../../src/features/cloud/webTransportWorkerProtocol";
import { plainBytes, sameBytes, sealedPart, type SealedPart } from "../helpers/bge1Fixture";
import { boundSession, dispatch, DRAWER_CHAT, fake, fakeBasicMiddleware, FakeLong, loadWorker, posted, unloadWorker } from "../helpers/fakeMtcute";

vi.mock("@mtcute/web", async () => (await import("../helpers/fakeMtcute")).mtcuteModule);

const sealedChat = "-1009876543210";
const channelOf = (chatId: number) => -(chatId + 1_000_000_000_000);
const store = new Map<number, SealedPart>();
fake.setup = client => Object.assign(client, {
  // Descubrimiento del peer con access hash 0 (regla de Telegram para bots): el único RPC en bruto que hace una lectura.
  call: vi.fn(async (request: any) => {
    if (request?._ !== "channels.getChannels") throw new Error(`Unexpected raw RPC: ${request?._}`);
    return { _: "messages.chats", chats: [{ _: "channel", id: request.id[0].channelId, accessHash: new FakeLong(42, 0) }] };
  }),
  resolvePeer: vi.fn(async (chat: number) => ({ _: "inputPeerChannel", channelId: channelOf(chat), accessHash: new FakeLong(42, 0) })),
  getMessages: vi.fn(async (_chat: number, ids: number[]) => ids.map(id => {
    const part = store.get(id)!;
    return { id, text: "", media: { type: "audio", mimeType: "audio/mpeg", fileSize: part.cipherSize, raw: { id: 9000 + id }, messageId: id } };
  })),
  downloadAsIterable: vi.fn(async function* (media: { messageId: number }, options: { offset: number; fileSize: number }) {
    yield store.get(media.messageId)!.sealed.slice(options.offset, options.fileSize);
  }),
  uploadFile: vi.fn(),
  sendMedia: vi.fn(),
});

// Hace de `Worker` para el cliente: sus órdenes llegan al Worker real de este hilo y sus respuestas vuelven al cliente.
let bridge: { onmessage: ((event: MessageEvent) => void) | null; postMessage: ReturnType<typeof vi.fn> } | undefined;
class WorkerBridge {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage = vi.fn((data: WebTransportWorkerCommand) => { queueMicrotask(() => dispatch(data)); });
  constructor() { bridge = this; }
}

/** La sesión vinculada que la página entrega al cliente: el servidor dice que el primer cajón es escribible (el visitante no lo cree). */
function visitorSession(): WebTransportSession {
  const base = boundSession();
  return {
    mode: "galer-direct-temp-mtproto", session_id: base.session_id, transport_id: "tb-4242", transport_user_id: "4242", generation: 1,
    credential_version: 1, heartbeat_interval_ms: 60_000, heartbeat_timeout_ms: 300_000, token_rotation_enabled: false, temp_auth_required: false,
    drawers: [{ chatId: DRAWER_CHAT, writable: true }, { chatId: sealedChat, writable: false }],
    temp_auth: { version: 1, dc_id: 2, api_id: 12345, expected_bot_id: "4242", expires_at: 5000, binding: {} as never },
    temp_auth_key: base.temp_auth_key, temp_session_id: base.temp_session_id, temp_session_state: base.temp_session_state,
    temp_primary_dcs: base.temp_primary_dcs,
  } as WebTransportSession;
}

const setItem = vi.fn();
const getItem = vi.fn((_key: string) => JSON.stringify({ channelId: 1234567890, accessHash: { low: 42, high: 0 } }));
let client: WebTransportWorkerClient;

beforeAll(async () => {
  vi.stubGlobal("localStorage", { getItem, setItem, removeItem: vi.fn() });
  vi.stubGlobal("Worker", WorkerBridge);
  await loadWorker(message => bridge?.onmessage?.(new MessageEvent("message", { data: message })));
  client = new WebTransportWorkerClient(undefined, { visitor: true });
  await client.initialize(visitorSession());
}, 60_000); // cargar el Worker real (mtcute doblado) tarda con la suite entera en paralelo

afterAll(unloadWorker);

beforeEach(() => { setItem.mockClear(); });

describe("visitor read-only session in the data Worker (Ola 3 W2)", () => {
  it("opens read-only: no peer hints from the browser, no drawer marked writable", () => {
    const init = bridge!.postMessage.mock.calls.map(([command]) => command).find(command => command.op === "initialize");
    expect(init).toMatchObject({ op: "initialize", readOnly: true });
    expect(init.session.drawers).toEqual([
      { chatId: DRAWER_CHAT, writable: false, peer: null },
      { chatId: sealedChat, writable: false, peer: null },
    ]);
    expect(getItem.mock.calls.filter(([key]) => String(key).includes("web-vault-peer"))).toEqual([]);
  });

  it("verifies without resolving any drawer and leaves nothing in localStorage", async () => {
    const mark = posted.length;
    await client.verifyIdentity();
    await client.verifyReady();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fake.lastClient().call).not.toHaveBeenCalled();
    expect(posted.slice(mark).some(message => message.event === "drawer-peers")).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("refuses catalog_send with ROUTE_MISSING without touching Telegram, even on a drawer the server called writable", async () => {
    const send = client.catalogSend({
      chatId: DRAWER_CHAT, transportId: "tb-4242", file: new Blob(["beat"]), filename: "beat.mp3", mime: "audio/mpeg", caption: "x",
      randomId: "1", size: 20, cipher: {} as never,
    });
    await expect(send).rejects.toMatchObject({ failure: { kind: "PERMANENT", code: "ROUTE_MISSING", retryAfterMs: 0 } });
    expect(fake.lastClient().uploadFile).not.toHaveBeenCalled();
    expect(fake.lastClient().sendMedia).not.toHaveBeenCalled();
  });

  it("resolves a drawer's peer on its first read, once", async () => {
    const part = await sealedPart(plainBytes(3_000, 5));
    store.set(77, part);
    const input = { chatId: sealedChat, messageId: 77, documentId: "9077", cipherSize: part.cipherSize, offset: 0, length: 3_000, cipher: part.cipher };
    const { call } = fake.lastClient();
    expect(call).not.toHaveBeenCalled();
    const first = await client.catalogRead(input);
    expect(sameBytes(new Uint8Array(first.buffer), part.plain)).toBe(true);
    expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ _: "channels.getChannels", id: [expect.objectContaining({ channelId: 9876543210 })] }));
    await client.catalogRead(input);
    expect(call).toHaveBeenCalledTimes(1);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("reports every FLOOD_WAIT over 5 s of its bot to the page, and nothing else", async () => {
    const floods: unknown[] = [];
    client.onFlood = flood => floods.push(flood);
    const middlewares = fake.lastClient().options.network.middlewares as Array<(ctx: unknown, next: (ctx: unknown) => Promise<unknown>) => Promise<unknown>>;
    // Las de mtcute primero; la que avisa, la más interna: ve la respuesta de Telegram antes de que mtcute decida esperar.
    expect(middlewares[0]).toBe(fakeBasicMiddleware);
    const watch = middlewares.at(-1)!;
    for (const answer of [
      { _: "mt_rpc_error", errorCode: 420, errorMessage: "FLOOD_WAIT_12" },
      { _: "mt_rpc_error", errorCode: 420, errorMessage: "FLOOD_PREMIUM_WAIT_30" },
      { _: "mt_rpc_error", errorCode: 420, errorMessage: "FLOOD_WAIT_5" },
      { _: "mt_rpc_error", errorCode: 400, errorMessage: "CHANNEL_INVALID" },
      { _: "upload.file", bytes: new Uint8Array(1) },
    ]) {
      await expect(watch({}, async () => answer)).resolves.toBe(answer);
    }
    await vi.waitFor(() => expect(floods).toHaveLength(2));
    expect(floods).toEqual([
      { sessionId: visitorSession().session_id, botId: "4242", retryAfterMs: 12_000 },
      { sessionId: visitorSession().session_id, botId: "4242", retryAfterMs: 30_000 },
    ]);
  });
});

describe("owner session in the same Worker", () => {
  it("keeps mtcute's default network stack and its drawers writable", async () => {
    const owner = new WebTransportWorkerClient();
    await owner.initialize(visitorSession());
    const init = bridge!.postMessage.mock.calls.map(([command]) => command).filter(command => command.op === "initialize").at(-1);
    expect(init).not.toHaveProperty("readOnly");
    expect(init.session.drawers[0]).toMatchObject({ chatId: DRAWER_CHAT, writable: true });
    expect(fake.lastClient().options.network).toBeUndefined();
  });
});
