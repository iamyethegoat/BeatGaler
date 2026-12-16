import { describe, expect, it, vi } from "vitest";
import {
  WebTransportController,
  type WebTransportControlApi,
  type WebTransportRuntime,
} from "../../src/features/cloud/webTransportController";
import type {
  WebTransportSession,
  WebTransportSessionPublic,
} from "../../src/features/cloud/webTransportSession";

function bootstrap(version = 1): WebTransportSessionPublic {
  return {
    mode: "galer-direct-temp-mtproto",
    session_id: "web-session",
    transport_id: "transport-1",
    transport_user_id: "101",
    transport_username: "transport_1_bot",
    drawers: [{ chatId: "-100123", writable: true }],
    generation: 7,
    credential_version: version,
    heartbeat_interval_ms: 60_000,
    heartbeat_timeout_ms: 300_000,
    token_rotation_enabled: false,
    temp_auth_required: true,
    temp_auth: {
      version: 1,
      dc_id: 2,
      api_id: 12345,
      expected_bot_id: "101",
      expires_at: null,
      binding: null,
    },
  };
}

function session(version = 1): WebTransportSession {
  return {
    ...bootstrap(version),
    temp_auth_required: false,
    temp_auth: {
      version: 1,
      dc_id: 2,
      api_id: 12345,
      expected_bot_id: "101",
      expires_at: 2_000_000_000,
      binding: {
        perm_auth_key_id: { low: version, high: 0, unsigned: true },
        encrypted_message: `binding-${version}`,
      },
    },
    temp_auth_key: new Uint8Array(256).fill(version),
    temp_session_id: { low: version, high: 0, unsigned: true },
    temp_session_state: {} as WebTransportSession["temp_session_state"],
    temp_primary_dcs: { main: { id: 2 } },
  };
}

function harness() {
  const runtime: WebTransportRuntime = {
    initialize: vi.fn(async () => {}),
    replaceCredentials: vi.fn(async () => {}),
    verifyIdentity: vi.fn(async () => {}),
    verifyReady: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
  const api: WebTransportControlApi = {
    reserve: vi.fn(async () => bootstrap()),
    bind: vi.fn(async () => session()),
    renew: vi.fn(async () => null),
    stop: vi.fn(async () => {}),
  };
  return { runtime, api, controller: new WebTransportController(runtime, api) };
}

describe("Galer Cloud Web transport lifecycle", () => {
  it("binds before starting the Worker and verifies only after the Worker is initialized", async () => {
    const { controller, runtime, api } = harness();
    let finishBind!: () => void;
    let finishInitialize!: () => void;
    const bindWaiting = new Promise<void>(resolve => { finishBind = resolve; });
    const initializeWaiting = new Promise<void>(resolve => { finishInitialize = resolve; });
    vi.mocked(api.bind).mockImplementationOnce(async () => {
      await bindWaiting;
      return session();
    });
    vi.mocked(runtime.initialize).mockReturnValueOnce(initializeWaiting);

    const first = controller.connect();
    const second = controller.connect();

    await vi.waitFor(() => expect(api.bind).toHaveBeenCalledOnce());
    expect(api.reserve).toHaveBeenCalledOnce();
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(runtime.verifyIdentity).not.toHaveBeenCalled();
    expect(runtime.verifyReady).not.toHaveBeenCalled();
    expect(vi.mocked(api.reserve).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.bind).mock.invocationCallOrder[0]);

    finishBind();
    await vi.waitFor(() => expect(runtime.initialize).toHaveBeenCalledOnce());
    expect(runtime.verifyIdentity).not.toHaveBeenCalled();
    expect(runtime.verifyReady).not.toHaveBeenCalled();
    expect(controller.currentSession).toBeNull();

    finishInitialize();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(controller.currentSession).toBe(a);
    expect(runtime.initialize).toHaveBeenCalledOnce();
    expect(runtime.verifyIdentity).toHaveBeenCalledOnce();
    expect(runtime.verifyReady).toHaveBeenCalledOnce();
    expect(vi.mocked(runtime.initialize).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(runtime.verifyIdentity).mock.invocationCallOrder[0]);
    expect(vi.mocked(runtime.initialize).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(runtime.verifyReady).mock.invocationCallOrder[0]);
    await controller.disconnect();
  });

  it("singleflights concurrent session startup and begins background verification once", async () => {
    const { controller, runtime, api } = harness();
    const [first, second] = await Promise.all([controller.connect(), controller.connect()]);

    expect(first).toBe(second);
    expect(api.reserve).toHaveBeenCalledOnce();
    expect(api.reserve).toHaveBeenCalledWith();
    expect(api.bind).toHaveBeenCalledOnce();
    expect(vi.mocked(runtime.initialize).mock.calls[0][0]).toBe(first);
    expect(runtime.verifyIdentity).toHaveBeenCalledWith(first);
    expect(runtime.verifyReady).toHaveBeenCalledWith(first);

    await controller.disconnect();
    expect(api.stop).toHaveBeenCalledExactlyOnceWith("web-session");
    expect(controller.currentSession).toBeNull();
  });

  it("another tab bound the same reservation first (SESSION_LEASE_INVALID): reserves once more and binds its own lease", async () => {
    const { controller, runtime, api } = harness();
    const taken = Object.assign(new Error("lease"), { code: "SESSION_LEASE_INVALID" });
    vi.mocked(api.reserve).mockResolvedValueOnce(bootstrap()).mockResolvedValueOnce({ ...bootstrap(), session_id: "own-session" });
    vi.mocked(api.bind).mockRejectedValueOnce(taken).mockImplementationOnce(async (b) => ({ ...session(), session_id: b.session_id }));
    const opened = await controller.connect();
    expect(opened.session_id).toBe("own-session");
    expect(api.reserve).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.bind).mock.calls.map(([b]) => b.session_id)).toEqual(["web-session", "own-session"]);
    expect(api.stop).not.toHaveBeenCalled();
    expect(runtime.initialize).toHaveBeenCalledOnce();
    await controller.disconnect();

    // only once: a second conflict fails the opening (the port retries later) and releases only its own second reservation
    const twice = harness();
    vi.mocked(twice.api.reserve).mockResolvedValueOnce(bootstrap()).mockResolvedValueOnce({ ...bootstrap(), session_id: "own-session" });
    vi.mocked(twice.api.bind).mockRejectedValue(taken);
    await expect(twice.controller.connect()).rejects.toBe(taken);
    expect(twice.api.reserve).toHaveBeenCalledTimes(2);
    expect(twice.runtime.initialize).not.toHaveBeenCalled();
    expect(twice.api.stop).toHaveBeenCalledExactlyOnceWith("own-session");

    // the other tab's lease is never released, also when the second reservation fails
    const capped = harness();
    vi.mocked(capped.api.bind).mockRejectedValueOnce(taken);
    vi.mocked(capped.api.reserve).mockResolvedValueOnce(bootstrap()).mockRejectedValueOnce(Object.assign(new Error("cap"), { code: "SESSION_LEASE_LIMIT" }));
    await expect(capped.controller.connect()).rejects.toMatchObject({ code: "SESSION_LEASE_LIMIT" });
    expect(capped.api.stop).not.toHaveBeenCalled();
  });

  it("a renewal check whose lease is no longer valid closes the session instead of retrying it forever; the next connect opens another", async () => {
    vi.useFakeTimers();
    try {
      const { controller, runtime, api } = harness();
      vi.mocked(api.renew).mockRejectedValueOnce(Object.assign(new Error("lease"), { code: "SESSION_LEASE_INVALID" }));
      await controller.connect();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.renew).toHaveBeenCalledOnce();
      expect(controller.currentSession).toBeNull();
      expect(runtime.shutdown).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(api.renew).toHaveBeenCalledOnce();
      await controller.connect();
      expect(api.reserve).toHaveBeenCalledTimes(2);
      await controller.disconnect();
    } finally { vi.useRealTimers(); }
  });

  it("never starts the Worker when temp auth binding fails and stops the reservation", async () => {
    const { controller, runtime, api } = harness();
    vi.mocked(api.bind).mockRejectedValueOnce(new Error("temp auth failed"));

    const failure = controller.connect().catch(error => error as Error);
    await vi.waitFor(() => expect(api.bind).toHaveBeenCalledOnce());
    expect((await failure).message).toBe("temp auth failed");
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(runtime.verifyIdentity).not.toHaveBeenCalled();
    expect(runtime.verifyReady).not.toHaveBeenCalled();
    expect(runtime.shutdown).toHaveBeenCalledOnce();
    expect(api.stop).toHaveBeenCalledExactlyOnceWith("web-session");
  });

  it("does not publish the session when Worker initialization fails and stops the reservation", async () => {
    const { controller, runtime, api } = harness();
    vi.mocked(runtime.initialize).mockRejectedValueOnce(new Error("worker init failed"));

    const failure = controller.connect().catch(error => error as Error);
    await vi.waitFor(() => expect(api.bind).toHaveBeenCalledOnce());
    expect((await failure).message).toBe("worker init failed");
    expect(runtime.initialize).toHaveBeenCalledOnce();
    expect(runtime.verifyIdentity).not.toHaveBeenCalled();
    expect(runtime.verifyReady).not.toHaveBeenCalled();
    expect(runtime.shutdown).toHaveBeenCalledOnce();
    expect(api.stop).toHaveBeenCalledExactlyOnceWith("web-session");
    expect(controller.currentSession).toBeNull();
  });

  it("does not stop anything on the server when a reservation never happened", async () => {
    const { controller, runtime, api } = harness();
    vi.mocked(api.reserve).mockRejectedValueOnce(new Error("reserve failed"));

    await expect(controller.connect()).rejects.toThrow("reserve failed");
    expect(api.bind).not.toHaveBeenCalled();
    expect(runtime.shutdown).toHaveBeenCalledOnce();
    expect(api.stop).not.toHaveBeenCalled();
  });
});
