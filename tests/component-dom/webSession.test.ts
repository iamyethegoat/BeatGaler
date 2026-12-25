import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getActiveWebAccountId, setActiveWebAccountId } from "../../src/features/auth/activeWebAccount";
import { loginBeatGalerAccount } from "../../src/features/auth/webSignIn";
import { getBeatGalerCurrentPlan, revokeAllBeatGalerSessions } from "../../src/features/auth/accountApi";
import {
  getBeatGalerAuthToken, getBeatGalerInstallationId, storeWebCookieSession, restoreBeatGalerSession, logoutBeatGalerAccount,
} from "../../src/features/auth/webSession";

const playTraceCalls = vi.hoisted(() => [] as string[]);
vi.mock("../../src/features/playback/playTrace", () => ({ playTrace: (stage: string) => { playTraceCalls.push(stage); } }));

const API_KEY = "beatgaler:cloud-api:v1";
const TOKEN_KEY = "beatgaler:account-session:v1";
const WEB_SESSION_MARKER_KEY = "beatgaler:web-session-present:v1";
const CSRF_KEY = "beatgaler:web-csrf:v1";
const SAME_ORIGIN_API = `${window.location.origin}/beatgaler-api`;

describe("Web session", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem(API_KEY, SAME_ORIGIN_API);
    vi.restoreAllMocks();
  });

  it("uses a stable browser installation id", async () => {
    const first = await getBeatGalerInstallationId();
    const second = await getBeatGalerInstallationId();
    expect(first).toBe(second);
    expect(first).toMatch(/^beatgaler-web-/);
  });

  it("uses credentialed cookie transport and never persists the Web bearer", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${SAME_ORIGIN_API}/auth/health`) {
        return new Response(JSON.stringify({ account_auth: true }), { status: 200 });
      }
      if (url === `${SAME_ORIGIN_API}/auth/login`) {
        const body = JSON.parse(String(init?.body || "{}"));
        const headers = new Headers(init?.headers);
        expect(body.beatgalerUserId).toMatch(/^beatgaler-web-/);
        expect(init?.credentials).toBe("include");
        expect(headers.get("X-BeatGaler-Client")).toBe("web");
        expect(headers.get("Authorization")).toBeNull();
        return new Response(JSON.stringify({
          ok: true,
          csrf_token: "csrf-web-test",
          session_transport: "cookie",
          user: { id: "web-user", username: "web#0001", storage_ready: true },
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const account = await loginBeatGalerAccount("web#0001", "password");
    expect(account.id).toBe("web-user");
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(WEB_SESSION_MARKER_KEY)).toBe("1");
    expect(sessionStorage.getItem(CSRF_KEY)).toBe("csrf-web-test");
    expect(getBeatGalerAuthToken()).toBe("browser-cookie-session");
  });

  it("reads /plans/me through the browser session without exposing a bearer", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`${SAME_ORIGIN_API}/plans/me`);
      expect(init?.credentials).toBe("include");
      expect(new Headers(init?.headers).get("Authorization")).toBeNull();
      return new Response(JSON.stringify({ plan: { effective_plan_id: "free", label: "Free" } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(getBeatGalerCurrentPlan()).resolves.toMatchObject({ effective_plan_id: "free" });
  });

  it.each(["login", "session"] as const)("confirms Web identity and storage from /auth/%s", async (route) => {
    localStorage.setItem(TOKEN_KEY, "legacy-web-token");
    sessionStorage.setItem(CSRF_KEY, "csrf-before");
    const user = { id: `confirmed-${route}`, username: "web#0001", storage_ready: true };
    const steps: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      steps.push([String(input), init?.method, init?.credentials, headers.get("X-BeatGaler-Client"),
        headers.get("X-BeatGaler-CSRF"), headers.get("Authorization")]);
      return new Response(JSON.stringify({ user, csrf_token: "csrf-confirmed" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const event = (value: Event) => steps.push([value.type, (value as CustomEvent).detail]);
    window.addEventListener("beatgaler:account-updated", event);
    try {
      const result = route === "login"
        ? await loginBeatGalerAccount("web@example.test", "password")
        : await restoreBeatGalerSession();
      expect(result).toEqual(user);
      expect([getActiveWebAccountId(), localStorage.getItem(TOKEN_KEY), localStorage.getItem(WEB_SESSION_MARKER_KEY), sessionStorage.getItem(CSRF_KEY), getBeatGalerAuthToken()])
        .toEqual([user.id, null, "1", "csrf-confirmed", "browser-cookie-session"]);
      expect(steps).toEqual([
        [`${SAME_ORIGIN_API}/auth/${route}`, "POST", "include", "web", "csrf-before",
          route === "session" ? "Bearer legacy-web-token" : null],
        ...(route === "login" ? [["beatgaler:account-updated", user]] : []),
      ]);
    } finally {
      window.removeEventListener("beatgaler:account-updated", event);
      vi.unstubAllGlobals();
    }
  });

  it("clears a saved session only for an explicit 401/expiry", async () => {
    localStorage.setItem(TOKEN_KEY, "legacy-web-token");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SAME_ORIGIN_API}/auth/health`) {
        return new Response(JSON.stringify({ account_auth: true }), { status: 200 });
      }
      if (url === `${SAME_ORIGIN_API}/auth/session`) {
        return new Response(JSON.stringify({ error: "Session expired. Sign in again.", code: "SESSION_EXPIRED" }), { status: 401 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(restoreBeatGalerSession()).resolves.toBeNull();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(WEB_SESSION_MARKER_KEY)).toBe("0");
    expect(getBeatGalerAuthToken()).toBeNull();
  });

  it("keeps the saved session on offline/network failure instead of treating it as expiry", async () => {
    localStorage.setItem(TOKEN_KEY, "legacy-web-token");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network unavailable"); }));

    await expect(restoreBeatGalerSession()).rejects.toMatchObject({ code: "CLOUD_UNREACHABLE", kind: "network" });
    expect(localStorage.getItem(TOKEN_KEY)).toBe("legacy-web-token");
  });

  // E5: the server keeps an installation bound to its account; a browser whose session ended must not offer that
  // installation to the next account (INSTALLATION_CONFLICT), so it starts a new one, as clearing the cache does.
  function installationRecorder(sessionAnswer: () => Response) {
    const sent: Array<[string, string]> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = String(input).slice(SAME_ORIGIN_API.length);
      sent.push([route, JSON.parse(String(init?.body || "{}")).beatgalerUserId]);
      if (route === "/auth/session") return sessionAnswer();
      if (route === "/auth/logout") return new Response(JSON.stringify({ ok: true }));
      if (route === "/auth/sessions/revoke-all") return new Response(JSON.stringify({ ok: true, revoked_count: 2 }));
      if (route === "/auth/login") {
        return new Response(JSON.stringify({ ok: true, csrf_token: "c", user: { id: "other-user", username: "o#1", storage_ready: true } }));
      }
      throw new Error(`Unexpected request: ${route}`);
    }));
    return sent;
  }

  it("signs the next account in on a new installation after sign-out, and signs out with the old one", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const before = await getBeatGalerInstallationId();
    const sent = installationRecorder(() => new Response("{}"));
    await logoutBeatGalerAccount();
    const after = await getBeatGalerInstallationId();
    expect(after).toMatch(/^beatgaler-web-/);
    expect(after).not.toBe(before);
    expect(await getBeatGalerInstallationId()).toBe(after);
    await loginBeatGalerAccount("other@example.test", "password");
    expect(sent).toEqual([["/auth/logout", before], ["/auth/login", after]]);
    vi.unstubAllGlobals();
  });

  it("starts a new installation when the server revoked or expired the session, not on a network failure", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const first = await getBeatGalerInstallationId();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network unavailable"); }));
    await expect(restoreBeatGalerSession()).rejects.toMatchObject({ code: "CLOUD_UNREACHABLE" });
    expect(await getBeatGalerInstallationId()).toBe(first);

    const sent = installationRecorder(() => new Response(JSON.stringify({ error: "Session invalid. Sign in again.", code: "SESSION_INVALID" }), { status: 401 }));
    await expect(restoreBeatGalerSession()).resolves.toBeNull();
    expect(await getBeatGalerInstallationId()).not.toBe(first);
    expect(sent).toEqual([["/auth/session", first]]);
    vi.unstubAllGlobals();
  });

  it("starts a new installation after closing all sessions from this browser", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const first = await getBeatGalerInstallationId();
    installationRecorder(() => new Response("{}"));
    await expect(revokeAllBeatGalerSessions()).resolves.toBe(2);
    expect(await getBeatGalerInstallationId()).not.toBe(first);
    vi.unstubAllGlobals();
  });
});

// The browser lost its local storage (marker and installation id) but kept the session cookies. jsdom refuses __Host-
// cookies on http://localhost, so the test owns document.cookie.
describe("Web session kept only by its cookie", () => {
  let cookie = "";
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem(API_KEY, SAME_ORIGIN_API);
    cookie = "__Host-beatgaler_csrf=csrf-cookie";
    Object.defineProperty(document, "cookie", { configurable: true, get: () => cookie, set: () => {} });
  });
  afterEach(() => {
    delete (document as Document & { cookie?: string }).cookie;
    vi.unstubAllGlobals();
  });
  function sessionServer(answer: () => Response) {
    const sent: Array<[string, Record<string, unknown>]> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = String(input).slice(SAME_ORIGIN_API.length);
      sent.push([route, JSON.parse(String(init?.body || "{}"))]);
      return route === "/auth/session" ? answer() : new Response(JSON.stringify({ ok: true }));
    }));
    return sent;
  }
  const kept = { id: "kept-user", username: "kept#0001", storage_ready: true };

  it("asks the server, takes back the installation the session holds and remembers the session", async () => {
    const fresh = await getBeatGalerInstallationId();
    const sent = sessionServer(() => new Response(JSON.stringify({ user: kept, installation_id: "beatgaler-web-held", csrf_token: "c" })));
    await expect(restoreBeatGalerSession()).resolves.toEqual(kept);
    expect(sent).toEqual([["/auth/session", { beatgalerUserId: fresh, adoptInstallation: true }]]);
    expect(await getBeatGalerInstallationId()).toBe("beatgaler-web-held");
    expect([localStorage.getItem(WEB_SESSION_MARKER_KEY), getBeatGalerAuthToken()]).toEqual(["1", "browser-cookie-session"]);
  });

  it("two parts of the page restoring at once share one request", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const sent = sessionServer(() => new Response(JSON.stringify({ user: kept, csrf_token: "c" })));
    await expect(Promise.all([restoreBeatGalerSession(), restoreBeatGalerSession()])).resolves.toEqual([kept, kept]);
    expect(sent.map(([route]) => route)).toEqual(["/auth/session"]);
  });

  it("with its marker the browser keeps its own installation and does not ask for another", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const own = await getBeatGalerInstallationId();
    const sent = sessionServer(() => new Response(JSON.stringify({ user: kept, installation_id: own, csrf_token: "c" })));
    await expect(restoreBeatGalerSession()).resolves.toEqual(kept);
    expect(sent).toEqual([["/auth/session", { beatgalerUserId: own }]]);
    expect(await getBeatGalerInstallationId()).toBe(own);
  });

  it("clears an expired session once: the ended marker outweighs a cookie the server could not clear", async () => {
    const sent = sessionServer(() => new Response(JSON.stringify({ code: "SESSION_INVALID" }), { status: 401 }));
    await expect(restoreBeatGalerSession()).resolves.toBeNull();
    await expect(restoreBeatGalerSession()).resolves.toBeNull();
    expect(sent.map(([route]) => route)).toEqual(["/auth/session"]);
    expect(localStorage.getItem(WEB_SESSION_MARKER_KEY)).toBe("0");
  });

  it("a sign-out the server never received does not come back through the cookie it left", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network unavailable"); }));
    await logoutBeatGalerAccount();
    const sent = sessionServer(() => new Response(JSON.stringify({ user: kept })));
    await expect(restoreBeatGalerSession()).resolves.toBeNull();
    expect(sent).toEqual([]);
  });

  it("without the cookie or the marker nothing is asked", async () => {
    cookie = "";
    const sent = sessionServer(() => new Response(JSON.stringify({ user: kept })));
    await expect(restoreBeatGalerSession()).resolves.toBeNull();
    expect(sent).toEqual([]);
  });
});

describe("OAuth popup confirmation (storeWebCookieSession)", () => {
  const user = { id: "oauth-user", username: "oauth#0001", storage_ready: true };

  async function run(csrf: unknown) {
    localStorage.setItem(TOKEN_KEY, "legacy-web-token");
    localStorage.removeItem(API_KEY);
    sessionStorage.setItem(CSRF_KEY, "csrf-before");
    playTraceCalls.length = 0;
    const steps: unknown[] = [];
    const event = (value: Event) => steps.push([value.type, (value as CustomEvent).detail]);
    window.addEventListener("beatgaler:account-updated", event);
    try {
      const outcome = await storeWebCookieSession({ ok: true, user, csrf_token: csrf } as never).then(v => ({ v }), e => ({ e }));
      return { steps, outcome };
    } finally {
      window.removeEventListener("beatgaler:account-updated", event);
    }
  }

  it("stores identity, String(csrf), emits the event and no trace", async () => {
    const { steps, outcome } = await run(12345);
    expect(outcome).toEqual({ v: user });
    expect(sessionStorage.getItem(CSRF_KEY)).toBe("12345");
    expect(steps).toEqual([
      ["beatgaler:account-updated", user],
    ]);
    expect(playTraceCalls).toEqual([]);
  });
});
