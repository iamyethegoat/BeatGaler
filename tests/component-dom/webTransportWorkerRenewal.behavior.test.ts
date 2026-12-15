import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Worker real con un cliente MTProto simulado POR INSTANCIA: comprueba la renovación sin cortes de la clave temporal (una lectura en curso
// sobrevive al relevo), el handshake de la clave dentro del Worker, los carriles reservados al audio y el SHA-256 calculado en el Worker.
const harness = vi.hoisted(() => {
  class FakeLong {
    constructor(public low: number, public high: number, public unsigned = false) {}
  }
  class SessionConnection {
    params: any = {};
    _session: any;
    _salts = { currentSalt: new FakeLong(0, 0, false) };
    connect() {}
    reset() {}
  }
  const FILE_BYTES = 1_048_576;
  const byteAt = (position: number) => (position * 31 + 7) & 0xff;
  const content = (start: number, end: number) => {
    const out = new Uint8Array(Math.max(0, end - start));
    for (let index = 0; index < out.length; index += 1) out[index] = byteAt(start + index);
    return out;
  };
  type Call = { client: any; messageId: number; offset: number; end: number; settled: boolean; release(): void; fail(error: Error): void };
  const calls: Call[] = [];
  const clients: any[] = [];
  const state = { hold: false };

  class TelegramClient {
    connection = new SessionConnection();
    destroyed = false;
    constructor(options: any) {
      this.connection.params = { isMainConnection: true, isMainDcConnection: true, dc: { id: 2 }, crypto: options?.crypto };
      this.connection._session = {
        initConnectionCalled: false,
        _sessionId: new FakeLong(1, 2, false),
        _seqNo: 0,
        _lastMessageId: new FakeLong(0, 0, false),
        _timeOffset: 0,
        queuedAcks: [],
        recentOutgoingMsgIds: new Set(),
        recentIncomingMsgIds: new Set(),
        lastSessionCreatedUid: new FakeLong(0, 0, false),
        resetState() {},
      };
      clients.push(this);
    }
    onConnectionState = { add: vi.fn(), remove: vi.fn() };
    onError = { add: vi.fn(), remove: vi.fn() };
    importSession = vi.fn(async () => undefined);
    connect = vi.fn(async () => { this.connection.connect(); });
    startUpdatesLoop = vi.fn(async () => undefined);
    destroy = vi.fn(async () => { this.destroyed = true; });
    getMe = vi.fn(async () => ({ id: 4242, isBot: true }));
    getChat = vi.fn(async () => ({ id: -1001234567890 }));
    resolvePeer = vi.fn(async () => ({ _: "inputPeerChannel", channelId: 1234567890, accessHash: new FakeLong(42, 0) }));
    getMessages = vi.fn(async (_chat: unknown, ids: number[]) => ids.map(id => ({
      id,
      text: "",
      media: { type: "document", mimeType: "audio/mpeg", fileSize: FILE_BYTES, messageId: id },
    })));
    downloadAsIterable = (media: any, options: any) => {
      const owner = this;
      return (async function* () {
        let release!: () => void;
        let fail!: (error: Error) => void;
        const gate = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
        gate.catch(() => {});
        const call: Call = {
          client: owner,
          messageId: Number(media?.messageId),
          offset: Number(options.offset),
          end: Number(options.fileSize),
          settled: false,
          release() { if (!call.settled) { call.settled = true; release(); } },
          fail(error) { if (!call.settled) { call.settled = true; fail(error); } },
        };
        calls.push(call);
        options.abortSignal?.addEventListener("abort", () => call.fail(new DOMException("aborted", "AbortError")), { once: true });
        if (!state.hold) call.release();
        await gate;
        yield content(call.offset, call.end);
      })();
    };
    mt = {
      network: {
        _dcConnections: new Map([[2, { main: { _connections: [this.connection], onUsable: { add: vi.fn() } } }]]),
      },
    };
  }

  return {
    FakeLong,
    SessionConnection,
    TelegramClient,
    FILE_BYTES,
    content,
    calls,
    clients,
    state,
    open: () => calls.filter(call => !call.settled),
    reset() { calls.length = 0; state.hold = false; },
    WebCryptoProvider: class { constructor(public readonly options: unknown) {} },
  };
});

const tempAuth = vi.hoisted(() => ({
  prepareWebTempAuth: vi.fn(),
}));

vi.mock("@mtcute/web", () => ({
  TelegramClient: harness.TelegramClient,
  Long: harness.FakeLong,
  SessionConnection: harness.SessionConnection,
  WebCryptoProvider: harness.WebCryptoProvider,
  MemoryStorage: class {},
  MtPeerNotFoundError: class extends Error {},
  InputMedia: { document: vi.fn() },
}));
vi.mock("../../src/features/cloud/webTempAuth", () => ({ prepareWebTempAuth: tempAuth.prepareWebTempAuth }));

const originalOnMessage = globalThis.onmessage;
const posted: Array<{ message: any; transfer: unknown[] }> = [];
let serial = 0;

function dispatch(data: any): void {
  (globalThis.onmessage as any)?.({ data });
}

function response(requestId: string): any {
  return posted.find(entry => entry.message.requestId === requestId && "ok" in entry.message);
}

async function request(data: any): Promise<any> {
  dispatch(data);
  await vi.waitFor(() => expect(response(data.requestId)).toBeTruthy());
  return response(data.requestId).message;
}

const long = (low: number, high = 0) => ({ low, high, unsigned: false });

function session(sessionLow: number) {
  return {
    chat_id: "-1001234567890",
    transport_user_id: "4242",
    expected_bot_id: "4242",
    temp_api_id: 12345,
    temp_auth_key: new Uint8Array(256).fill(7),
    temp_session_id: long(sessionLow, 789),
    temp_session_state: {
      seqNo: 2,
      lastMessageId: long(333, 444),
      timeOffset: 5,
      serverSalt: long(55, 66),
      queuedAcks: [],
      bindMsgId: long(111, 222),
      lastSessionCreatedUid: long(0, 0),
    },
    temp_primary_dcs: { main: { id: 2 } },
  };
}

async function openFresh(): Promise<any> {
  const id = ++serial;
  expect(await request({ requestId: `init-${id}`, op: "initialize", startupMessageIds: [], session: session(1000 + id) })).toMatchObject({ ok: true });
  expect(await request({ requestId: `me-${id}`, op: "verify_identity" })).toMatchObject({ ok: true });
  expect(await request({ requestId: `peer-${id}`, op: "verify" })).toMatchObject({ ok: true });
  return harness.clients.at(-1);
}

function read(requestId: string, input: Record<string, unknown>): void {
  dispatch({ requestId, op: "catalog_read", input: { messageId: 50, offset: 0, length: 524_288, ...input } });
}

// toEqual sobre medio MiB elemento a elemento tarda segundos.
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

beforeAll(async () => {
  vi.stubGlobal("postMessage", (message: any, transfer?: unknown[]) => posted.push({ message, transfer: transfer ?? [] }));
  await import("../../src/features/cloud/webTransport.worker");
});

beforeEach(() => {
  harness.reset();
  tempAuth.prepareWebTempAuth.mockReset();
});

afterAll(() => {
  globalThis.onmessage = originalOnMessage;
  vi.unstubAllGlobals();
});

describe("Worker: renovación de la clave temporal sin cortes", () => {
  it("una lectura en curso en el cliente vigente termina bien tras la renovación: el relevo no la corta", async () => {
    const previous = await openFresh();
    harness.state.hold = true;
    read("read-survives", { messageId: 51 });
    await vi.waitFor(() => expect(harness.open().filter(call => call.client === previous)).toHaveLength(1));

    const id = ++serial;
    expect(await request({ requestId: `renew-${id}`, op: "initialize", renewal: true, startupMessageIds: [], session: session(2000 + id) }))
      .toMatchObject({ ok: true });
    expect(await request({ requestId: `renew-me-${id}`, op: "verify_identity" })).toMatchObject({ ok: true });
    expect(await request({ requestId: `renew-peer-${id}`, op: "verify" })).toMatchObject({ ok: true });
    const next = harness.clients.at(-1);
    expect(next).not.toBe(previous);
    expect(previous.destroy).not.toHaveBeenCalled(); // se retira con un margen, no en el relevo

    harness.open()[0].release();
    const done = await vi.waitFor(() => { const value = response("read-survives"); expect(value).toBeTruthy(); return value.message; });
    expect(done).toMatchObject({ ok: true, result: { totalBytes: harness.FILE_BYTES } });
    expect(sameBytes(new Uint8Array(done.result.buffer), harness.content(0, 524_288))).toBe(true);

    // Las lecturas nuevas ya van por el cliente nuevo.
    harness.state.hold = false;
    expect(await request({ requestId: "read-after", op: "catalog_read", input: { messageId: 51, offset: 524_288, length: 524_288 } }))
      .toMatchObject({ ok: true });
    expect(harness.calls.at(-1)!.client).toBe(next);
  });

  it("si el cliente vigente muere al vincular la clave nueva, la lectura sigue en el cliente nuevo desde donde iba y el hash es el del objeto entero", async () => {
    const previous = await openFresh();
    const expected = harness.content(0, harness.FILE_BYTES);
    expect(await request({ requestId: "hash-1", op: "catalog_read", input: { messageId: 52, offset: 0, length: 524_288, hash: { session: "h-renew", final: false } } }))
      .toMatchObject({ ok: true });

    // Orden real de una renovación: handshake en el Worker → vínculo → initialize(renewal) → verificación del cliente nuevo.
    tempAuth.prepareWebTempAuth.mockResolvedValue({
      dcId: 2,
      metadata: { msgId: long(1), nonce: long(2), tempAuthKeyId: long(3), tempSessionId: long(4), expiresAt: 5000 },
      bind: vi.fn(async () => ({ authKey: new Uint8Array(256).fill(9), primaryDcs: { main: { id: 2 } }, sessionState: session(1).temp_session_state })),
      destroy: vi.fn(async () => undefined),
    });
    expect(await request({ requestId: "prep-renew", op: "temp_auth_prepare", dcId: 2 })).toMatchObject({ ok: true });

    harness.state.hold = true;
    read("hash-2", { messageId: 52, offset: 524_288, hash: { session: "h-renew", final: true } });
    await vi.waitFor(() => expect(harness.open().filter(call => call.client === previous)).toHaveLength(1));
    expect(await request({ requestId: "bind-renew", op: "temp_auth_bind", handle: "prep-renew", binding: { perm_auth_key_id: long(9), encrypted_message: "AA==" } }))
      .toMatchObject({ ok: true });

    // El vínculo nuevo invalida la clave anterior: la descarga en curso falla en el cliente vigente.
    harness.open()[0].fail(new Error("AUTH_KEY_UNREGISTERED"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(response("hash-2")).toBeUndefined(); // espera al relevo en vez de fallar

    const id = ++serial;
    expect(await request({ requestId: `renew-${id}`, op: "initialize", renewal: true, startupMessageIds: [], session: session(3000 + id) }))
      .toMatchObject({ ok: true });
    harness.state.hold = false;
    expect(await request({ requestId: `renew-me-${id}`, op: "verify_identity" })).toMatchObject({ ok: true });
    expect(await request({ requestId: `renew-peer-${id}`, op: "verify" })).toMatchObject({ ok: true });
    const next = harness.clients.at(-1);

    const done = await vi.waitFor(() => { const value = response("hash-2"); expect(value).toBeTruthy(); return value.message; });
    expect(done).toMatchObject({ ok: true, result: { sha256: sha256(expected) } });
    expect(sameBytes(new Uint8Array(done.result.buffer), expected.subarray(524_288))).toBe(true);
    const retried = harness.calls.filter(call => call.client === next && call.messageId === 52);
    expect(retried.map(call => call.offset)).toEqual([524_288]);
  });

  it("una renovación cuyo cliente nuevo no se verifica deja servir al vigente y no deja esperas colgadas", async () => {
    const previous = await openFresh();
    const id = ++serial;
    expect(await request({ requestId: `renew-${id}`, op: "initialize", renewal: true, startupMessageIds: [], session: session(4000 + id) }))
      .toMatchObject({ ok: true });
    const staged = harness.clients.at(-1);
    staged.getMe.mockResolvedValueOnce({ id: 999, isBot: true });
    expect(await request({ requestId: `renew-me-${id}`, op: "verify_identity" })).toMatchObject({ ok: false, code: "SESSION_INVALID" });

    const started = Date.now();
    expect(await request({ requestId: "read-on-previous", op: "catalog_read", input: { messageId: 53, offset: 0, length: 4096 } }))
      .toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(harness.calls.at(-1)!.client).toBe(previous);
  });
});

describe("Worker: handshake de la clave temporal fuera del hilo de la página", () => {
  function prepared() {
    return {
      dcId: 2,
      metadata: { msgId: long(1), nonce: long(2), tempAuthKeyId: long(3), tempSessionId: long(4), expiresAt: 5000 },
      bind: vi.fn(async () => ({ authKey: new Uint8Array(256).fill(5), primaryDcs: { main: { id: 2 } }, sessionState: session(1).temp_session_state })),
      destroy: vi.fn(async () => undefined),
    };
  }

  it("prepara, vincula y libera la clave en el Worker; la clave vinculada vuelve transferida, sin copia", async () => {
    const auth = prepared();
    tempAuth.prepareWebTempAuth.mockResolvedValue(auth);

    const prep = await request({ requestId: "prep-1", op: "temp_auth_prepare", dcId: 2 });
    expect(tempAuth.prepareWebTempAuth).toHaveBeenCalledExactlyOnceWith(2);
    expect(prep).toMatchObject({ ok: true, result: { handle: "prep-1", dcId: 2, metadata: auth.metadata } });

    const binding = { perm_auth_key_id: long(9), encrypted_message: "AA==" };
    const bound = response((await request({ requestId: "bind-1", op: "temp_auth_bind", handle: "prep-1", binding })).requestId);
    expect(auth.bind).toHaveBeenCalledExactlyOnceWith(binding);
    expect(bound.message.result.authKey).toEqual(new Uint8Array(256).fill(5));
    expect(bound.transfer).toEqual([bound.message.result.authKey.buffer]);

    await request({ requestId: "release-1", op: "temp_auth_release", handle: "prep-1" });
    expect(auth.destroy).toHaveBeenCalledOnce();
    expect(await request({ requestId: "bind-again", op: "temp_auth_bind", handle: "prep-1", binding }))
      .toMatchObject({ ok: false, code: "SESSION_INVALID" });
  });

  it("rechaza un DC fuera de rango sin abrir nada y destruye la clave liberada a mitad del handshake", async () => {
    expect(await request({ requestId: "prep-bad", op: "temp_auth_prepare", dcId: 9 })).toMatchObject({ ok: false, code: "SESSION_INVALID" });
    expect(tempAuth.prepareWebTempAuth).not.toHaveBeenCalled();

    const auth = prepared();
    let finish!: () => void;
    tempAuth.prepareWebTempAuth.mockReturnValue(new Promise(resolve => { finish = () => resolve(auth); }));
    dispatch({ requestId: "prep-slow", op: "temp_auth_prepare", dcId: 2 });
    await request({ requestId: "release-slow", op: "temp_auth_release", handle: "prep-slow" });
    finish();
    await vi.waitFor(() => expect(response("prep-slow")?.message).toMatchObject({ ok: false, code: "CANCELLED" }));
    expect(auth.destroy).toHaveBeenCalledOnce();
  });
});

describe("Worker: carriles de datos y prioridad del audio", () => {
  it("las lecturas de fondo nunca ocupan los carriles reservados: el audio empieza aunque haya fondo en cola", async () => {
    await openFresh();
    harness.state.hold = true;
    for (let index = 0; index < 8; index += 1) read(`bg-${index}`, { messageId: 100 + index, length: 4096 });
    await vi.waitFor(() => expect(harness.open()).toHaveLength(5)); // 7 carriles − 2 reservados al audio
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.open()).toHaveLength(5);

    read("audio-1", { messageId: 200, length: 4096, priority: "audio" });
    read("audio-2", { messageId: 201, length: 4096, priority: "audio" });
    await vi.waitFor(() => expect(harness.open().map(call => call.messageId)).toEqual(expect.arrayContaining([200, 201])));
    expect(harness.open()).toHaveLength(7);

    // Al liberarse un carril, el audio que espera pasa antes que el fondo que llegó antes.
    read("audio-3", { messageId: 202, length: 4096, priority: "audio" });
    await new Promise(resolve => setTimeout(resolve, 20));
    harness.open().find(call => call.messageId === 100)!.release();
    await vi.waitFor(() => expect(harness.open().map(call => call.messageId)).toContain(202));
    expect(harness.open().map(call => call.messageId)).not.toContain(105);

    harness.state.hold = false;
    for (;;) {
      const pending = harness.open();
      if (pending.length === 0 && ["bg-5", "bg-6", "bg-7"].every(id => response(id))) break;
      for (const call of pending) call.release();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    for (const id of ["bg-0", "bg-1", "bg-2", "bg-3", "bg-4", "bg-5", "bg-6", "bg-7", "audio-1", "audio-2", "audio-3"]) {
      expect(response(id)?.message).toMatchObject({ ok: true });
    }
  });
});

describe("Worker: SHA-256 de las lecturas del catálogo", () => {
  it("encadena el hash entre rangos, transfiere el búfer y no da hash si un rango no continúa donde acabó el anterior", async () => {
    await openFresh();
    const expected = harness.content(0, harness.FILE_BYTES);
    const first = await request({ requestId: "h-1", op: "catalog_read", input: { messageId: 60, offset: 0, length: 524_288, hash: { session: "s1", final: false } } });
    expect(first.result.sha256).toBeUndefined();
    expect(response("h-1").transfer).toEqual([first.result.buffer]);
    const last = await request({ requestId: "h-2", op: "catalog_read", input: { messageId: 60, offset: 524_288, length: 524_288, hash: { session: "s1", final: true } } });
    expect(last.result.sha256).toBe(sha256(expected));

    // Hueco (no empieza donde terminó el anterior): sin digest; quien llama lo calcula aparte o no da el objeto por íntegro.
    await request({ requestId: "g-1", op: "catalog_read", input: { messageId: 61, offset: 0, length: 4096, hash: { session: "s2", final: false } } });
    const gap = await request({ requestId: "g-2", op: "catalog_read", input: { messageId: 61, offset: 8192, length: 4096, hash: { session: "s2", final: true } } });
    expect(gap).toMatchObject({ ok: true });
    expect(gap.result.sha256).toBeUndefined();
  });
});
