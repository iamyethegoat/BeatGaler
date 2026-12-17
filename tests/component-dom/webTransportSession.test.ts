// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/webClientId", () => ({
  getWebClientId: () => "beatgaler-web-browser-test",
}));

vi.mock("../../src/features/auth/webSession", () => ({
  getBeatGalerAuthToken: () => "test-token",
  getResolvedCloudApiBase: () => "https://cloud.test",
}));

import { createCatalogControlApi } from "../../src/features/library/catalog/catalogDirectPort";
import { WEB_CSRF_SESSION_KEY } from "../../src/features/auth/webSessionBootstrap";
import { bindWebTransportSession, catalogDirectControlRequest, isSessionLeaseInvalid, renewWebTransportSession, webTransportRequestBody, type WebTransportSession, type WebTransportSessionPublic } from "../../src/features/cloud/webTransportSession";

describe("Web transport control-plane identity", () => {
  it("attaches the authorized browser installation id to every request body", () => {
    expect(webTransportRequestBody({ sessionId: "session-1", generation: 2 })).toEqual({
      sessionId: "session-1",
      generation: 2,
      beatgalerUserId: "beatgaler-web-browser-test",
    });
  });

  it("does not allow a caller to override the browser installation id", () => {
    expect(webTransportRequestBody({ beatgalerUserId: "foreign-installation" })).toEqual({
      beatgalerUserId: "beatgaler-web-browser-test",
    });
  });
});

describe("Web transport control-plane liveness (M10: comportamiento)", () => {
  it("aborts a control request that never answers so singleflight callers can settle", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }));
    try {
      const request = catalogDirectControlRequest("/catalog/v1/direct/session", {});
      const rejection = expect(request).rejects.toThrow("Galer Cloud transport control request timed out.");
      await vi.advanceTimersByTimeAsync(69_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await rejection;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("Soltar el arriendo al salir de la página", () => {
  it("el stop del catálogo va con keepalive y con la sesión del dueño (bearer, cookie y CSRF); el resto de peticiones de control, sin keepalive", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ released: true })); }));
    sessionStorage.setItem(WEB_CSRF_SESSION_KEY, "csrf-1");
    try {
      await createCatalogControlApi({ prepareTempAuth: async () => { throw new Error("unused"); } }).stop("ds-1");
      await catalogDirectControlRequest("/catalog/v1/direct/session", {});
      expect(calls.map(c => [c.url, c.init.keepalive])).toEqual([["https://cloud.test/catalog/v1/direct/session/stop", true], ["https://cloud.test/catalog/v1/direct/session", undefined]]);
      expect(JSON.parse(String(calls[0].init.body))).toEqual({ sessionId: "ds-1", beatgalerUserId: "beatgaler-web-browser-test" });
      expect(calls[0].init).toMatchObject({ method: "POST", credentials: "include", headers: { Authorization: "Bearer test-token", "X-BeatGaler-CSRF": "csrf-1" } });
    } finally { sessionStorage.removeItem(WEB_CSRF_SESSION_KEY); vi.unstubAllGlobals(); }
  });
});

describe("Web transport permanent-credential guard (X28: comportamiento)", () => {
  const lease = {
    mode: "galer-direct-temp-mtproto", session_id: "lease-1", transport_id: "bot-1", generation: 4,
    drawers: [{ chatId: "-1001234567890", writable: true }],
    temp_auth: { version: 1, dc_id: 2, api_id: 1, expected_bot_id: "1", expires_at: null, binding: null },
  } as unknown as WebTransportSessionPublic;
  const options = () => ({
    startPath: "/catalog/v1/direct/session",
    prepareTempAuth: vi.fn(async () => ({
      dcId: 2,
      metadata: { expiresAt: 5000, tempSessionId: { low: 1, high: 0, unsigned: false } },
      bind: vi.fn(async () => { throw new Error("must not bind"); }),
      destroy: vi.fn(async () => undefined),
    }) as never),
  });

  for (const key of ["telegram_api_hash", "api_hash", "bot_token", "telegram_api_id", "credential_envelope"]) {
    it(`refuses a session response carrying "${key}"`, async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        JSON.stringify({ ...lease, temp_auth: { ...lease.temp_auth, expires_at: 5000, binding: {} }, nested: { [key]: "secret" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )));
      try {
        await expect(bindWebTransportSession(lease, options())).rejects.toThrow("Galer Cloud refused an unsafe transport credential response.");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it(`refuses a reserved lease carrying "${key}" before any handshake`, async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const opts = options();
      try {
        await expect(bindWebTransportSession({ ...lease, nested: { [key]: "secret" } } as never, opts))
          .rejects.toThrow("Galer Cloud refused an unsafe transport credential response.");
        expect(opts.prepareTempAuth).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  }
});

describe("Web transport lease shared between tabs (comportamiento)", () => {
  const lease = {
    mode: "galer-direct-temp-mtproto", session_id: "lease-1", transport_id: "bot-1", generation: 4,
    drawers: [{ chatId: "-1001234567890", writable: true }],
    temp_auth: { version: 1, dc_id: 2, api_id: 1, expected_bot_id: "1", expires_at: null, binding: null },
  } as unknown as WebTransportSessionPublic;
  const options = () => ({
    startPath: "/catalog/v1/direct/session",
    prepareTempAuth: vi.fn(async () => ({
      dcId: 2,
      metadata: { expiresAt: 5000, tempSessionId: { low: 1, high: 0, unsigned: false } },
      bind: vi.fn(async () => { throw new Error("must not bind"); }),
      destroy: vi.fn(async () => undefined),
    }) as never),
  });
  const conflict = () => new Response(JSON.stringify({ error: "lease already bound", code: "SESSION_LEASE_INVALID" }), { status: 409, headers: { "content-type": "application/json" } });
  const bodies = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

  it("a first bind goes without rebind and a lease conflict surfaces as SESSION_LEASE_INVALID", async () => {
    const fetchMock = vi.fn(async () => conflict());
    vi.stubGlobal("fetch", fetchMock);
    try {
      const error = await bindWebTransportSession(lease, options()).catch(e => e);
      expect(isSessionLeaseInvalid(error)).toBe(true);
      expect(error).toMatchObject({ status: 409, code: "SESSION_LEASE_INVALID" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(bodies(fetchMock)[0]).toMatchObject({ sessionId: "lease-1" });
      expect(bodies(fetchMock)[0]).not.toHaveProperty("rebind");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a renewal of the tab's own lease binds with rebind", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(lease), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(conflict());
    vi.stubGlobal("fetch", fetchMock);
    try {
      const error = await renewWebTransportSession(lease as unknown as WebTransportSession, options()).catch(e => e);
      expect(isSessionLeaseInvalid(error)).toBe(true);
      expect(bodies(fetchMock)[0]).not.toHaveProperty("rebind");
      expect(bodies(fetchMock)[1]).toMatchObject({ sessionId: "lease-1", rebind: true });
      expect(isSessionLeaseInvalid(new Error("other"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
