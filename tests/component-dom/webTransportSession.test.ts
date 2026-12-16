// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/webClientId", () => ({
  getWebClientId: () => "beatgaler-web-browser-test",
}));

vi.mock("../../src/features/auth/webSession", () => ({
  getBeatGalerAuthToken: () => "test-token",
  getResolvedCloudApiBase: () => "https://cloud.test",
}));

import { bindWebTransportSession, catalogDirectControlRequest, webTransportRequestBody, type WebTransportSessionPublic } from "../../src/features/cloud/webTransportSession";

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
