// @vitest-environment jsdom
// Ola 3 · W1: the page of a shared link starts the data Worker and `open` together, paints the skeleton before the answer and turns
// a 404 into the error page. The API client speaks §3.3: no cookies or session headers; the token and visitor travel in the body.
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSharePage } from "../../src/share/ShareApp";
import { createShareApi, parseSharePath, shareVisitor, ShareApiError, type ShareApi, type ShareOpen } from "../../src/share/shareApi";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = "AbCdEfGhIjKlMnOpQrSt-_";
const OPEN: ShareOpen = {
  page: {
    kind: "PACK", title: "Summer pack", ownerName: "purp", expiresAt: null, downloads: false,
    beats: [
      { beatId: "b1", name: "Night Drive", bpm: 140, key: "A minor", color: null, color2: null, hasArtwork: false, files: [] },
      { beatId: "b2", name: "Low Tide", bpm: 90, key: null, color: null, color2: null, hasArtwork: true, files: [] },
    ],
  },
  session: null, sessionRetryAfterMs: 2000, prefetch: [],
};

let host: HTMLDivElement;
let root: Root | null = null;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); });
afterEach(() => { act(() => root?.unmount()); root = null; host.remove(); sessionStorage.clear(); });

function boot(pathname: string, open: () => Promise<ShareOpen>) {
  const calls: string[] = [];
  const api = { open: vi.fn(() => { calls.push("open"); return open(); }) } as unknown as ShareApi;
  const createApi = vi.fn((_token: string) => api);
  const prewarm = vi.fn(() => { calls.push("worker"); });
  act(() => { root = startSharePage(host, { pathname, prewarm, createApi }); });
  return { calls, api, createApi, prewarm };
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

describe("share page start", () => {
  it("starts the Worker and open together, once, and paints the skeleton before the answer", async () => {
    let answer!: (value: ShareOpen) => void;
    const { calls, api, createApi } = boot(`/p/${TOKEN}`, () => new Promise(resolve => { answer = resolve; }));
    expect(calls).toEqual(["worker", "open"]);
    expect(createApi).toHaveBeenCalledWith(TOKEN);
    expect(host.querySelector('main[aria-busy="true"]')).not.toBeNull();
    await act(async () => answer(OPEN));
    expect(host.querySelector("h1")?.textContent).toBe("Summer pack");
    expect([...host.querySelectorAll("li")].map(li => li.textContent)).toEqual(["Night Drive", "Low Tide"]);
    expect(host.textContent).toContain("purp");
    expect(api.open).toHaveBeenCalledTimes(1);
  });

  it("a 404 shows that the link isn't available", async () => {
    boot(`/l/${TOKEN}`, () => Promise.reject(new ShareApiError(404, "NOT_FOUND")));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This link isn't available.");
  });

  it("a path that is not a link opens nothing and shows the same page", async () => {
    const { calls } = boot("/p/short", () => Promise.resolve(OPEN));
    await settle();
    expect(calls).toEqual([]);
    expect(host.textContent).toBe("This link isn't available.");
  });

  it("any other failure offers to try again, without naming the storage provider", async () => {
    boot(`/p/${TOKEN}`, () => Promise.reject(new ShareApiError(429, "RATE_LIMITED", 30_000)));
    await settle();
    expect(host.textContent).toContain("Couldn't open this link.");
    expect(host.querySelector("button")?.textContent).toBe("Try again");
    expect(host.textContent).not.toMatch(/telegram/i);
  });
});

describe("share API client (§3.3)", () => {
  it("reads only /p/<token> and /l/<token>", () => {
    expect(parseSharePath(`/p/${TOKEN}`)).toEqual({ kind: "PACK", token: TOKEN });
    expect(parseSharePath(`/l/${TOKEN}/`)).toEqual({ kind: "LINK", token: TOKEN });
    for (const path of ["/p/", `/x/${TOKEN}`, `/p/${TOKEN}x`, `/p/${TOKEN.slice(1)}!`, `/gallery/p/${TOKEN}`]) expect(parseSharePath(path)).toBeNull();
  });

  it("posts JSON with its own header, no credentials, and the token and visitor only in the body", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(OPEN), { status: 200 }));
    const api = createShareApi({ token: TOKEN, visitor: "v".repeat(43), fetchImpl });
    await expect(api.open()).resolves.toEqual(OPEN);
    await api.access([{ beatId: "b1", slot: "MASTER" }]);
    await api.stop("ds-1");
    const [[url, init], [accessUrl, accessInit], [stopUrl, stopInit]] = fetchImpl.mock.calls as [string, RequestInit][];
    expect(url).toBe("/beatgaler-api/share/v1/open");
    expect(url).not.toContain(TOKEN);
    expect(init).toMatchObject({ method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
    expect(init.headers).toEqual({ "Content-Type": "application/json", "X-BeatGaler-Share": "1" });
    expect(JSON.parse(init.body as string)).toEqual({ token: TOKEN, visitor: "v".repeat(43) });
    expect(accessUrl).toBe("/beatgaler-api/share/v1/access");
    expect(JSON.parse(accessInit.body as string)).toEqual({ token: TOKEN, visitor: "v".repeat(43), items: [{ beatId: "b1", slot: "MASTER" }] });
    expect(stopUrl).toBe("/beatgaler-api/share/v1/session/stop");
    expect(JSON.parse(stopInit.body as string)).toEqual({ sessionId: "ds-1", visitor: "v".repeat(43) });
  });

  it("turns an error answer into its code and Retry-After", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "Too many", code: "RATE_LIMITED", detail: {} }), { status: 429, headers: { "Retry-After": "30" } }));
    const error = await createShareApi({ token: TOKEN, visitor: "v".repeat(43), fetchImpl }).open().catch(e => e);
    expect(error).toBeInstanceOf(ShareApiError);
    expect(error).toMatchObject({ status: 429, code: "RATE_LIMITED", retryAfterMs: 30_000 });
  });

  it("keeps one 32-byte visitor per tab", () => {
    const first = shareVisitor();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessionStorage.getItem("bg:share-visitor:v1")).toBe(first);
    expect(shareVisitor()).toBe(first);
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(shareVisitor(blocked)).toBe(shareVisitor(blocked));
  });
});
