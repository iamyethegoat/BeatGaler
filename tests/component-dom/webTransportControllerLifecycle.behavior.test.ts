import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WebTransportController,
  type WebTransportControlApi,
  type WebTransportRuntime,
} from "../../src/features/cloud/webTransportController";
import type { WebTransportSession, WebTransportSessionPublic } from "../../src/features/cloud/webTransportSession";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function bootstrap(version = 1): WebTransportSessionPublic {
  return {
    mode: "galer-direct-temp-mtproto",
    session_id: "session-1",
    transport_id: "transport-1",
    transport_user_id: "101",
    transport_username: "transport_bot",
    drawers: [{ chatId: "-100123", writable: true }],
    generation: 7,
    credential_version: version,
    heartbeat_interval_ms: 1000,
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
      ...bootstrap(version).temp_auth,
      expires_at: 2_000_000_000,
      binding: {} as WebTransportSession["temp_auth"]["binding"],
    },
    temp_auth_key: new Uint8Array(256).fill(version),
    temp_session_id: { low: version, high: 0, unsigned: true },
    temp_session_state: {} as WebTransportSession["temp_session_state"],
    temp_primary_dcs: { main: { id: 2 } },
  } as WebTransportSession;
}

function harness() {
  const runtime: WebTransportRuntime = {
    initialize: vi.fn(async () => {}),
    replaceCredentials: vi.fn(async () => {}),
    verifyIdentity: vi.fn(async () => {}),
    verifyReady: vi.fn(async () => {}),
    abortImmediately: vi.fn(),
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

describe("WebTransportController lifecycle behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps session-only startup available while vault operations wait for the peer", async () => {
    const { runtime, api, controller } = harness();
    const identity = deferred<void>();
    const peer = deferred<void>();
    vi.mocked(runtime.verifyIdentity).mockReturnValue(identity.promise);
    vi.mocked(runtime.verifyReady).mockReturnValue(peer.promise);

    await expect(controller.connect()).resolves.toMatchObject({ session_id: "session-1" });
    let vaultReady = false;
    const pending = controller.waitForVaultPeerReady().then(() => { vaultReady = true; });
    await Promise.resolve();
    expect(vaultReady).toBe(false);

    identity.resolve();
    await Promise.resolve();
    expect(vaultReady).toBe(false);
    expect(runtime.shutdown).not.toHaveBeenCalled();
    peer.resolve();
    await pending;
    expect(vaultReady).toBe(true);
    expect(api.reserve).toHaveBeenCalledOnce();
    await controller.disconnect();
  });

  it("keeps vault operations waiting for getMe even when getChat finishes first", async () => {
    const { runtime, controller } = harness();
    const identity = deferred<void>();
    const chat = deferred<void>();
    vi.mocked(runtime.verifyIdentity).mockReturnValue(identity.promise);
    vi.mocked(runtime.verifyReady).mockReturnValue(chat.promise);

    const connected = await controller.connect();
    expect(connected.session_id).toBe("session-1");
    expect(runtime.verifyIdentity).toHaveBeenCalledOnce();
    expect(runtime.verifyReady).toHaveBeenCalledOnce();

    let vaultReady = false;
    const pending = controller.waitForVaultPeerReady().then(() => { vaultReady = true; });
    chat.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(vaultReady).toBe(false);
    identity.resolve();
    await pending;
    expect(vaultReady).toBe(true);
    await controller.disconnect();
  });

  it.each(["identity", "chat"] as const)("fails closed when background %s verification fails after session readiness", async failed => {
    const { runtime, api, controller } = harness();
    const identity = deferred<void>();
    const chat = deferred<void>();
    vi.mocked(runtime.verifyIdentity).mockReturnValue(identity.promise);
    vi.mocked(runtime.verifyReady).mockReturnValue(chat.promise);

    await expect(controller.connect()).resolves.toMatchObject({ session_id: "session-1" });
    if (failed === "identity") {
      identity.reject(new Error("getMe failed"));
      chat.resolve();
    } else {
      identity.resolve();
      chat.reject(new Error("getChat failed"));
    }

    await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalled());
    expect(api.stop).toHaveBeenCalledOnce();
    expect(controller.currentSession).toBeNull();
    await expect(controller.waitForVaultPeerReady()).rejects.toThrow();
  });

  it("keeps a healthy session and Worker when only the vault peer is unresolved, then retries verification", async () => {
    const { runtime, api, controller } = harness();
    const peerMiss = Object.assign(new Error("Peer is not found in local cache"), { code: "PEER_NOT_RESOLVED" });
    vi.mocked(runtime.verifyReady).mockRejectedValueOnce(peerMiss).mockRejectedValueOnce(peerMiss).mockResolvedValue(undefined);

    const connected = await controller.connect();
    await expect(controller.waitForVaultPeerReady()).rejects.toMatchObject({ code: "PEER_NOT_RESOLVED" });
    expect(runtime.shutdown).not.toHaveBeenCalled();
    expect(api.stop).not.toHaveBeenCalled();
    expect(controller.currentSession).toBe(connected);

    await expect(controller.waitForVaultPeerReady()).resolves.toBeUndefined();
    expect(vi.mocked(runtime.verifyReady)).toHaveBeenCalledTimes(3);
    expect(api.reserve).toHaveBeenCalledOnce();
    expect(await controller.connect()).toBe(connected);
    await controller.disconnect();
  });

  it("fails closed when invalid identity accompanies a peer cache miss", async () => {
    const { runtime, api, controller } = harness();
    const peerMiss = Object.assign(new Error("Peer is not found in local cache"), { code: "PEER_NOT_RESOLVED" });
    vi.mocked(runtime.verifyIdentity).mockRejectedValue(new Error("AUTH_KEY_UNREGISTERED"));
    vi.mocked(runtime.verifyReady).mockRejectedValue(peerMiss);

    await controller.connect();
    await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalledOnce());
    expect(api.stop).toHaveBeenCalledOnce();
    expect(controller.currentSession).toBeNull();
  });

  it("does not publish a late session when logout wins during reserve", async () => {
    const { runtime, api, controller } = harness();
    const reservation = deferred<WebTransportSessionPublic>();
    vi.mocked(api.reserve).mockReturnValue(reservation.promise);

    const connect = controller.connect();
    const disconnect = controller.disconnect();
    reservation.resolve(bootstrap());

    await expect(connect).rejects.toThrow("superseded");
    await disconnect;
    expect(api.bind).not.toHaveBeenCalled();
    expect(runtime.initialize).not.toHaveBeenCalled();
    await expect(controller.connect()).rejects.toThrow("closed");
  });

  it("does not publish a late session when logout wins during bind", async () => {
    const { runtime, api, controller } = harness();
    const binding = deferred<WebTransportSession>();
    vi.mocked(api.bind).mockReturnValue(binding.promise);

    const connect = controller.connect();
    await vi.waitFor(() => expect(api.bind).toHaveBeenCalledOnce());
    const disconnect = controller.disconnect();
    binding.resolve(session());

    await expect(connect).rejects.toThrow("superseded");
    await disconnect;
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(runtime.verifyIdentity).not.toHaveBeenCalled();
    expect(controller.currentSession).toBeNull();
  });

  it("does not publish a late session when logout wins during Worker initialize", async () => {
    const { runtime, controller } = harness();
    const initialize = deferred<void>();
    vi.mocked(runtime.initialize).mockReturnValue(initialize.promise);

    const connect = controller.connect();
    await vi.waitFor(() => expect(runtime.initialize).toHaveBeenCalledOnce());
    const disconnect = controller.disconnect();
    initialize.resolve();

    await expect(connect).rejects.toThrow("superseded");
    await disconnect;
    expect(runtime.verifyIdentity).not.toHaveBeenCalled();
    expect(runtime.verifyReady).not.toHaveBeenCalled();
    expect(controller.currentSession).toBeNull();
  });

  it("does not revive an older generation when logout races a credential refresh", async () => {
    vi.useFakeTimers();
    const { runtime, api, controller } = harness();
    await controller.connect();
    await vi.waitFor(() => expect(runtime.verifyReady).toHaveBeenCalled());

    const replacing = deferred<void>();
    vi.mocked(runtime.replaceCredentials).mockReturnValueOnce(replacing.promise);
    vi.mocked(api.renew).mockResolvedValueOnce(session(2));

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(runtime.replaceCredentials).toHaveBeenCalledOnce());
    const disconnect = controller.disconnect();
    replacing.resolve();

    await disconnect;
    expect(controller.currentSession).toBeNull();
    await expect(controller.connect()).rejects.toThrow("closed");
    await expect(controller.waitForVaultPeerReady()).rejects.toThrow("closed");
    expect(api.reserve).toHaveBeenCalledOnce();
  });

  it("discards a renewal whose session dropped while the Cloud renewed it, without touching the session opened since", async () => {
    vi.useFakeTimers();
    const { runtime, api, controller } = harness();
    const chat = deferred<void>();
    vi.mocked(runtime.verifyReady).mockReturnValueOnce(chat.promise);
    await controller.connect();
    const renewed = deferred<WebTransportSession | null>();
    vi.mocked(api.renew).mockReturnValueOnce(renewed.promise);
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.renew).toHaveBeenCalledOnce();

    chat.reject(new Error("getChat failed")); // la verificación en segundo plano suelta la sesión mientras el Cloud la renueva
    await vi.waitFor(() => expect(controller.currentSession).toBeNull());
    const reopened = await controller.connect();
    renewed.resolve(session(2));
    await vi.advanceTimersByTimeAsync(0);

    expect(runtime.replaceCredentials).not.toHaveBeenCalled();
    expect(controller.currentSession).toBe(reopened);
    await controller.disconnect();
  });

  it("drops the session, stops the Worker and stops renewing when a key renewal fails; the next open is a new session", async () => {
    vi.useFakeTimers();
    const { runtime, api, controller } = harness();
    await controller.connect();
    vi.mocked(api.renew).mockResolvedValueOnce(session(2));
    vi.mocked(runtime.replaceCredentials).mockRejectedValueOnce(new Error("AUTH_KEY_UNREGISTERED"));

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalledOnce());
    expect(controller.currentSession).toBeNull();
    const renewalChecks = vi.mocked(api.renew).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.renew).toHaveBeenCalledTimes(renewalChecks);

    const reopened = await controller.connect();
    expect(api.reserve).toHaveBeenCalledTimes(2);
    expect(controller.currentSession).toBe(reopened);
    await controller.disconnect();
  });
});
