// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { BGE1_SCHEME, cipherSizeOf } from "../../src/features/library/catalog/catalogFileCipher";
import { WebTransportWorkerClient } from "../../src/features/cloud/webTransportWorkerClient";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as webSession from "../../src/features/auth/webSession";
import { WEB_SESSION_MARKER_KEY } from "../../src/features/auth/webSessionBootstrap";
import WebExperience from "../../src/app/WebExperience";
import PublicProfilePage from "../../src/features/profile/PublicProfilePage";
import { createPublicProfileApi, type PublicBeat } from "../../src/features/profile/publicProfileApi";
import { takeBeatEditRequest } from "../../src/features/profile/galleryIntent";
import { PublicBeatGrid } from "../../src/features/profile/PublicBeatGrid";

const folderId = "fo-00000000-0000-4000-8000-000000000001";
const profile = { handle: "mika", line: "Producer · Tokyo", colors: ["#765483"], xVerified: false, publicBeats: 3, publicFolders: 1 };
const folder = { folderId, name: "Late nights", beatCount: 1, coverBeatIds: ["inside"] };
const beat = (beatId: string, name: string): PublicBeat => ({
  beatId, name, bpm: 120, key: "A minor", tags: ["Dark"], color: null, color2: null, artwork: null,
  publishedOn: "2026-12-16", price: null, owner: { handle: "mika" },
});
const loose = { ...beat("loose", "City lights"), rating: 4 };
const inside = beat("inside", "Moonlight");
const second = beat("next", "Drift");

function server() {
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  return vi.fn(async (input: RequestInfo | URL) => {
    const { pathname, searchParams } = new URL(String(input), "https://beatgaler.invalid");
    const prefix = "/beatgaler-api/catalog/v1/public/profiles/mika";
    if (pathname === prefix) return json({ profile, viewer: { isOwner: false } });
    if (pathname === prefix + "/folders") return json({ items: [folder], nextCursor: null });
    if (pathname === prefix + "/tags") return json({ tags: [{ label: "Dark", count: 3 }] });
    if (pathname === prefix + "/beats") {
      if (searchParams.get("q") === "moon") return json({ items: [inside], nextCursor: null });
      if (searchParams.get("q")) return json({ items: [], nextCursor: null });
      if (searchParams.get("tag") === "Dark") return json({ items: [loose, inside, second], nextCursor: null });
      if (searchParams.get("cursor") === "loose-next") return json({ items: [loose, second], nextCursor: null });
      return json({ items: [loose], nextCursor: "loose-next" });
    }
    if (pathname === prefix + "/folders/" + folderId) return json({ folder });
    if (pathname === prefix + "/folders/" + folderId + "/beats") return json({ items: [inside], nextCursor: null });
    if (pathname === prefix + "/beats/inside") return json({ beat: inside });
    return json({ code: "NOT_FOUND" }, 404);
  });
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("scrollTo", vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.removeItem(WEB_SESSION_MARKER_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button, a")].find(el =>
  (el.getAttribute("aria-label") ?? el.textContent) === name);
async function click(name: string) {
  const target = named(name);
  expect(target, name).toBeDefined();
  await act(async () => target!.click());
}
async function open(path: string) {
  history.replaceState(null, "", path);
  await act(async () => root.render(<WebExperience />));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector("h1")).not.toBeNull();
  });
}

describe("public profile", () => {
  it("says the plan the account is on beside its name, when the server tells it, and nothing when it does not", async () => {
    const page = (plan?: { label: string; betaTester: boolean }) => vi.fn(async () => Response.json({ profile: { ...profile, publicBeats: 0, publicFolders: 0, ...(plan ? { plan } : {}) }, viewer: { isOwner: false } }));
    vi.stubGlobal("fetch", page({ label: "Producer", betaTester: true }));
    await open("/mika");
    expect(host.querySelector("h1")?.textContent).toBe("mika");
    expect([...host.querySelectorAll(".bgp-name .bg-chip")].map(chip => chip.textContent)).toEqual(["Producer", "Beta tester"]);
    await act(async () => root.unmount());
    root = createRoot(host);
    vi.stubGlobal("fetch", page());
    await open("/mika");
    expect(host.querySelector(".bgp-name")?.textContent).toBe("mika");
  });

  it.each([false, true])("shows the identity and empty state when isOwner is %s", async isOwner => {
    const fetcher = vi.fn(async () => Response.json({
      profile: { ...profile, publicBeats: 0, publicFolders: 0 }, viewer: { isOwner },
    }));
    vi.stubGlobal("fetch", fetcher);
    await open("/mika");
    expect(host.querySelector("h1")?.textContent).toBe("mika");
    expect(host.querySelector(".bgp-hero p")?.textContent).toBe("Producer · Tokyo");
    expect(host.querySelector(".bgp-face")?.textContent).toBe("M");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("No public beats yet");
    expect(named("Back to Gallery") !== undefined).toBe(isOwner);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("canonicalizes the handle, puts piles first, opens the folder and returns via history", async () => {
    vi.stubGlobal("fetch", server());
    await open("/@MIKA");
    expect(location.pathname).toBe("/mika");
    expect([...host.querySelectorAll(".bg-card-name")].map(el => el.textContent)).toEqual(["Late nights", "City lights···"]);
    await click("Open Late nights");
    expect(location.pathname).toBe("/mika/f/" + folderId);
    expect(host.querySelector("header h1")?.textContent).toBe("Late nights");
    expect(host.querySelector("header h1 + p")?.textContent).toContain("mika · 1 beat");
    expect(host.querySelector("header h1 + p")?.textContent).not.toContain("@");
    expect(named("Play Moonlight")).toBeDefined();
    expect(named("Play City lights")).toBeUndefined();
    await act(async () => {
      await new Promise<void>(resolve => {
        window.addEventListener("popstate", () => resolve(), { once: true });
        history.back();
      });
    });
    await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("mika"));
  });

  it("searches the profile's public beats, folders included, and says when nothing matches", async () => {
    const fetch = server();
    vi.stubGlobal("fetch", fetch);
    await open("/mika");
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain("City lights"); });
    await click("Search beats");
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search beats"]')!;
    expect(input).not.toBeNull();
    const type = async (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await type("moon");
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain("Moonlight"); });
    expect(host.textContent).not.toContain("City lights");
    expect(host.textContent).not.toContain("Late nights"); // the folder pile steps aside while searching
    expect(fetch.mock.calls.some(([url]) => new URL(String(url), "https://x.invalid").searchParams.get("q") === "moon")).toBe(true);
    await type("zzz");
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain("No beats match “zzz”"); });
  });

  it("never shows stars on a public page, even if a rating arrives: they are personal", async () => {
    vi.stubGlobal("fetch", server());
    await open("/mika");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector(".bg-card")).not.toBeNull();
    });
    await click("Load more");
    expect(host.querySelectorAll(".bg-stars")).toHaveLength(0);
  });

  function signedIn() {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    vi.spyOn(webSession, "restoreBeatGalerSession").mockResolvedValue({ id: "u-visitor" } as never);
  }

  it("lets a signed-in visitor return to Gallery and request friendship once", async () => {
    signedIn();
    const fallback = server();
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/social/v1/people?")) return Response.json({ items: [{
        user: { userId: "u-mika", handle: "mika", displayName: "mika" }, relationship: "NONE",
        counts: { friends: 1 }, status: null,
      }], next: null });
      if (path.endsWith("/friends/requests")) return Response.json({ state: "PENDING", requestId: "r-1" }, { status: 201 });
      return fallback(input);
    });
    vi.stubGlobal("fetch", fetcher);
    const onNavigate = vi.fn();
    await act(async () => root.render(<PublicProfilePage route={{ handle: "mika" }} onNavigate={onNavigate} />));
    expect(host.querySelector(".bgp-hero p")?.textContent).toMatch(/ · 1 friend$/);
    await click("Back to Gallery");
    expect(onNavigate).toHaveBeenCalledWith("/gallery");
    expect(named("Send a beat")).toBeUndefined();
    await click("Add friend");
    expect(named("Requested")).toBeDefined();
    const requests = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/friends/requests"));
    expect(requests).toHaveLength(1);
    expect(JSON.parse(String(requests[0][1]?.body))).toEqual({ userId: "u-mika" });
  });

  it("opens the login gate when an anonymous visitor chooses Report", async () => {
    const fetcher = server();
    vi.stubGlobal("fetch", fetcher);
    await act(async () => { await import("../../src/features/moderation/VisitorReportObject"); });
    await open("/mika");
    await click("More options for City lights");
    expect(named("Log in")?.getAttribute("href")).toBe("/login");
    await click("Report");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Log in to report");
    });
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/public/reports"))).toBe(false);
  });

  it.each([
    ["/mika", "More options for City lights", { kind: "BEAT", handle: "mika", beatId: "loose" }, "City lights"],
    ["/mika", "Profile actions", { kind: "PROFILE", handle: "mika" }, "mika"],
    ["/mika/f/" + folderId, "Folder actions", { kind: "FOLDER", handle: "mika", folderId }, "Late nights"],
  ] as const)("reports %s via %s against the selected target", async (path, menu, target, title) => {
    signedIn();
    const fallback = server();
    const submit = vi.fn();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/public/reports")) return fallback(input);
      submit(JSON.parse(String(init?.body)));
      return Response.json({ reportId: "report-id", state: "OPEN" });
    });
    await open(path);
    await click(menu);
    await click("Report");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector('[role="dialog"] .bg-row-text b')?.textContent).toBe(title);
    });
    await click("Spam");
    await click("Submit");
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target, reason: "SPAM" }));
  });

  it("sends only a selected library beat to the friend whose profile is open", async () => {
    signedIn();
    const fallback = server();
    const send = vi.fn();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/social/v1/people?")) return Response.json({ items: [{
        user: { userId: "u-mika", handle: "mika", displayName: "mika" }, relationship: "FRIEND",
        counts: { friends: 2 }, status: null,
      }], next: null });
      if (url.endsWith("/catalog/v1/context")) return Response.json({ authority_era: "1", authority_epoch: "2", capabilities: { inboxSend: true } });
      if (url.includes("/catalog/v1/beats?")) return Response.json({ items: [
        { id: "my-beat", name: "My beat", bpm: "120", key: "A minor", playback: { fileId: "file" } },
        { id: "my-copy", name: "My saved copy", copy: {}, playback: { fileId: "copied-file" } },
      ], nextCursor: null });
      if (url.endsWith("/catalog/v1/inbox/send")) {
        send(JSON.parse(String(init?.body)), init?.headers);
        return Response.json({ recipients: 1, replay: false });
      }
      return fallback(input);
    });
    await open("/mika");
    await vi.waitFor(() => expect(named("Send a beat")).toBeDefined());
    expect(host.querySelector(".bgp-hero p")?.textContent).toMatch(/ · 2 friends$/);
    await click("Send a beat");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector(".bg-row-text b")?.textContent).toBe("My beat");
    });
    expect(host.textContent).not.toContain("My saved copy");
    expect(send).not.toHaveBeenCalled();
    await act(async () => (host.querySelector(".bg-row-text b") as HTMLElement).click());
    await click("Send to 1 friend");
    expect(send).toHaveBeenCalledExactlyOnceWith({ beatIds: ["my-beat"], toUserIds: ["u-mika"] },
      expect.objectContaining({ "X-Catalog-Era": "1", "X-Catalog-Epoch": "2", "Idempotency-Key": expect.any(String) }));
    expect(host.querySelector('[data-notice-tone="success"][role="status"]')?.textContent).toBe("Sent to Inbox");
    await click("Dismiss notice");
    expect(host.textContent).not.toContain("Sent to Inbox");
  });

  it("uses cursor pages without duplicate cards and finds folder beats by tag", async () => {
    const fetch = server();
    vi.stubGlobal("fetch", fetch);
    await open("/mika");
    await click("Load more");
    expect(host.querySelectorAll('[aria-label="Play City lights"]')).toHaveLength(1);
    expect(named("Play Drift")).toBeDefined();
    expect(fetch.mock.calls.some(([url]) => String(url).includes("cursor=loose-next"))).toBe(true);
    await click("Dark");
    expect(named("Open Late nights")).toBeUndefined();
    expect(named("Play Moonlight")).toBeDefined();
  });

  it.each(["/unknown", "/profile", "/mika/f/fo-00000000-0000-4000-8000-000000000002", "/mika/b/withdrawn"])(
    "shows the same neutral screen for %s", async path => {
      vi.stubGlobal("fetch", server());
      await open(path);
      expect(host.querySelector("h1")?.textContent).toBe("This page isn't available");
      expect(host.textContent).not.toContain("@mika");
    },
  );

  it("opens a beat by link and shows only the public author handle", async () => {
    vi.stubGlobal("fetch", server());
    await open("/mika/b/inside");
    const object = host.querySelector('[role="dialog"]');
    expect(object?.querySelector("#public-beat-heading")?.textContent).toBe("Moonlight");
    expect(object?.querySelector(".bgo-by")?.textContent).toBe("mika");
    expect(host.textContent).not.toContain("usr_");
  });

  it.each([true, false])("own page %s: Edit asks the Gallery for that beat, once; anyone else's opens Details here", async isOwner => {
    const answer = server(), onNavigate = vi.fn();
    const api = createPublicProfileApi((async (input: RequestInfo | URL) => new URL(String(input), location.origin).pathname.endsWith("/profiles/mika")
      ? Response.json({ profile, viewer: { isOwner } }) : answer(input)) as typeof fetch);
    await act(async () => root.render(<PublicProfilePage api={api} route={{ handle: "mika" }} onNavigate={onNavigate} actions={{ signedIn: true }} />));
    await click("More options for City lights");
    expect(named(isOwner ? "Details" : "Edit")).toBeUndefined();
    await click(isOwner ? "Edit" : "Details");
    if (isOwner) {
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/gallery");
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect([takeBeatEditRequest(), takeBeatEditRequest()]).toEqual(["loose", null]);
    } else {
      expect(onNavigate).not.toHaveBeenCalled();
      expect(host.querySelector('[role="dialog"] h2')?.textContent).toBe("City lights");
      expect(takeBeatEditRequest()).toBeNull();
    }
  });

  it("updates the report thumbnail when the selected beat's cover finishes loading", async () => {
    signedIn();
    vi.stubGlobal("fetch", server());
    const api = createPublicProfileApi(server());
    const onNavigate = vi.fn();
    const draw = (cover?: string) => act(async () => root.render(<PublicProfilePage api={api} route={{ handle: "mika" }}
      onNavigate={onNavigate} coverOf={id => id === loose.beatId ? cover : undefined} />));
    await draw();
    await click("More options for City lights");
    await click("Report");
    await vi.waitFor(() => expect(host.querySelector('[role="dialog"] .bg-row-text b')?.textContent).toBe(loose.name));
    const cover = `blob:${location.origin}/real-cover`;
    await draw(cover);
    expect(host.querySelector('[role="dialog"] .bg-list img')?.getAttribute("src")).toBe(cover);
  });

  it("downloads a beat inside a public folder without a session", async () => {
    const onDownload = vi.fn(async () => {});
    await act(async () => root.render(<PublicProfilePage api={createPublicProfileApi(server())}
      route={{ handle: "mika", folderId }} onNavigate={vi.fn()} actions={{ signedIn: false, onDownload }} />));
    await click("More options for Moonlight");
    await click("Download");
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(inside);
  });

  it.each([[true, "Edit"], [false, "Details"]])("own folder %s: each row has the card's menu, by «···» and by a right click", async (isOwner, first) => {
    const answer = server(), onNavigate = vi.fn(), onPlay = vi.fn();
    const api = createPublicProfileApi((async (input: RequestInfo | URL) => new URL(String(input), location.origin).pathname.endsWith("/profiles/mika")
      ? Response.json({ profile, viewer: { isOwner } }) : answer(input)) as typeof fetch);
    await act(async () => root.render(<PublicProfilePage api={api} route={{ handle: "mika", folderId }} onNavigate={onNavigate} actions={{ signedIn: true, onPlay, onSaveCopy: vi.fn(), onReport: vi.fn() }} />));
    const entries = () => [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent);
    const expected = isOwner ? [first, "Copy link"] : [first, "Copy link", "Save a copy", "Report"];
    await click("More options for Moonlight");
    expect(entries()).toEqual(expected);
    await act(async () => { host.querySelector(".bg-row")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); });
    expect(entries()).toEqual(expected);
    expect(onPlay).not.toHaveBeenCalled();
    await click(first);
    if (isOwner) expect(takeBeatEditRequest()).toBe("inside");
    else expect(host.querySelector('[role="dialog"] h2')?.textContent).toBe("Moonlight");
    await act(async () => host.querySelector<HTMLElement>(".bg-row")!.click());
    expect(onPlay).toHaveBeenCalledExactlyOnceWith(inside);
  });

  it("offers an actual login link to anonymous visitors and lets them download", async () => {
    const onDownload = vi.fn(async () => {});
    const onSaveCopy = vi.fn(async () => {});
    const api = createPublicProfileApi(server());
    const render = async (signedIn: boolean) => {
      await act(async () => root.render(<PublicProfilePage api={api} route={{ handle: "mika" }} onNavigate={vi.fn()}
        actions={{ signedIn, onDownload, onSaveCopy }} />));
      await click("More options for City lights");
    };
    await render(false);
    expect(named("Log in")?.getAttribute("href")).toBe("/login");
    expect(named("Save a copy")).toBeUndefined();
    expect(named("Download")).toBeDefined();
    await click("More options for City lights");
    await render(true);
    expect(named("Log in")).toBeUndefined();
    await click("Save a copy");
    expect(onSaveCopy).toHaveBeenCalledExactlyOnceWith(loose);
    await click("More options for City lights");
    await click("Download");
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(loose);
    await click("More options for City lights");
    await click("Details");
    await click("Save a copy");
    expect(onSaveCopy).toHaveBeenCalledTimes(2);
  });
});

it("a signed-in visitor sees Download and Save a copy for every beat", async () => {
  const bootstrap = await import("../../src/features/auth/webSessionBootstrap");
  const session = await import("../../src/features/auth/webSession");
  vi.spyOn(bootstrap, "hasPossibleWebSession").mockReturnValue(true);
  vi.spyOn(session, "restoreBeatGalerSession").mockResolvedValue({} as NonNullable<Awaited<ReturnType<typeof session.restoreBeatGalerSession>>>);
  const fallback = server();
  const api = createPublicProfileApi(async input => String(input).includes("/beats?")
    ? Response.json({ items: [inside, loose], nextCursor: null })
    : fallback(input));
  await act(async () => root.render(<PublicProfilePage api={api} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
  await click("More options for City lights");
  expect(named("Download")).toBeDefined();
  expect(named("Save a copy")).toBeDefined();
  await click("More options for City lights");
  await click("More options for Moonlight");
  expect(named("Download")).toBeDefined();
  expect(named("Save a copy")).toBeDefined();
});

/** The visitor's stack with doubles: the Worker (each read answered with 3 bytes), the lease, object URLs and the profile's server. A
 *  cover and the MASTER live in their own Telegram message (3 and 4), so a read says which one it is. */
function visitorStack(isOwner: boolean) {
  vi.stubGlobal("crypto", webcrypto);
  const worker = WebTransportWorkerClient.prototype;
  const prewarm = vi.spyOn(worker, "prewarm").mockImplementation(() => {});
  const close = vi.spyOn(worker, "shutdown").mockResolvedValue(undefined);
  const initialize = vi.spyOn(worker, "initialize").mockResolvedValue(undefined);
  vi.spyOn(worker, "verifyIdentity").mockResolvedValue(undefined);
  vi.spyOn(worker, "verifyReady").mockResolvedValue(undefined);
  const read = vi.spyOn(worker, "catalogRead").mockResolvedValue({ buffer: new Uint8Array([1, 2, 3]).buffer, totalBytes: 3 });
  const long = { low: 1, high: 0, unsigned: false };
  const expiresAt = Math.floor(Date.now() / 1000) + 900;
  const metadata = { msgId: long, nonce: long, tempAuthKeyId: long, tempSessionId: long, expiresAt };
  vi.spyOn(worker, "prepareTempAuth").mockResolvedValue({ dcId: 2, metadata,
    bind: async () => ({ authKey: new Uint8Array(256), primaryDcs: { main: { id: 2 } }, sessionState: {} }),
    destroy: async () => {},
  } as never);
  const lease = {
    mode: "galer-direct-temp-mtproto", session_id: "ds-visitor", user_id: "vs-visitor", transport_id: "tb-501", transport_user_id: "501",
    generation: 1, credential_version: 1, heartbeat_interval_ms: 60_000, heartbeat_timeout_ms: 300_000, token_rotation_enabled: false,
    lease_state: "RESERVED", temp_auth_required: true, drawers: [{ chatId: "-100123", writable: false }],
    temp_auth: { version: 1, dc_id: 2, api_id: 12345, expected_bot_id: "501", expires_at: null, binding: null },
  };
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  let urls = 0;
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:test-" + ++urls; }
    static revokeObjectURL() {}
  });
  const fallback = server();
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/profiles/mika")) return Response.json({ profile, viewer: { isOwner } });
    if (String(input).endsWith("/session")) {
      expect(init?.credentials).toBe("omit");
      const { tempAuthMetadata, visitor } = JSON.parse(String(init?.body));
      expect(visitor).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return Response.json(tempAuthMetadata ? { ...lease, lease_state: "ACTIVE", temp_auth: { ...lease.temp_auth, expires_at: expiresAt,
        binding: { perm_auth_key_id: long, encrypted_message: "AA==" } } } : lease);
    }
    if (String(input).endsWith("/session/stop")) return Response.json({ released: true });
    if (String(input).endsWith("/access")) {
      expect(init?.credentials).toBe("omit");
      const { items } = JSON.parse(String(init?.body));
      return Response.json({ items: items.map((item: { beatId: string; slotKey: string }) => ({ ...item, access: {
        fileId: `f-${item.beatId}-${item.slotKey}`, revision: "1", cacheKey: item.slotKey, plainSize: 3, plainSha256: null, mime: item.slotKey === "MASTER" ? "audio/mpeg" : "image/png",
        encryption: { scheme: BGE1_SCHEME, key: "A".repeat(43), parts: [{ partIndex: 0, plainSize: 3, cipherSize: cipherSizeOf(3),
          documentId: "1", chatId: "2", messageId: item.slotKey === "ARTWORK" ? 3 : 4, cipherSha256: "a".repeat(64) }] },
      } })) });
    }
    if (String(input).includes("/beats?")) return Response.json({ items: [
      { ...inside, artwork: { revision: "1" } }, { ...loose },
    ], nextCursor: null });
    return fallback(input);
  });
  return { fetcher, read, play, prewarm, initialize, close };
}

it.each([false, true])("plays and shows the Playbar and artwork when isOwner is %s", async isOwner => {
  const { fetcher, read, play, initialize, close } = visitorStack(isOwner);
  await act(async () => root.render(<PublicProfilePage api={createPublicProfileApi(fetcher)} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(named("Play Moonlight")?.querySelector("img")?.src).toContain("blob:test");
  });
  await click("Play Moonlight");
  await vi.waitFor(() => expect(play.mock.instances.some(audio => (audio as unknown as HTMLAudioElement).src.startsWith("blob:test"))).toBe(true));
  await vi.waitFor(async () => { await act(async () => {}); expect(host.querySelector(".bg-playbar")?.textContent).toContain("Moonlight"); });
  const playbar = (title: string) => host.querySelector<HTMLButtonElement>(`.bg-playbar button[title="${title}"]`);
  expect(playbar("Add beat")).toBeNull();
  expect(playbar("More")?.disabled).toBe(true); // no beat actions in the playbar of a profile
  await act(async () => playbar("Volume")!.click());
  const slider = host.querySelector<HTMLInputElement>('[aria-label="Volume level"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "0.5");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(slider.value).toBe("0.5"); // the slider follows the audio's real volume
  expect(read).toHaveBeenCalledTimes(2);
  expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ session_id: "ds-visitor" }));
  await click("More options for Moonlight");
  expect(named("Download")).toBeDefined();
  await click("More options for Moonlight");
  await click("More options for City lights");
  expect(named("Download")).toBeDefined();
  await act(async () => root.render(null));
  expect(close).toHaveBeenCalled();
});

// Owner (2026-12-19): «on public profiles the covers should load before the audio». The first beat's head waits for the covers on screen.
it("reads the covers on screen before the first beat's audio head", async () => {
  const { fetcher, read } = visitorStack(false);
  const answer = { buffer: new Uint8Array([1, 2, 3]).buffer, totalBytes: 3 };
  let coverIn!: () => void;
  read.mockImplementation(async input => {
    if (input.messageId === 3) await new Promise<void>(resolve => { coverIn = resolve; }); // the cover takes its time
    return answer;
  });
  await act(async () => root.render(<PublicProfilePage api={createPublicProfileApi(fetcher)} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(read.mock.calls.map(([input]) => input.messageId)).toEqual([3]);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(read.mock.calls.map(([input]) => input.messageId)).toEqual([3]); // no audio while the cover on screen is still coming
  await act(async () => coverIn());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(read.mock.calls.map(([input]) => input.messageId)).toEqual([3, 4]); // ARTWORK, then MASTER
  });
  expect(named("Play Moonlight")?.querySelector("img")?.src).toContain("blob:test");
});

it("the download engine starts with the page and the session with the profile's answer; a page that does not exist takes no place", async () => {
  const { fetcher, prewarm } = visitorStack(false);
  const answer = fetcher.getMockImplementation()!;
  let profileIn!: () => void;
  const asked = () => fetcher.mock.calls.map(([url]) => String(url).split("/profiles/")[1]);
  fetcher.mockImplementation(async (input, init) => {
    if (String(input).endsWith("/profiles/mika")) await new Promise<void>(resolve => { profileIn = resolve; });
    if (String(input).endsWith("/profiles/nobody")) return Response.json({ error: "Not found", code: "NOT_FOUND", detail: {} }, { status: 404 });
    return answer(input, init);
  });
  await act(async () => root.render(<PublicProfilePage key="mika" api={createPublicProfileApi(fetcher)} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
  expect(prewarm).toHaveBeenCalledTimes(1);
  expect(asked()).toEqual(["mika"]);
  await act(async () => profileIn());
  await vi.waitFor(async () => { await act(async () => {}); expect(asked()).toContain("mika/session"); });
  fetcher.mockClear();
  await act(async () => root.render(<PublicProfilePage key="nobody" api={createPublicProfileApi(fetcher)} route={{ handle: "nobody" }} onNavigate={vi.fn()} />));
  await act(async () => {});
  expect(host.textContent).toContain("isn't available");
  expect(asked().filter(path => path.endsWith("/session"))).toEqual([]);
});

it("Play shows that it is on its way until the beat really sounds", async () => {
  const { fetcher, play } = visitorStack(false);
  await act(async () => root.render(<PublicProfilePage api={createPublicProfileApi(fetcher)} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
  await vi.waitFor(async () => { await act(async () => {}); expect(named("Play Moonlight")).toBeDefined(); });
  await click("Play Moonlight");
  const busy = () => host.querySelector('.bg-card-cover[aria-busy="true"]')?.getAttribute("aria-label");
  expect(busy()).toMatch(/Moonlight$/);
  await vi.waitFor(async () => { await act(async () => {}); expect(host.querySelector('.bg-playbar-btn[data-tone="toggle"]')?.getAttribute("aria-busy")).toBe("true"); }, 5_000);
  const audio = play.mock.instances.at(-1) as unknown as HTMLAudioElement;
  await act(async () => { audio.dispatchEvent(new Event("playing")); });
  expect(busy()).toBeUndefined();
  expect(host.querySelector('.bg-playbar-btn[data-tone="toggle"]')?.hasAttribute("aria-busy")).toBe(false);
  await act(async () => { audio.dispatchEvent(new Event("waiting")); }); // it runs out of music: the same sign
  expect(busy()).toMatch(/Moonlight$/);
});

it("the covers of a profile already visited come from this browser, only with today's grant for that same file", async () => {
  const { createFakeIndexedDb } = await import("../helpers/fakeIndexedDb");
  vi.stubGlobal("indexedDB", createFakeIndexedDb());
  const { fetcher, read } = visitorStack(false);
  const coverReads = () => read.mock.calls.filter(([input]) => input.messageId === 3).length;
  const visit = async (key: string) => {
    await act(async () => root.render(<PublicProfilePage key={key} api={createPublicProfileApi(fetcher)} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
    await vi.waitFor(async () => { await act(async () => {}); expect(named("Play Moonlight")?.querySelector("img")?.src).toContain("blob:test"); });
  };
  await visit("first");
  expect(coverReads()).toBe(1);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await visit("second");
  expect(coverReads()).toBe(1);
  // Its owner changes the cover: another revision, read again.
  const answer = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => {
    const response = await answer(input, init);
    if (!String(input).endsWith("/access")) return response;
    return new Response((await response.text()).replaceAll('"revision":"1"', '"revision":"2"'), { status: 200 });
  });
  await visit("third");
  expect(coverReads()).toBe(2);
});

// Owner (2026-12-19): «my own profile downloads my beats again; they are the same beats my Gallery already has». The Gallery's cover
// cache (IndexedDB) is used for the owner's own covers, only for the exact file and revision of the grant and only for the signed-in owner.
it.each([
  { isOwner: true, account: "acct-1", coverReads: 0 },
  { isOwner: false, account: "acct-1", coverReads: 1 }, // the server does not say it is the owner
  { isOwner: true, account: "acct-2", coverReads: 1 }, // the cache belongs to another account
])("the owner's own covers come from this browser's Gallery cache: isOwner $isOwner, signed in as $account", async ({ isOwner, account, coverReads }) => {
  const { createFakeIndexedDb } = await import("../helpers/fakeIndexedDb");
  const { createArtworkCache } = await import("../../src/features/library/catalog/catalogArtworkCache");
  const { setActiveWebAccountId } = await import("../../src/features/auth/activeWebAccount");
  const bootstrap = await import("../../src/features/auth/webSessionBootstrap");
  const idb = createFakeIndexedDb();
  // What the Gallery stored: account | epoch | file | revision, the same bytes the grant describes (3 bytes).
  await createArtworkCache({ idb: idb as unknown as IDBFactory }).put({ key: "acct-1|7|f-inside-ARTWORK|1", account: "acct-1", beatId: "inside", blob: new Blob([new Uint8Array([9, 9, 9])]) });
  vi.stubGlobal("indexedDB", idb);
  vi.spyOn(bootstrap, "hasPossibleWebSession").mockReturnValue(true);
  vi.spyOn(webSession, "restoreBeatGalerSession").mockImplementation(async () => {
    setActiveWebAccountId(account);
    return { id: account } as NonNullable<Awaited<ReturnType<typeof webSession.restoreBeatGalerSession>>>;
  });
  const { fetcher, read } = visitorStack(isOwner);
  try {
    await act(async () => root.render(<PublicProfilePage api={createPublicProfileApi(fetcher)} route={{ handle: "mika" }} onNavigate={vi.fn()} />));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(named("Play Moonlight")?.querySelector("img")?.src).toContain("blob:test");
      expect(read.mock.calls.some(([input]) => input.messageId === 4)).toBe(true); // the head, after the covers
    });
    expect(read.mock.calls.filter(([input]) => input.messageId === 3)).toHaveLength(coverReads);
  } finally { setActiveWebAccountId(null); }
});

it("uses the same cookie-free visitor across profile session operations", async () => {
  const calls: { url: string; body: Record<string, unknown>; keepalive?: boolean }[] = [];
  const api = createPublicProfileApi(async (url, init) => {
    expect(init?.credentials).toBe("omit");
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), keepalive: init?.keepalive });
    return Response.json({}, { status: 200 });
  });
  const visitor = api.visitor("mika", new AbortController().signal);
  await visitor.session();
  await visitor.report("lease", 7000);
  await visitor.stop("lease");
  expect(calls.map(call => call.url)).toEqual(["", "/report", "/stop"].map(suffix =>
    "/beatgaler-api/catalog/v1/public/profiles/mika/session" + suffix));
  expect(calls[0].body.visitor).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(calls.every(call => call.body.visitor === calls[0].body.visitor)).toBe(true);
  expect(calls[1].body).toMatchObject({ sessionId: "lease", code: "FLOOD_WAIT", retryAfterMs: 7000 });
  expect(calls[2].keepalive).toBe(true);
});

it("prepares the first beat at once and any other only when pressed or rested on, not on every pass", () => {
  vi.useFakeTimers();
  const prepare = vi.fn();
  try {
    act(() => root.render(<PublicBeatGrid folders={[]} beats={[loose, inside, second]} actions={{ signedIn: false, onPlay: vi.fn() }}
      isOwner={false} prepare={prepare} onFolder={vi.fn()} onOpen={vi.fn()} onCopyLink={vi.fn()} onAction={vi.fn()} />));
    expect(prepare.mock.calls).toEqual([[loose]]);
    const cover = (name: string) => host.querySelector<HTMLButtonElement>(`[aria-label="Play ${name}"]`)!;
    const fire = (type: string, target: HTMLElement, relatedTarget: EventTarget | null = null) => act(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget }));
    });
    fire("pointerover", cover("Moonlight"));
    act(() => { vi.advanceTimersByTime(100); });
    fire("pointerout", cover("Moonlight"), document.body);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(prepare).toHaveBeenCalledTimes(1); // crossed on the way: nothing asked
    fire("pointerover", cover("Drift"));
    act(() => { vi.advanceTimersByTime(300); });
    expect(prepare).toHaveBeenLastCalledWith(second);
    fire("pointerdown", cover("Moonlight"));
    expect(prepare).toHaveBeenLastCalledWith(inside); // pressed: at once
    expect(prepare).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("a folder plays as one list: Play starts it, the next beat follows when one ends, and Play is then its Pause", async () => {
  const { fetcher, play } = visitorStack(false);
  const second: PublicBeat = { ...inside, beatId: "second", name: "Second light" };
  const answer = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => {
    if (String(input).includes("/beats?") || String(input).endsWith("/beats")) return Response.json({ items: [inside, second], nextCursor: null });
    if (String(input).endsWith("/folders/" + folderId)) return Response.json({ folder: { ...folder, beatCount: 2 } });
    return answer(input, init);
  });
  await act(async () => root.render(<PublicProfilePage api={createPublicProfileApi(fetcher)} route={{ handle: "mika", folderId }} onNavigate={vi.fn()} />));
  await vi.waitFor(async () => { await act(async () => {}); expect(named("Play")?.hasAttribute("disabled")).toBe(false); });
  const current = () => host.querySelector('.bg-row[aria-current="true"] b')?.textContent;
  await click("Play");
  await vi.waitFor(async () => { await act(async () => {}); expect(current()).toBe("Moonlight"); });
  const audio = play.mock.instances[0] as unknown as HTMLAudioElement;
  await vi.waitFor(() => expect(audio.src).toContain("blob:test"));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); audio.dispatchEvent(new Event("ended")); });
  expect(current()).toBe("Second light");
  Object.defineProperty(audio, "paused", { configurable: true, value: false });
  await act(async () => { audio.dispatchEvent(new Event("play")); });
  expect(named("Pause")).toBeDefined();
  expect(named("Pause Second light")).toBeDefined();
});
