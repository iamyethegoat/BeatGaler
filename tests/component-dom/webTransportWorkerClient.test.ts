import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";

class FakeWorker {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();

  constructor() {
    FakeWorker.instances.push(this);
  }

  respond(result: unknown = undefined): void {
    const request = this.postMessage.mock.calls.at(-1)?.[0] as { requestId?: string } | undefined;
    if (!request?.requestId) throw new Error("Fake Worker has no request to answer.");
    this.onmessage?.({ data: { requestId: request.requestId, ok: true, result } } as MessageEvent);
  }
}

describe("Galer Cloud Web transport bootstrap deadlines", () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value); },
      removeItem: (key: string) => { items.delete(key); },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("passes the verified drawer peers to a replacement Worker without repeating discovery", async () => {
    const client = new WebTransportWorkerClient(1000);
    const session = {
      session_id: "ds-1", transport_user_id: "4242", temp_auth: { expected_bot_id: "4242", api_id: 1 },
      drawers: [{ chatId: "-1001234567890", writable: true }, { chatId: "-1009876543210", writable: false }],
    } as any;
    const initial = client.initialize(session);
    const firstWorker = FakeWorker.instances[0];
    expect(firstWorker.postMessage.mock.calls.at(-1)?.[0].session).toMatchObject({
      session_id: "ds-1",
      drawers: [{ chatId: "-1001234567890", writable: true, peer: null }, { chatId: "-1009876543210", writable: false, peer: null }],
    });
    expect(firstWorker.postMessage.mock.calls.at(-1)?.[0].session).not.toHaveProperty("chat_id");
    firstWorker.respond();
    await initial;

    const verification = client.verifyReady();
    const peer = { channelId: 1234567890, accessHash: { low: 42, high: 7 } };
    firstWorker.respond([{ chatId: "-1001234567890", peer }]);
    await verification;
    // Después, sin petición, el Worker entrega el peer del cajón sellado que resolvió en segundo plano: también se recuerda por bot.
    const sealedPeer = { channelId: 9876543210, accessHash: { low: 9, high: 3 } };
    firstWorker.onmessage?.({ data: { event: "drawer-peers", botId: "4242", peers: [{ chatId: "-1009876543210", peer: sealedPeer }] } } as MessageEvent);
    firstWorker.onerror?.({} as ErrorEvent);

    const replacement = client.initialize(session);
    const secondWorker = FakeWorker.instances[1];
    expect(secondWorker.postMessage.mock.calls.at(-1)?.[0].session.drawers).toEqual([
      { chatId: "-1001234567890", writable: true, peer }, { chatId: "-1009876543210", writable: false, peer: sealedPeer },
    ]);
    secondWorker.respond();
    await replacement;
    expect(firstWorker.terminate).toHaveBeenCalledOnce();
  });

  it("clears the bootstrap deadline when the worker answers", async () => {
    const client = new WebTransportWorkerClient(1000);
    const request = client.verifyReady();
    const worker = FakeWorker.instances[0];

    worker.respond();
    await expect(request).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);

    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("uses a fresh worker after an unresponsive bootstrap worker is terminated", async () => {
    const client = new WebTransportWorkerClient(1000);
    const firstRequest = client.verifyReady();
    const firstRejection = expect(firstRequest).rejects.toThrow("timed out during verify");

    await vi.advanceTimersByTimeAsync(1000);
    await firstRejection;

    const secondRequest = client.verifyReady();
    expect(FakeWorker.instances).toHaveLength(2);
    FakeWorker.instances[1].respond();

    await expect(secondRequest).resolves.toBeUndefined();
  });
});

describe("Galer Cloud Web transport invalidation publication (M10: comportamiento)", () => {
  let invalidated = 0;
  const onInvalidated = () => { invalidated += 1; };

  beforeEach(() => {
    FakeWorker.instances = [];
    invalidated = 0;
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value); },
      removeItem: (key: string) => { items.delete(key); },
    });
    window.addEventListener("beatgaler:web-session-invalidated", onInvalidated);
  });

  afterEach(() => {
    window.removeEventListener("beatgaler:web-session-invalidated", onInvalidated);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const session = { session_id: "ds-1", drawers: [{ chatId: "-1001234567890", writable: true }], transport_user_id: "4242", temp_auth: { expected_bot_id: "4242", api_id: 1 } } as any;

  it("does not publish an invalidation for a worker that never initialized the data plane", async () => {
    const client = new WebTransportWorkerClient(1000);
    const pending = client.initialize(session);
    const rejection = expect(pending).rejects.toThrow();
    FakeWorker.instances[0].onerror?.({} as ErrorEvent);
    await rejection;
    await client.shutdown();
    expect(invalidated).toBe(0);
  });

  it("publishes exactly one invalidation after an initialized data plane is lost", async () => {
    const client = new WebTransportWorkerClient(1000);
    const pending = client.initialize(session);
    FakeWorker.instances[0].respond();
    await pending;
    expect(invalidated).toBe(0);

    FakeWorker.instances[0].onerror?.({} as ErrorEvent);
    expect(invalidated).toBe(1);
    await client.shutdown();
    expect(invalidated).toBe(1);
  });
});

describe("Galer Cloud Web transport: lecturas del catálogo y clave temporal en el Worker", () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("una lectura sin latidos del Worker se cancela y falla sola; los latidos la mantienen viva; el Worker y las demás peticiones siguen", async () => {
    const { WEB_CATALOG_READ_IDLE_TIMEOUT_MS } = await import("../../src/features/cloud/webTransportWorkerClient");
    const client = new WebTransportWorkerClient(1000);
    const progress: number[] = [];
    const read = client.catalogRead({ chatId: "-1001", messageId: 7, offset: 0, length: 4096 }, "read-1" as never, loaded => progress.push(loaded));
    const worker = FakeWorker.instances[0];
    const failed = expect(read).rejects.toThrow("Galer Cloud read stalled.");

    await vi.advanceTimersByTimeAsync(WEB_CATALOG_READ_IDLE_TIMEOUT_MS - 1000);
    worker.onmessage?.({ data: { requestId: "read-1", event: "read-progress", loadedBytes: 2048 } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(WEB_CATALOG_READ_IDLE_TIMEOUT_MS - 1000); // re-armado por el latido: aún viva
    expect(worker.postMessage.mock.calls.some(call => call[0]?.op === "cancel")).toBe(false);
    expect(progress).toEqual([2048]);

    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ op: "cancel", targetRequestId: "read-1" });
    expect(worker.terminate).not.toHaveBeenCalled();
    // Una respuesta tardía de la lectura cancelada no rompe nada.
    worker.onmessage?.({ data: { requestId: "read-1", ok: true, result: { buffer: new ArrayBuffer(0), totalBytes: 0 } } } as MessageEvent);
  });

  it("el handshake de la clave temporal se pide al Worker; vincular y liberar usan el mismo identificador", async () => {
    const client = new WebTransportWorkerClient(1000);
    const preparing = client.prepareTempAuth(2);
    const worker = FakeWorker.instances[0];
    const prepare = worker.postMessage.mock.calls.at(-1)?.[0];
    expect(prepare).toMatchObject({ op: "temp_auth_prepare", dcId: 2 });
    const metadata = { msgId: { low: 1, high: 0 }, nonce: { low: 2, high: 0 }, tempAuthKeyId: { low: 3, high: 0 }, tempSessionId: { low: 4, high: 0 }, expiresAt: 5000 };
    worker.onmessage?.({ data: { requestId: prepare.requestId, ok: true, result: { handle: prepare.requestId, dcId: 2, metadata } } } as MessageEvent);
    const prepared = await preparing;
    expect(prepared).toMatchObject({ dcId: 2, metadata });

    const binding = { perm_auth_key_id: { low: 9, high: 0 }, encrypted_message: "AA==" };
    const binding$ = prepared.bind(binding as never);
    const bind = worker.postMessage.mock.calls.at(-1)?.[0];
    expect(bind).toMatchObject({ op: "temp_auth_bind", handle: prepare.requestId, binding });
    const bound = { authKey: new Uint8Array(256).fill(1), primaryDcs: { main: { id: 2 } }, sessionState: {} };
    worker.onmessage?.({ data: { requestId: bind.requestId, ok: true, result: bound } } as MessageEvent);
    expect(await binding$).toEqual(bound);

    await prepared.destroy(); await prepared.destroy();
    const releases = worker.postMessage.mock.calls.filter(call => call[0]?.op === "temp_auth_release");
    expect(releases).toHaveLength(1);
    expect(releases[0][0]).toMatchObject({ handle: prepare.requestId });
  });

  it("solo una renovación de credenciales pide el relevo sin cortes (y el de bot, con handover); una inicialización normal no", async () => {
    const client = new WebTransportWorkerClient(1000);
    const session = { session_id: "ds-1", drawers: [{ chatId: "-1001234567890", writable: true }], transport_user_id: "4242", temp_auth: { expected_bot_id: "4242", api_id: 1 } } as any;
    const initial = client.initialize({ ...session, handover: { replaces: "ds-0", session_id: "ds-1", expected_bot_id: "4242", dc_id: 2 } });
    const worker = FakeWorker.instances[0];
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty("renewal");
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty("handover");
    worker.respond(); await initial;
    const renewal = client.replaceCredentials(session);
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ op: "initialize", renewal: true });
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty("handover");
    worker.respond(); await renewal;
    const handover = client.replaceCredentials({ ...session, session_id: "ds-2", handover: { replaces: "ds-1", session_id: "ds-2", expected_bot_id: "4242", dc_id: 2 } });
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ op: "initialize", renewal: true, handover: true, session: { session_id: "ds-2" } });
    worker.respond(); await handover;
  });
});
