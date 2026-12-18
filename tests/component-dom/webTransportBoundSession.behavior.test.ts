// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/webClientId", () => ({ getWebClientId: () => "browser-bound" }));
vi.mock("../../src/features/auth/webSession", () => ({
  getBeatGalerAuthToken: () => "session-token",
  getResolvedCloudApiBase: () => "/beatgaler-api",
}));

import { bindWebTransportSession, isTransientWebTempAuthError, renewWebTransportSession, type WebTransportSessionPublic } from "../../src/features/cloud/webTransportSession";

const START_PATH = "/catalog/v1/direct/session";
const long = (low: number) => ({ low, high: low + 1, unsigned: false });
const sessionState = {
  seqNo: 6,
  lastMessageId: long(10),
  timeOffset: 3,
  serverSalt: long(20),
  queuedAcks: [long(30)],
  bindMsgId: long(40),
  lastSessionCreatedUid: long(50),
};

function lease(overrides: Record<string, unknown> = {}) {
  return {
    mode: "galer-direct-temp-mtproto",
    session_id: "lease-1",
    transport_id: "bot-1",
    transport_user_id: "777",
    drawers: [{ chatId: "-10097", writable: true }],
    generation: 4,
    credential_version: 1,
    temp_auth_required: true,
    temp_auth: { version: 1, dc_id: 2, api_id: 12345, expected_bot_id: "777", expires_at: null, binding: null },
    ...overrides,
  } as unknown as WebTransportSessionPublic;
}

function prepared(expiresAt = 5000) {
  return {
    dcId: 2,
    metadata: { msgId: long(1), nonce: long(2), tempAuthKeyId: long(3), tempSessionId: long(4), expiresAt },
    bind: vi.fn(async () => ({ authKey: new Uint8Array([1, 2, 3]), primaryDcs: { main: { id: 2 } }, sessionState })),
    destroy: vi.fn(async () => undefined),
  };
}

/** Handshake inyectado (en producción, el Worker de datos). */
function handshake(...results: Array<ReturnType<typeof prepared> | Error>) {
  const fn = vi.fn();
  for (const result of results) {
    if (result instanceof Error) fn.mockRejectedValueOnce(result);
    else fn.mockResolvedValueOnce(result);
  }
  return { startPath: START_PATH, prepareTempAuth: fn };
}

function answerWith(...bodies: unknown[]) {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => (bodies.length > 1 ? bodies.shift() : bodies[0]) }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodyOf = (fetchMock: ReturnType<typeof answerWith>, index: number) => JSON.parse((fetchMock.mock.calls[index] as unknown as [string, RequestInit])[1].body as string);

function bound(base: WebTransportSessionPublic, expiresAt: number) {
  return {
    ...base,
    temp_auth: { ...base.temp_auth, expires_at: expiresAt, binding: { perm_auth_key_id: long(9), encrypted_message: "AA==" } },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Web transport bound temporary session (M10: comportamiento)", () => {
  it("keeps the exact temp session id that was bound and the protocol state returned by the bind", async () => {
    const temp = prepared();
    const options = handshake(temp);
    const base = lease();
    const fetchMock = answerWith(bound(base, 5000));

    const session = await bindWebTransportSession(base, options);

    expect(options.prepareTempAuth).toHaveBeenCalledExactlyOnceWith(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/beatgaler-api${START_PATH}`);
    expect(JSON.parse(init.body as string)).toMatchObject({
      sessionId: "lease-1",
      browserClientId: "browser-bound",
      tempAuthMetadata: { tempSessionId: long(4), msgId: long(1), expiresAt: 5000 },
    });
    expect(temp.bind).toHaveBeenCalledExactlyOnceWith({ perm_auth_key_id: long(9), encrypted_message: "AA==" });
    expect(session.temp_session_id).toEqual(long(4));
    expect(session.temp_session_state).toEqual(sessionState);
    expect(session.temp_auth_key).toEqual(new Uint8Array([1, 2, 3]));
    expect(session.temp_primary_dcs).toEqual({ main: { id: 2 } });
    expect(session.temp_auth_required).toBe(false);
    expect(temp.destroy).toHaveBeenCalledOnce();
  });

  it("renews with the id and state of the new binding, not the previous session", async () => {
    const temp = prepared(7000);
    const base = lease();
    const fetchMock = answerWith(base, bound(base, 7000));
    const previous = { ...base, temp_session_id: long(99), temp_session_state: { ...sessionState, seqNo: 1 } } as never;

    const renewed = await renewWebTransportSession(previous, handshake(temp));

    // Primero se comprueba el arriendo ({sessionId}) y después se vincula la clave nueva a ese mismo arriendo.
    expect(bodyOf(fetchMock, 0)).toEqual({ sessionId: "lease-1", beatgalerUserId: "browser-bound" });
    expect(bodyOf(fetchMock, 1)).toMatchObject({ sessionId: "lease-1", browserClientId: "browser-bound" });
    expect(renewed.temp_session_id).toEqual(long(4));
    expect(renewed.temp_session_state).toEqual(sessionState);
    expect(renewed.handover).toBeNull();
    expect(temp.destroy).toHaveBeenCalledOnce();
  });

  it("accepts a lease change on renewal only as a handover of this session, and binds the new lease", async () => {
    const temp = prepared(7000);
    const base = lease();
    const handover = { replaces: "lease-1", session_id: "lease-2", expected_bot_id: "888", dc_id: 2 };
    const next = lease({ session_id: "lease-2", transport_id: "bot-2", transport_user_id: "888", handover,
      temp_auth: { version: 1, dc_id: 2, api_id: 12345, expected_bot_id: "888", expires_at: null, binding: null } });
    const fetchMock = answerWith(next, bound(lease({ session_id: "lease-2", transport_id: "bot-2", transport_user_id: "888",
      temp_auth: { version: 1, dc_id: 2, api_id: 12345, expected_bot_id: "888", expires_at: null, binding: null } }), 7000));

    const renewed = await renewWebTransportSession({ ...base } as never, handshake(temp));

    expect(bodyOf(fetchMock, 1)).toMatchObject({ sessionId: "lease-2" });
    expect(renewed).toMatchObject({ session_id: "lease-2", transport_id: "bot-2", handover });
    expect(temp.bind).toHaveBeenCalledOnce();
  });

  it("refuses a renewal that changes the lease without a handover of this session, before any handshake", async () => {
    const base = lease();
    for (const changed of [
      lease({ session_id: "lease-2", transport_id: "bot-2" }),
      lease({ transport_id: "bot-2" }),
      lease({ session_id: "lease-2", transport_id: "bot-2", handover: { replaces: "lease-x", session_id: "lease-2", expected_bot_id: "888", dc_id: 2 } }),
      lease({ session_id: "lease-2", transport_id: "bot-2", handover: { replaces: "lease-1", session_id: "lease-3", expected_bot_id: "888", dc_id: 2 } }),
    ]) {
      answerWith(changed);
      const options = handshake(prepared());
      await expect(renewWebTransportSession({ ...base } as never, options)).rejects.toThrow("changed the Direct lease during temporary-auth renewal");
      expect(options.prepareTempAuth).not.toHaveBeenCalled();
    }
  });

  it("refuses a bootstrap whose drawer list is missing or malformed", async () => {
    for (const drawers of [undefined, [{ chatId: "97", writable: true }], [{ chatId: "-10097" }], "x"]) {
      const options = handshake(prepared());
      await expect(bindWebTransportSession(lease({ drawers }), options)).rejects.toThrow("invalid storage drawer list");
      expect(options.prepareTempAuth).not.toHaveBeenCalled();
    }
  });

  it("refuses a lease response that carries permanent credentials and discards the temporary auth", async () => {
    const temp = prepared();
    const base = lease();
    answerWith({ ...bound(base, 5000), temp_auth: { ...bound(base, 5000).temp_auth, api_hash: "x" }, telegram_api_hash: "leak" });

    await expect(bindWebTransportSession(base, handshake(temp))).rejects.toThrow("unsafe transport credential");
    expect(temp.bind).not.toHaveBeenCalled();
    expect(temp.destroy).toHaveBeenCalledOnce();
  });

  it("refuses a binding for another lease and discards the temporary auth", async () => {
    const temp = prepared();
    const base = lease();
    answerWith(bound(lease({ generation: 5 }), 5000));

    await expect(bindWebTransportSession(base, handshake(temp))).rejects.toThrow("changed the Direct lease");
    expect(temp.bind).not.toHaveBeenCalled();
    expect(temp.destroy).toHaveBeenCalledOnce();
  });

  it("retries an invalid nonce with a fresh temp-auth object while preserving the lease identity", async () => {
    const temp = prepared();
    const options = handshake(new Error("Step 4: invalid nonce hash from server"), temp);
    const base = lease();
    const fetchMock = answerWith(bound(base, 5000));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(isTransientWebTempAuthError(new Error("Step 4: invalid nonce hash from server"))).toBe(true);
    const session = await bindWebTransportSession(base, options);

    expect(options.prepareTempAuth).toHaveBeenCalledTimes(2);
    expect(session.session_id).toBe("lease-1");
    expect(session.generation).toBe(4);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(temp.bind).toHaveBeenCalledOnce();
    expect(temp.destroy).toHaveBeenCalledOnce();
  });
});
