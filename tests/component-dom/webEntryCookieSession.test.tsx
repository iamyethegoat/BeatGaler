// @vitest-environment jsdom
// A browser that lost its local storage (the session marker and the installation id) still holds the session cookies.
// The entry asks the server instead of painting the Landing; an expired session is cleared once, with no loop.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebExperience from "../../src/app/WebExperience";

vi.mock("../../src/features/design/LANDING/LandingPage", () => ({
  default: (props: { behind?: boolean }) => <main data-landing={props.behind ? "behind" : "page"}>Public landing</main>,
}));
vi.mock("../../src/app/WebGalleryWorkspace", () => ({ default: () => <main data-workspace>Gallery</main> }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const API = `${window.location.origin}/beatgaler-api`;
const MARKER_KEY = "beatgaler:web-session-present:v1";
const CLIENT_ID_KEY = "beatgaler:web-client-id:v1";
const user = { id: "kept-user", username: "kept#0001", storage_ready: true };
let root: Root | null = null;
let host: HTMLDivElement | null = null;
// jsdom refuses __Host- cookies on http://localhost: the test owns document.cookie. The server's Set-Cookie never
// reaches it, so a 401 leaves the cookie in place, the worst case for a loop.
let cookie = "";
let sessionAnswer: () => Response;
const requests: Array<[string, Record<string, unknown>]> = [];
const sessionRequests = () => requests.filter(([route]) => route === "/auth/session");

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  requests.length = 0;
  cookie = "";
  Object.defineProperty(document, "cookie", { configurable: true, get: () => cookie, set: () => {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = String(input).slice(API.length);
    requests.push([route, JSON.parse(String(init?.body || "{}"))]);
    if (route === "/auth/session") return sessionAnswer();
    return new Response(JSON.stringify({ error: "No pending signup." }), { status: 400 });
  }));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  delete (document as Document & { cookie?: string }).cookie;
  vi.unstubAllGlobals();
});

// The real lazy modules (WebGalleryEntry, the gate) resolve after more than one tick.
async function settle(until: () => boolean = () => false) {
  for (let i = 0; i < 200 && !until(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}

async function open(url: string, until: () => boolean) {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  window.history.replaceState(null, "", url);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<WebExperience />));
  await settle(until);
}
const shown = (selector: string) => () => Boolean(host?.querySelector(selector));

// The first test pays for loading the real gate and entry modules.
describe("Web entry with only the session cookie left", { timeout: 20_000 }, () => {
  it("takes / to the Gallery, restores the session and takes back the installation it holds", async () => {
    cookie = "__Host-beatgaler_csrf=csrf-cookie";
    sessionAnswer = () => new Response(JSON.stringify({ ok: true, user, installation_id: "beatgaler-web-held", csrf_token: "csrf-new" }));
    await open("/", shown("[data-workspace]"));
    expect(window.location.pathname).toBe("/gallery");
    expect(host!.querySelector('[data-landing="page"]')).toBeNull();
    expect(sessionRequests()).toHaveLength(1);
    expect(sessionRequests()[0][1]).toMatchObject({ adoptInstallation: true });
    expect(host!.querySelector("[data-workspace]")).not.toBeNull();
    expect(localStorage.getItem(MARKER_KEY)).toBe("1");
    expect(localStorage.getItem(CLIENT_ID_KEY)).toBe("beatgaler-web-held");
  });

  it("clears an expired session once and goes back to the Landing without asking again", async () => {
    cookie = "__Host-beatgaler_csrf=csrf-cookie";
    sessionAnswer = () => new Response(JSON.stringify({ error: "Session invalid. Sign in again.", code: "SESSION_INVALID" }), { status: 401 });
    await open("/", shown("#beatgaler-auth-title"));
    expect(window.location.pathname).toBe("/gallery");
    expect(host!.querySelector("#beatgaler-auth-title")?.textContent).toBe("Welcome back");
    expect(sessionRequests()).toHaveLength(1);
    expect(localStorage.getItem(MARKER_KEY)).toBe("0");

    // Closing the entry goes back to the Landing (WebGalleryEntry.backToLanding), then a new visit to the root.
    await act(async () => { window.history.pushState(null, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await settle(shown('[data-landing="page"]'));
    expect(window.location.pathname).toBe("/");
    expect(host!.querySelector('[data-landing="page"]')).not.toBeNull();
    await open("/", shown('[data-landing="page"]'));
    expect(window.location.pathname).toBe("/");
    expect(host!.querySelector('[data-landing="page"]')).not.toBeNull();
    expect(sessionRequests()).toHaveLength(1);
  });

  it("without the cookie or the marker shows the Landing and asks nothing", async () => {
    sessionAnswer = () => { throw new Error("no session request expected"); };
    await open("/", shown('[data-landing="page"]'));
    expect(window.location.pathname).toBe("/");
    expect(host!.querySelector('[data-landing="page"]')).not.toBeNull();
    expect(requests).toEqual([]);
  });
});
