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
