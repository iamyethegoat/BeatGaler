// @vitest-environment jsdom
// Ola 3 (W2): transporte del visitante de un enlace contra un doble del servidor `/share/v1` (§3.3) y un doble del Worker de datos.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShareApi, ShareApiError } from "../../src/share/shareApi";
import { createShareTransport, type ShareTransportRuntime } from "../../src/share/shareTransport";
import type { WebTransportSessionPublic } from "../../src/features/cloud/webTransportSession";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUv";
const VISITOR = "v".repeat(43);
const API = "/beatgaler-api/share/v1";
const long = (low: number) => ({ low, high: 0, unsigned: false });
const sessionState = { seqNo: 1, lastMessageId: long(1), timeOffset: 0, serverSalt: long(2), queuedAcks: [], bindMsgId: long(3), lastSessionCreatedUid: long(4) };

let clock = 1_700_000_000_000;
const nowS = () => Math.floor(clock / 1000);

function lease(sessionId: string, botId = "501", overrides: Partial<WebTransportSessionPublic> = {}): WebTransportSessionPublic {
  return {
    mode: "galer-direct-temp-mtproto", session_id: sessionId, user_id: "vs-0123", transport_id: `tb-${botId}`, transport_user_id: botId,
    generation: 1, credential_version: 1, heartbeat_interval_ms: 60_000, heartbeat_timeout_ms: 300_000, token_rotation_enabled: false,
    lease_state: "RESERVED", temp_auth_required: true, drawers: [{ chatId: "-1001234567890", writable: false }],
    temp_auth: { version: 1, dc_id: 2, api_id: 12345, expected_bot_id: botId, expires_at: null, binding: null },
    ...overrides,
  };
}

/** Doble del servidor `/share/v1`: reserva, vínculo, comprobación de la renovación, cierre e informe de FLOOD. */
function shareServer() {
  const leases = new Map<string, WebTransportSessionPublic>();
  const server = {
    calls: [] as Array<{ url: string; init: RequestInit; path: string; body: Record<string, any> }>,
    reserve: [] as Array<WebTransportSessionPublic | Response>,
    /** Respuesta de la comprobación `{sessionId}` (por defecto, el mismo arriendo). */
    check: null as ((sessionId: string) => WebTransportSessionPublic) | null,
    /** Arriendo reservado por `open` (no pasa por `/session`). */
    offer: (reserved: WebTransportSessionPublic) => { leases.set(reserved.session_id, reserved); return reserved; },
    paths: () => server.calls.map(call => call.path),
    bodies: (path: string) => server.calls.filter(call => call.path === path).map(call => call.body),
    fetch: vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url).slice(API.length);
      const body = JSON.parse(String(init?.body));
      server.calls.push({ url: String(url), init: init!, path, body });
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (path === "/session") {
        if (!body.sessionId) {
          const next = server.reserve.shift();
          if (!next) throw new Error("unexpected reserve");
          if (next instanceof Response) return next;
          leases.set(next.session_id, next);
          return json(next);
        }
        const known = leases.get(body.sessionId)!;
        if (body.tempAuthMetadata) {
          return json({ ...known, handover: null, lease_state: "ACTIVE", temp_auth: { ...known.temp_auth, expires_at: body.tempAuthMetadata.expiresAt, binding: { perm_auth_key_id: long(9), encrypted_message: "AA==" } } });
        }
        const checked = server.check?.(body.sessionId) ?? known;
        leases.set(checked.session_id, checked);
        return json(checked);
      }
      if (path === "/session/stop") return json({ released: true });
      if (path === "/session/report") return json({ accepted: true });
      return json({ error: "Not found", code: "NOT_FOUND", detail: {} }, 404);
    }),
  };
  return server;
}

function runtimeDouble(keyTtlS = 900) {
  const runtime = {
    onFlood: null,
    initialize: vi.fn(async (_session: any) => {}),
    replaceCredentials: vi.fn(async (_session: any) => {}),
    verifyIdentity: vi.fn(async () => {}),
    verifyReady: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    abortImmediately: vi.fn(),
    prepareTempAuth: vi.fn(async (dcId: number) => ({
      dcId, metadata: { msgId: long(1), nonce: long(2), tempAuthKeyId: long(3), tempSessionId: long(4), expiresAt: nowS() + keyTtlS } as never,
      bind: vi.fn(async () => ({ authKey: new Uint8Array(256), primaryDcs: { main: { id: 2 } }, sessionState })),
      destroy: vi.fn(async () => {}),
    })),
    catalogRead: vi.fn(async (_input: any, _requestId?: string) => ({ buffer: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer, totalBytes: 3 })),
    cancelCatalogRead: vi.fn(),
  };
  return runtime as typeof runtime & ShareTransportRuntime;
}

function setup({ active = () => true, keyTtlS = 900 }: { active?: () => boolean; keyTtlS?: number } = {}) {
  const server = shareServer();
  const runtime = runtimeDouble(keyTtlS);
  const api = createShareApi({ token: TOKEN, visitor: VISITOR, fetchImpl: server.fetch as typeof fetch });
  const onBusy = vi.fn();
  const transport = createShareTransport({ api, runtime, active, onBusy, now: () => clock });
  return { server, runtime, transport, onBusy };
}

const flushAsync = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
let ownerFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clock = 1_700_000_000_000;
  ownerFetch = vi.fn(async () => { throw new Error("the visitor never uses the global fetch"); });
  vi.stubGlobal("fetch", ownerFetch);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("share transport (Ola 3 W2)", () => {
  it("(1) talks only to /share/v1 with its own header: no Authorization, no CSRF, no cookies, no browser id", async () => {
    const { server, runtime, transport } = setup();
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();
    runtime.onFlood!({ sessionId: "ds-a", botId: "501", retryAfterMs: 12_000 });
    await vi.waitFor(() => expect(server.paths()).toEqual(["/session", "/session/report", "/session"]));
    await transport.close();

    expect(server.paths()).toEqual(["/session", "/session/report", "/session", "/session/stop"]);
    for (const { url, init, body } of server.calls) {
      expect(url.startsWith(`${API}/`)).toBe(true);
      expect(init.headers).toEqual({ "Content-Type": "application/json", "X-BeatGaler-Share": "1" });
      expect(init.credentials).toBe("omit");
      expect(body.visitor).toBe(VISITOR);
      expect(body).not.toHaveProperty("beatgalerUserId");
      expect(body).not.toHaveProperty("browserClientId");
    }
    expect(server.bodies("/session/stop")).toEqual([{ sessionId: "ds-a", visitor: VISITOR }]);
    expect(ownerFetch).not.toHaveBeenCalled();
  });

  it("(2) binds the lease reserved by open: temp key first, then the bind without rebind, then the Worker", async () => {
    const { server, runtime, transport } = setup();
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();

    expect(runtime.prepareTempAuth).toHaveBeenCalledExactlyOnceWith(2);
    expect(server.bodies("/session")).toEqual([{
      token: TOKEN, visitor: VISITOR, sessionId: "ds-a",
      tempAuthMetadata: { msgId: long(1), nonce: long(2), tempAuthKeyId: long(3), tempSessionId: long(4), expiresAt: nowS() + 900 },
    }]);
    expect(runtime.initialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ session_id: "ds-a", transport_id: "tb-501", temp_auth_key: expect.any(Uint8Array) }));
    expect(runtime.verifyIdentity).toHaveBeenCalledOnce();
    await transport.close();
  });

  it("(2) accepts a lease change on renewal only as a handover that replaces this lease", async () => {
    const { server, runtime, transport } = setup();
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();

    // Otro arriendo sin `handover` (o que sustituye a otro): se rechaza y la sesión sigue en el mismo bot.
    server.check = () => lease("ds-x", "777", { handover: { replaces: "ds-other", session_id: "ds-x", expected_bot_id: "777", dc_id: 2 } });
    runtime.onFlood!({ sessionId: "ds-a", botId: "501", retryAfterMs: 12_000 });
    await vi.waitFor(() => expect(server.paths().filter(path => path === "/session")).toHaveLength(2));
    await flushAsync();
    expect(runtime.replaceCredentials).not.toHaveBeenCalled();
    expect(runtime.prepareTempAuth).toHaveBeenCalledTimes(1);

    // Relevo que sustituye a este arriendo: clave nueva vinculada al arriendo nuevo (con rebind) y relevo sin cortes en el Worker.
    await transport.close();
    const second = setup();
    second.transport.adopt({ session: second.server.offer(lease("ds-a")) });
    await second.transport.ready();
    second.server.check = () => lease("ds-b", "502", { handover: { replaces: "ds-a", session_id: "ds-b", expected_bot_id: "502", dc_id: 2 } });
    second.runtime.onFlood!({ sessionId: "ds-a", botId: "501", retryAfterMs: 12_000 });
    await vi.waitFor(() => expect(second.runtime.replaceCredentials).toHaveBeenCalledOnce());
    expect(second.server.bodies("/session").at(-1)).toMatchObject({ sessionId: "ds-b", rebind: true, tempAuthMetadata: expect.any(Object) });
    expect(second.runtime.replaceCredentials).toHaveBeenCalledWith(expect.objectContaining({
      session_id: "ds-b", transport_id: "tb-502", handover: expect.objectContaining({ replaces: "ds-a" }),
    }));
    await second.transport.close();
  });

  it("(4) a FLOOD over 5 s is reported once per lease, before the renewal check; other leases are ignored", async () => {
    const { server, runtime, transport } = setup();
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();

    runtime.onFlood!({ sessionId: "ds-old", botId: "500", retryAfterMs: 9_000 });
    runtime.onFlood!({ sessionId: "ds-a", botId: "501", retryAfterMs: 12_000 });
    runtime.onFlood!({ sessionId: "ds-a", botId: "501", retryAfterMs: 15_000 });
    await vi.waitFor(() => expect(server.paths()).toEqual(["/session", "/session/report", "/session"]));
    expect(server.bodies("/session/report")).toEqual([{ token: TOKEN, visitor: VISITOR, sessionId: "ds-a", code: "FLOOD_WAIT", retryAfterMs: 12_000 }]);
    expect(server.bodies("/session").at(-1)).toEqual({ token: TOKEN, visitor: VISITOR, sessionId: "ds-a" });
    await transport.close();
  });

  it("renews the key only while the tab is visible or playing; a lapsed session is replaced on the next read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let active = false;
    // Clave de 100 s: con 120 s de antelación, ya toca renovarla en la primera comprobación.
    const { server, runtime, transport } = setup({ active: () => active, keyTtlS: 100 });
    server.reserve.push(lease("ds-c", "503"));
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.paths()).toEqual(["/session"]); // oculta y en silencio: no se renueva

    // La clave caducó: la lectura suelta el arriendo viejo y abre otro.
    clock += 100_000;
    active = true;
    await expect(transport.read({ chatId: "-1001234567890" } as never)).resolves.toMatchObject({ totalBytes: 3 });
    expect(server.paths()).toEqual(["/session", "/session/stop", "/session", "/session"]);
    expect(server.bodies("/session/stop")).toEqual([{ sessionId: "ds-a", visitor: VISITOR }]);
    expect(server.bodies("/session").slice(1)).toEqual([
      { token: TOKEN, visitor: VISITOR },
      expect.objectContaining({ sessionId: "ds-c", tempAuthMetadata: expect.any(Object) }),
    ]);

    // Visible y a punto de caducar: la comprobación del temporizador renueva la clave del mismo arriendo.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(runtime.replaceCredentials).toHaveBeenCalledWith(expect.objectContaining({ session_id: "ds-c" })));
    expect(server.bodies("/session").slice(3)).toEqual([
      { token: TOKEN, visitor: VISITOR, sessionId: "ds-c" },
      expect.objectContaining({ sessionId: "ds-c", rebind: true }),
    ]);
    await transport.close();
  });

  it("coming back to the tab replaces a lapsed session before the next tap", async () => {
    const { server, transport } = setup({ active: () => false });
    server.reserve.push(lease("ds-c", "503"));
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();

    clock += 900_000;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(server.paths()).toEqual(["/session", "/session/stop", "/session", "/session"]));
    expect(server.bodies("/session/stop")).toEqual([{ sessionId: "ds-a", visitor: VISITOR }]);
    expect(server.bodies("/session").at(-1)).toMatchObject({ sessionId: "ds-c", tempAuthMetadata: expect.any(Object) });
    await transport.close();
  });

  // A phone that moves to another app says nothing if it is then closed: without this its place would stay taken for ten minutes.
  it("a hidden tab with nothing playing or downloading gives its place back, and coming back opens another before the next tap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let playing = true;
    const see = (value: "visible" | "hidden") => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const { server, runtime, transport } = setup({ active: () => document.visibilityState === "visible" || playing });
    server.reserve.push(lease("ds-c", "503"));
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();
    try {
      see("hidden");
      expect(server.paths()).toEqual(["/session"]); // the beat goes on in the background
      see("visible");
      playing = false;
      // A download in two parts: neither is cut, and only after the last one is the place given back.
      let part!: () => void;
      runtime.catalogRead.mockImplementation(() => new Promise(resolve => { part = () => resolve({ buffer: new ArrayBuffer(3), totalBytes: 3 }); }));
      const readPart = () => { const done = transport.read({ chatId: "-1001234567890" } as never); return vi.waitFor(() => expect(part).toBeDefined()).then(() => ({ done })); };
      const first = await readPart();
      see("hidden");
      expect(server.bodies("/session/stop")).toEqual([]);
      part(); await first.done; part = undefined as never;
      await vi.advanceTimersByTimeAsync(1_000);
      const second = await readPart();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(server.bodies("/session/stop")).toEqual([]);
      part(); await second.done;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.bodies("/session/stop")).toEqual([{ sessionId: "ds-a", visitor: VISITOR }]);

      see("visible");
      await vi.waitFor(() => expect(server.bodies("/session").at(-1)).toMatchObject({ sessionId: "ds-c", tempAuthMetadata: expect.any(Object) }));
      see("hidden");
      expect(server.bodies("/session/stop").at(-1)).toEqual({ sessionId: "ds-c", visitor: VISITOR }); // quiet: at once
    } finally { see("visible"); await transport.close(); }
  });

  it("waits while the server is busy and tries again by itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { server, transport, onBusy } = setup();
    server.reserve.push(
      new Response(JSON.stringify({ error: "busy", code: "SHARE_BUSY", detail: { reason: "DOOR_CAP" } }), { status: 503, headers: { "Retry-After": "4" } }),
      lease("ds-b"),
    );
    transport.adopt({ session: null, sessionRetryAfterMs: 2_000 });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(server.calls).toEqual([]);
    expect(onBusy).toHaveBeenCalledWith(2_000);

    clock += 2_000;
    await vi.advanceTimersByTimeAsync(200);
    expect(server.paths()).toEqual(["/session"]);
    expect(onBusy).toHaveBeenLastCalledWith(4_000);

    clock += 4_000;
    await vi.advanceTimersByTimeAsync(4_000);
    await transport.ready();
    expect(server.paths()).toEqual(["/session", "/session", "/session"]);
    expect(server.bodies("/session").at(-1)).toMatchObject({ sessionId: "ds-b" });
    await transport.close();
  });

  it("leaving the page releases the visitor's lease with keepalive, also while the first bind is still in flight", async () => {
    const leavePage = () => window.dispatchEvent(new Event("pagehide"));
    const open = setup();
    open.transport.adopt({ session: open.server.offer(lease("ds-a")) });
    await open.transport.ready();
    leavePage();
    expect(open.server.bodies("/session/stop")).toEqual([{ sessionId: "ds-a", visitor: VISITOR }]);
    expect(open.server.calls.at(-1)!.init.keepalive).toBe(true);
    expect(open.runtime.abortImmediately).toHaveBeenCalledTimes(1);
    await open.transport.close();

    // Reload before the bind answered: the server may already hold the lease as ACTIVE, and a visitor only gets two.
    const early = setup();
    early.runtime.prepareTempAuth.mockImplementationOnce(() => new Promise(() => {}));
    early.transport.adopt({ session: early.server.offer(lease("ds-b")) });
    await flushAsync();
    expect(early.server.calls).toEqual([]);
    leavePage();
    expect(early.server.bodies("/session/stop")).toEqual([{ sessionId: "ds-b", visitor: VISITOR }]);
    expect(early.server.calls.at(-1)!.init.keepalive).toBe(true);
    await early.transport.close();
  });

  it("repeats a read on a new session when the Worker lost it, and never repeats a permanent failure", async () => {
    const { server, runtime, transport } = setup();
    server.reserve.push(lease("ds-c", "503"));
    transport.adopt({ session: server.offer(lease("ds-a")) });
    await transport.ready();

    runtime.catalogRead.mockRejectedValueOnce(Object.assign(new Error("not initialized"), { code: "SESSION_INVALID" }));
    await expect(transport.read({ chatId: "-1001234567890" } as never)).resolves.toMatchObject({ totalBytes: 3 });
    expect(runtime.catalogRead).toHaveBeenCalledTimes(2);
    expect(server.bodies("/session/stop")).toEqual([{ sessionId: "ds-a", visitor: VISITOR }]);
    expect(runtime.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ session_id: "ds-c" }));

    runtime.catalogRead.mockRejectedValueOnce(Object.assign(new Error("bad bytes"), { code: "DECRYPT_FAILED" }));
    await expect(transport.read({ chatId: "-1001234567890" } as never)).rejects.toMatchObject({ code: "DECRYPT_FAILED" });
    expect(runtime.catalogRead).toHaveBeenCalledTimes(3);
    await transport.close();
  });

  it("a revoked link is not retried", async () => {
    const { server, transport } = setup();
    server.reserve.push(new Response(JSON.stringify({ error: "Not found", code: "NOT_FOUND", detail: {} }), { status: 404 }));
    await expect(transport.ready()).rejects.toBeInstanceOf(ShareApiError);
    expect(server.paths()).toEqual(["/session"]);
    await transport.close();
  });
});
