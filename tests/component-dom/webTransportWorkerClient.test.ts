import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";
globalThis.__BG_DIAG__ = true; // D11: estas pruebas leen las trazas, apagadas por defecto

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
    const request = this.postMessage.mock.calls.findLast(call => call[0]?.op !== "prefetch_batch_cancel")?.[0] as { requestId?: string } | undefined;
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

  it("passes a verified vault peer to a replacement Worker without repeating discovery", async () => {
    const client = new WebTransportWorkerClient(1000);
    const session = { chat_id: "-1001234567890", transport_user_id: "4242", temp_auth: { expected_bot_id: "4242", api_id: 1 } } as any;
    const initial = client.initialize(session, []);
    const firstWorker = FakeWorker.instances[0];
    expect(firstWorker.postMessage.mock.calls.at(-1)?.[0].session.vault_peer).toBeNull();
    firstWorker.respond();
    await initial;

    const verification = client.verifyReady();
    const peer = { channelId: 1234567890, accessHash: { low: 42, high: 7 } };
    firstWorker.respond(peer);
    await verification;
    firstWorker.onerror?.({} as ErrorEvent);

    const replacement = client.initialize(session, []);
    const secondWorker = FakeWorker.instances[1];
    expect(secondWorker.postMessage.mock.calls.at(-1)?.[0].session.vault_peer).toEqual(peer);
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

  it("reapplies the latest focus after initialize before reporting readiness", async () => {
    const client = new WebTransportWorkerClient(1000);
    const focus = client.focusPlayback(77, 42);
    const worker = FakeWorker.instances[0];
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ op: "playback_focus", messageId: 77, traceIntentId: 42 }));
    worker.respond();
    await focus;

    const initialize = client.initialize({
      chat_id: -100123,
      transport_user_id: "transport-1",
      temp_auth: { expected_bot_id: "77", api_id: 1 },
    } as any, [11, 12]);

    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      op: "initialize",
      startupMessageIds: [11, 12],
    }));
    worker.respond();
    await Promise.resolve();

    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      op: "playback_focus",
      messageId: 77,
      traceIntentId: 42,
    }));
    let settled = false;
    void initialize.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    worker.respond();
    await expect(initialize).resolves.toBeUndefined();
  });

  it("does not let a rejected older focus clear the newer same-message intent", async () => {
    const client = new WebTransportWorkerClient(1000);
    const older = client.focusPlayback(77, 41);
    const worker = FakeWorker.instances[0];
    const olderCommand = worker.postMessage.mock.calls.at(-1)?.[0];
    const current = client.focusPlayback(77, 42);
    const currentCommand = worker.postMessage.mock.calls.at(-1)?.[0];

    worker.onmessage?.({ data: { requestId: olderCommand.requestId, ok: false, error: "old focus failed" } } as MessageEvent);
    await expect(older).rejects.toThrow("old focus failed");
    expect((client as any).playbackCritical).toBe(true);
    expect((client as any).desiredPlaybackIntentId).toBe(42);

    worker.onmessage?.({ data: { requestId: currentCommand.requestId, ok: true } } as MessageEvent);
    await expect(current).resolves.toBeUndefined();
    const stable = client.markPlaybackStable(77, 42);
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({
      op: "playback_stable",
      messageId: 77,
      traceIntentId: 42,
    });
    worker.respond();
    await expect(stable).resolves.toBeUndefined();
  });

  it("correlates a foreground prefix request with its main-thread delivery", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const client = new WebTransportWorkerClient(1000);
      const request = client.prefetch({ messageId: 777, mimeType: "audio/mpeg", offsetBytes: 0, traceIntentId: 42 });
      const worker = FakeWorker.instances[0];
      const command = worker.postMessage.mock.calls[0][0];
      expect(command).toMatchObject({ op: "prefetch", input: { messageId: 777, traceIntentId: 42 } });
      worker.respond({ messageId: 777, totalBytes: 200_000, mimeType: "audio/mpeg", prefix: new ArrayBuffer(65_536), playableSeconds: 0, targetMet: true });
      await request;

      const rows = info.mock.calls
        .map(([value]) => String(value))
        .filter(value => value.startsWith("[play-trace] "))
        .map(value => JSON.parse(value.slice("[play-trace] ".length)))
        .filter(row => row.request_id === command.requestId);
      expect(rows.map(row => row.stage)).toEqual(expect.arrayContaining(["WORKER_PLAYBACK_REQUEST_POSTED", "WORKER_PREFIX_RESPONSE_RECEIVED_MAIN"]));
      for (const row of rows) {
        expect(row.message_id).toBe(777);
        expect(row.intent_id).toBe(42);
        expect(Number.isFinite(row.ts_ms)).toBe(true);
      }
    } finally {
      info.mockRestore();
    }
  });

  it("routes warm-prefix progress and cancels one batch member without cancelling the batch", async () => {
    const client = new WebTransportWorkerClient(1000);
    const onChunk = vi.fn();
    const handle = client.prefetchBatch({ inputs: [
      { messageId: 11, mimeType: "audio/mpeg" },
      { messageId: 12, mimeType: "audio/mpeg" },
    ] }, onChunk);
    const worker = FakeWorker.instances[0];
    const batchRequest = worker.postMessage.mock.calls[0][0];

    worker.onmessage?.({
      data: {
        requestId: batchRequest.requestId,
        event: "prefetch-chunk",
        progress: {
          messageId: 11,
          totalBytes: 200000,
          mimeType: "audio/mpeg",
          offsetBytes: 0,
          chunk: new ArrayBuffer(65536),
          downloadedBytes: 65536,
          playableSeconds: 0.7,
          targetMet: false,
        },
      },
    } as MessageEvent);
    handle.cancelMessage(11);

    expect(onChunk).toHaveBeenCalledWith(expect.objectContaining({ messageId: 11, downloadedBytes: 65536 }));
    expect(worker.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "prefetch_batch_cancel",
      targetRequestId: batchRequest.requestId,
      messageId: 11,
    }));

    worker.onmessage?.({ data: { requestId: batchRequest.requestId, ok: true, result: { results: [] } } } as MessageEvent);
    await expect(handle.completed).resolves.toEqual({ results: [] });
  });

  it("rejects a foreground partial prefix that cannot resume without repeating offset zero", async () => {
    const client = new WebTransportWorkerClient(1000);
    const request = client.prefetch({ messageId: 21, mimeType: "audio/mpeg", offsetBytes: 0 });
    const worker = FakeWorker.instances[0];
    const posted = worker.postMessage.mock.calls[0][0];

    worker.onmessage?.({
      data: {
        requestId: posted.requestId,
        ok: true,
        result: {
          messageId: 21,
          totalBytes: 200000,
          mimeType: "audio/mpeg",
          prefix: new ArrayBuffer(60000),
          playableSeconds: 0,
          targetMet: true,
        },
      },
    } as MessageEvent);

    await expect(request).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
  });

  it("accepts aligned partial prefixes and short EOF prefixes", async () => {
    const client = new WebTransportWorkerClient(1000);
    const aligned = client.prefetch({ messageId: 22, mimeType: "audio/mpeg", offsetBytes: 0 });
    const worker = FakeWorker.instances[0];
    let posted = worker.postMessage.mock.calls.at(-1)?.[0];
    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      ok: true,
      result: {
        messageId: 22,
        totalBytes: 200000,
        mimeType: "audio/mpeg",
        prefix: new ArrayBuffer(65536),
        playableSeconds: 0,
        targetMet: true,
      },
    } } as MessageEvent);
    await expect(aligned).resolves.toMatchObject({ messageId: 22 });

    const eof = client.prefetch({ messageId: 23, mimeType: "audio/mpeg", offsetBytes: 0 });
    posted = worker.postMessage.mock.calls.at(-1)?.[0];
    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      ok: true,
      result: {
        messageId: 23,
        totalBytes: 60000,
        mimeType: "audio/mpeg",
        prefix: new ArrayBuffer(60000),
        playableSeconds: 0,
        targetMet: true,
      },
    } } as MessageEvent);
    await expect(eof).resolves.toMatchObject({ messageId: 23 });
  });

  it("fails only the non-resumable member of a warm batch and never publishes its bytes", async () => {
    const client = new WebTransportWorkerClient(1000);
    const onChunk = vi.fn();
    const onTerminal = vi.fn();
    const handle = client.prefetchBatch({ inputs: [
      { messageId: 31, mimeType: "audio/mpeg" },
      { messageId: 32, mimeType: "audio/mpeg" },
    ] }, onChunk, onTerminal);
    const worker = FakeWorker.instances[0];
    const posted = worker.postMessage.mock.calls[0][0];

    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      event: "prefetch-chunk",
      progress: {
        messageId: 31,
        totalBytes: 200000,
        mimeType: "audio/mpeg",
        offsetBytes: 0,
        chunk: new ArrayBuffer(60000),
        downloadedBytes: 60000,
        playableSeconds: 0,
        targetMet: true,
      },
    } } as MessageEvent);
    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      event: "prefetch-chunk",
      progress: {
        messageId: 32,
        totalBytes: 200000,
        mimeType: "audio/mpeg",
        offsetBytes: 0,
        chunk: new ArrayBuffer(65536),
        downloadedBytes: 65536,
        playableSeconds: 0,
        targetMet: true,
      },
    } } as MessageEvent);
    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      event: "prefetch-terminal",
      terminal: { messageId: 31, status: "READY" },
    } } as MessageEvent);
    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      event: "prefetch-terminal",
      terminal: { messageId: 32, status: "READY" },
    } } as MessageEvent);
    worker.onmessage?.({ data: {
      requestId: posted.requestId,
      ok: true,
      result: {
        results: [
          { ok: true, result: { messageId: 31, totalBytes: 200000, mimeType: "audio/mpeg", prefix: new ArrayBuffer(60000), playableSeconds: 0, targetMet: true } },
          { ok: true, result: { messageId: 32, totalBytes: 200000, mimeType: "audio/mpeg", prefix: new ArrayBuffer(65536), playableSeconds: 0, targetMet: true } },
        ],
      },
    } } as MessageEvent);

    expect(onChunk).toHaveBeenCalledTimes(1);
    expect(onChunk).toHaveBeenCalledWith(expect.objectContaining({ messageId: 32, downloadedBytes: 65536 }));
    expect(onTerminal).toHaveBeenCalledTimes(2);
    expect(onTerminal).toHaveBeenCalledWith(expect.objectContaining({ messageId: 31, status: "FAILED", code: "TRANSFER_FAILED" }));
    expect(onTerminal).toHaveBeenCalledWith(expect.objectContaining({ messageId: 32, status: "READY" }));
    await expect(handle.completed).resolves.toEqual({
      results: [
        expect.objectContaining({ ok: false, messageId: 31, code: "TRANSFER_FAILED" }),
        expect.objectContaining({ ok: true, result: expect.objectContaining({ messageId: 32 }) }),
      ],
    });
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

  const session = { chat_id: "-1001234567890", transport_user_id: "4242", temp_auth: { expected_bot_id: "4242", api_id: 1 } } as any;

  it("does not publish an invalidation for a worker that never initialized the data plane", async () => {
    const client = new WebTransportWorkerClient(1000);
    const pending = client.initialize(session, []);
    const rejection = expect(pending).rejects.toThrow();
    FakeWorker.instances[0].onerror?.({} as ErrorEvent);
    await rejection;
    await client.shutdown();
    expect(invalidated).toBe(0);
  });

  it("publishes exactly one invalidation after an initialized data plane is lost", async () => {
    const client = new WebTransportWorkerClient(1000);
    const pending = client.initialize(session, []);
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
    const read = client.catalogRead({ messageId: 7, offset: 0, length: 4096 }, "read-1" as never, loaded => progress.push(loaded));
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

  it("solo una renovación de credenciales pide el relevo sin cortes; una inicialización normal no", async () => {
    const client = new WebTransportWorkerClient(1000);
    const session = { chat_id: "-1001234567890", transport_user_id: "4242", temp_auth: { expected_bot_id: "4242", api_id: 1 } } as any;
    const initial = client.initialize(session, []);
    const worker = FakeWorker.instances[0];
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty("renewal");
    worker.respond(); await initial;
    const renewal = client.replaceCredentials(session);
    expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ op: "initialize", renewal: true });
    worker.respond(); await renewal;
  });
});
