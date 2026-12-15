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
    chat_id: "-10097",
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

function answerWith(body: unknown) {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => body }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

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
    answerWith(bound(base, 7000));
    const previous = { ...base, temp_session_id: long(99), temp_session_state: { ...sessionState, seqNo: 1 } } as never;

    const renewed = await renewWebTransportSession(previous, handshake(temp));

    expect(renewed.temp_session_id).toEqual(long(4));
    expect(renewed.temp_session_state).toEqual(sessionState);
    expect(temp.destroy).toHaveBeenCalledOnce();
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
