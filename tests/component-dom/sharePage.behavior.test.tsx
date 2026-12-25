// @vitest-environment jsdom
// La página del visitante sin cuenta (pack y enlace de un beat) con dobles del audio y de los archivos del enlace (`shareMedia`).
// Play y una fila suenan dentro del toque; descarga de cada beat, con el dueño como autor (ID3); «Download all» en un ZIP con sus
// nombres; ocupado → aviso y reintento; ningún texto nombra al proveedor. A 390 y 1440 px de ancho: la misma página, otra hoja de estilo.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";
import { SHARE_TEXT, ShareGone, SharePackPage, ShareSkeleton } from "../../src/share/SharePackPage";
import { createShareApi, type SharePage } from "../../src/share/shareApi";
import { WEB_SESSION_MARKER_KEY } from "../../src/lib/sessionMarker";
import { stubPhoneMedia } from "./phoneMedia";
import { beat, mp3File, savedFiles, sessionDouble } from "../helpers/shareDoubles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PACK: SharePage = {
  kind: "PACK", title: "Dark pack", ownerName: "purp", expiresAt: null,
  beats: [beat("b1", "Vanta", { hasArtwork: true, files: mp3File() }), beat("b2", "Kairo", { bpm: 144, key: "G minor", files: mp3File() }), beat("b3", "Fable", { bpm: null, key: null })],
};
const LINK: SharePage = { kind: "LINK", title: "Kairo", ownerName: "purp", expiresAt: null, beats: [beat("b2", "Kairo", { bpm: 144, key: "G minor", files: mp3File() })] };

// The playbars are fetched on demand: transformed here once, so no test waits for that on a busy machine.
beforeAll(async () => { await Promise.all([import("../../src/components/Player"), import("../../src/features/phone/PhonePlayer")]); }, 60_000);

let host: HTMLDivElement;
let root: Root | null = null;
let saved: ReturnType<typeof savedFiles>;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); saved = savedFiles();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); // jsdom draws nothing: covers fall back as without a 2D context
});
afterEach(() => { act(() => root?.unmount()); root = null; host.remove(); localStorage.removeItem(WEB_SESSION_MARKER_KEY); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
async function show(page: SharePage, width = 390) {
  window.innerWidth = width;
  const double = sessionDouble(page);
  act(() => { root = createRoot(host); root.render(<SharePackPage session={double.session} />); });
  await settle();
  return double;
}
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label) as HTMLButtonElement | undefined;
const control = (title: string) => host.querySelector<HTMLButtonElement>(`.bg-playbar button[title="${title}"]`)!;
const rows = () => [...host.querySelectorAll(".bg-list > .bg-row")] as HTMLElement[];
const bytes = async (blob: Blob) => new Uint8Array(await readBlobAsArrayBuffer(blob));
const utf16 = (text: string) => [...text].flatMap((c) => [c.charCodeAt(0), 0]);
const contains = (hay: Uint8Array, needle: number[]) => hay.some((_, i) => needle.every((b, j) => hay[i + j] === b));
/** Las entradas de un ZIP, leídas de su directorio central. */
function zipEntries(zip: Uint8Array) {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  for (let at = 0; at + 4 <= zip.length; at += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) continue;
    const size = view.getUint32(at + 20, true), nameLength = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    const start = local + 30 + view.getUint16(local + 26, true);
    entries.push({ name, data: zip.subarray(start, start + size) });
  }
  return entries;
}

describe.each([390, 1440])("visitor's pack page at %ipx", (width) => {
  it("shows the pack with its owner as metadata, and Play starts the first beat inside the tap", async () => {
    const { audio, media } = await show(PACK, width);
    expect(host.querySelector("h1")?.textContent).toBe("Dark pack");
    expect(host.querySelector(".sm-head > p")?.textContent).toBe("purp · 3 beats");
    expect(rows().map((row) => row.querySelector("b")?.textContent)).toEqual(["Vanta", "Kairo", "Fable"]);
    expect(rows().map((row) => row.querySelector("small")?.textContent)).toEqual(["98 BPM · Dm", "144 BPM · Gm", ""]);
    expect(media.access).toHaveBeenCalledWith("b1", "MASTER", expect.anything()); // the first beat's head, read before the tap

    act(() => button("Play")!.click());
    expect(audio.plays).toHaveLength(1); // synchronous, inside the handler
    await settle();
    expect(audio.src).toMatch(/^blob:/);
    expect(rows()[0].getAttribute("aria-current")).toBe("true");
    expect(button("Pause")).toBeDefined();
  });

  it("each row puts its download first and the ⋮ menu at the far end", async () => {
    const { session } = sessionDouble(PACK);
    act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "fake-door", submit: vi.fn() } }} />); });
    await settle();
    const labels = (row: HTMLElement) => [...row.querySelectorAll(".sm-row-actions button")].map((b) => b.getAttribute("aria-label"));
    expect(labels(rows()[0])).toEqual(["Download Vanta", "More options for Vanta"]);
    expect(labels(rows()[2])).toEqual(["More options for Fable"]); // no MP3 ready: only the menu, still at the end
  });

  it("tapping a row plays that beat", async () => {
    const { audio, media } = await show(PACK, width);
    act(() => rows()[1].click());
    expect(audio.plays).toHaveLength(1);
    await settle();
    expect(media.access).toHaveBeenCalledWith("b2", "MASTER", expect.anything());
    expect(rows()[1].getAttribute("aria-current")).toBe("true");
    expect(rows()[0].getAttribute("aria-current")).toBeNull();
  });
});

describe("visitor's page", () => {
  it.each([LINK, { ...PACK, beats: PACK.beats.slice(0, 1) }])("a single beat ($kind): the transport is off, the menu and the volume work", async page => {
    const { session, audio } = sessionDouble(page);
    act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "door" } }} />); });
    await settle();
    act(() => button("Play")!.click());
    await vi.waitFor(async () => { await settle(); expect(control("Volume")).not.toBeNull(); });
    for (const title of ["Queue", "Shuffle", "Repeat", "Previous", "Next"]) expect(control(title).disabled).toBe(true);
    expect(host.querySelector('.bg-playbar button[title="Add beat"]')).toBeNull(); // a visitor has no library to add to
    act(() => control("More").click());
    expect([...document.querySelectorAll(".bg-playbar-menu [role=menuitem]")].map(item => item.textContent)).toEqual(["Report"]);
    act(() => control("Volume").click());
    const slider = host.querySelector<HTMLInputElement>('[aria-label="Volume level"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "0.3");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(audio.volume).toBe(0.3);
  });

  it("plays the pack queue with next, previous, shuffle and both repeat modes", async () => {
    const { audio } = await show(PACK);
    act(() => button("Play")!.click());
    await vi.waitFor(async () => { await settle(); expect(control("Queue")).not.toBeNull(); });
    const current = () => rows().findIndex(row => row.getAttribute("aria-current") === "true");
    const press = (title: string) => act(() => control(title).click());
    press("Next");
    expect(current()).toBe(1);
    press("Previous");
    expect(current()).toBe(0);
    press("Queue");
    const queue = () => [...host.querySelectorAll<HTMLButtonElement>(".bg-playbar-queue button")];
    expect(queue().map(item => item.querySelector("b")?.textContent)).toEqual(["Vanta", "Kairo", "Fable"]);
    vi.spyOn(Math, "random").mockReturnValue(0);
    press("Shuffle");
    expect(queue().map(item => item.querySelector("b")?.textContent)).toEqual(["Vanta", "Fable", "Kairo"]);
    press("Next");
    expect(current()).toBe(2);
    act(() => queue()[2].click());
    expect(current()).toBe(1);
    press("Repeat");
    press("Next");
    expect(current()).toBe(0);
    await settle();
    press("Repeat");
    const plays = audio.plays.length;
    act(() => { audio.currentTime = 2; audio.dispatchEvent(new Event("ended")); });
    expect(current()).toBe(0);
    expect(audio.currentTime).toBe(0);
    expect(audio.plays).toHaveLength(plays + 1);
    press("Volume");
    const slider = host.querySelector<HTMLInputElement>('[aria-label="Volume level"]')!;
    expect(slider).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "0.4");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(audio.volume).toBe(0.4);
  });

  it("on a phone the playbar is the phone's own, which fits the screen, and goes through the pack; the lock screen stays the audio engine's", async () => {
    const metadata = vi.fn();
    vi.stubGlobal("MediaMetadata", class { constructor(init: unknown) { metadata(init); } });
    Object.defineProperty(navigator, "mediaSession", { configurable: true, value: { metadata: null, playbackState: "none", setActionHandler: vi.fn() } });
    stubPhoneMedia();
    try {
      await show(PACK);
      act(() => button("Play")!.click());
      await vi.waitFor(async () => { await settle(); expect(button("Now playing: Vanta") ?? host.querySelector('[aria-label="Now playing: Vanta"]')).not.toBeNull(); }, 5_000);
      expect(host.querySelector(".bg-playbar")).toBeNull();
      act(() => host.querySelector<HTMLElement>('[aria-label="Now playing: Vanta"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(item => item.getAttribute("aria-label") === "Next")!.click());
      expect(rows()[1].getAttribute("aria-current")).toBe("true");
      expect(document.querySelector("#bgp-title")?.textContent).toBe("Kairo");
      expect(metadata.mock.calls.every(([init]) => init.artist === "purp")).toBe(true); // whose beat it is, never its key and BPM
      expect(metadata).toHaveBeenCalled();
    } finally { Reflect.deleteProperty(navigator, "mediaSession"); }
  });

  it("offers a download for each ready beat, writes the owner as the MP3's author and counts it", async () => {
    const { downloaded } = await show(PACK);
    expect(rows().map((row) => !!row.querySelector('[aria-label^="Download"]'))).toEqual([true, true, false]); // Fable's MASTER isn't ready
    act(() => button("Download Vanta")!.click());
    await settle();
    expect(saved.map((file) => file.filename)).toEqual(["Vanta.mp3"]);
    expect(downloaded).toHaveBeenCalledExactlyOnceWith("b1");
    const tagged = await bytes(saved[0].blob);
    expect(String.fromCharCode(...tagged.slice(0, 3))).toBe("ID3");
    expect(contains(tagged, [..."TPE1"].map((c) => c.charCodeAt(0)))).toBe(true);
    expect(contains(tagged, utf16("purp"))).toBe(true);
    expect(contains(tagged, utf16("Vanta"))).toBe(true);
  });

  it("Download all saves <title>.zip with every ready MP3 in order, each tagged and counted once", async () => {
    const { downloaded, media } = await show(PACK);
    act(() => button("Download all")!.click());
    // The zip takes as long as the machine needs: wait for it, not for a number of turns.
    await vi.waitFor(() => expect(saved).toHaveLength(1), 10_000);
    await settle();
    expect(saved.map((file) => file.filename)).toEqual(["Dark pack.zip"]);
    expect(downloaded.mock.calls).toEqual([["b1"], ["b2"]]);
    expect(media.access).not.toHaveBeenCalledWith("b3", "MASTER", expect.anything()); // a beat without a verified MASTER is left out
    const entries = zipEntries(await bytes(saved[0].blob));
    expect(entries.map((entry) => entry.name)).toEqual(["Vanta.mp3", "Kairo.mp3"]);
    for (const entry of entries) expect(String.fromCharCode(...entry.data.slice(0, 3))).toBe("ID3");
    expect(button("Download all")!.disabled).toBe(false);
  });

  it("over the phone's limit it does not try: it says to download each beat", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    const big = { ...PACK, beats: PACK.beats.map((b) => ({ ...b, files: mp3File(200 * 1024 * 1024) })) };
    const { media, downloaded } = await show(big);
    act(() => button("Download all")!.click());
    await settle();
    expect(media.download).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
    expect(downloaded).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("This pack is too big to download at once. Download each beat.");
  });

  it("busy: it says so while it tries again by itself, and the notice goes when the beat plays", async () => {
    const { busy, audio } = await show(PACK);
    act(() => button("Play")!.click());
    act(() => busy(5_000));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(SHARE_TEXT.busy);
    expect(button("Play")).toBeDefined(); // waiting is not playing yet
    act(() => { audio.dispatchEvent(new Event("playing")); });
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it("a play counts once its first second has sounded, once per beat", async () => {
    const { audio, played } = await show(PACK);
    act(() => button("Play")!.click());
    await settle();
    const at = (seconds: number) => act(() => { audio.currentTime = seconds; audio.dispatchEvent(new Event("timeupdate")); });
    at(.4);
    expect(played).not.toHaveBeenCalled();
    at(1.2);
    at(2.5);
    expect(played).toHaveBeenCalledExactlyOnceWith("b1");
  });

  it("a beat's link: its cover, name, owner · BPM · key and Play; Download", async () => {
    const { audio } = await show(LINK, 1440);
    expect(host.querySelector(".sm-cover")).not.toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe("Kairo");
    expect(host.querySelector(".sm-head > p")?.textContent).toBe("purp · 144 BPM · Gm");
    act(() => button("Download")!.click());
    await settle();
    expect(saved.map(file => file.filename)).toEqual(["Kairo.mp3"]);
    act(() => button("Play")!.click());
    expect(audio.plays).toHaveLength(1);
  });

  it("brand on top: BeatGaler leads to the Landing, with Log in and Sign up", async () => {
    await show(PACK);
    const links = [...host.querySelectorAll(".sm-brand a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([["beat galerBeta", "/"], ["Log in", "/login"], ["Sign up", "/signup"]]);
  });

  it("brand on top with a session in this browser: no Log in or Sign up, Open Gallery instead", async () => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    await show(LINK);
    const links = [...host.querySelectorAll(".sm-brand a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([["beat galerBeta", "/"], ["Open Gallery", "/gallery"]]);
  });

  it("brand on top: a session that begins in another tab (Report's log in) takes the place of Log in when the page comes back", async () => {
    await show(PACK);
    expect(host.querySelector('.sm-brand a[href="/login"]')).not.toBeNull();
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(host.querySelector('.sm-brand a[href="/login"]')).toBeNull();
    expect(host.querySelector('.sm-brand a[href="/gallery"]')?.textContent).toBe("Open Gallery");
  });

  it("no text names the storage provider", async () => {
    const { busy } = await show(PACK);
    act(() => busy(5_000));
    const texts = [host.textContent ?? ""];
    act(() => root?.unmount());
    for (const view of [<ShareGone key="gone" text={SHARE_TEXT.unavailable} />, <ShareGone key="failed" text={SHARE_TEXT.failed} onRetry={() => {}} />, <ShareSkeleton key="skel" kind="pack" />]) {
      texts.push(renderToStaticMarkup(view));
    }
    root = null;
    for (const text of texts) expect(text).not.toMatch(/telegram/i);
  });

  it.each([PACK, LINK])("reports from an overlay without navigating for $kind", async page => {
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    const { session } = sessionDouble(page);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ reportId: "rp-fake", state: "OPEN" }, { status: 201 }));
    const { reportContent: submit } = createShareApi({ token: "fake-door", visitor: "fake-visitor", fetchImpl });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "fake-door", submit } }} />); });
    await settle();
    if (page.kind === "PACK") act(() => button("More options for Vanta")!.click());
    act(() => button("Report")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[aria-label="Report"]')).not.toBeNull(); });
    const sworn = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => sworn.click());
    act(() => button("Submit")!.click());
    await settle();
    expect(fetchImpl).toHaveBeenCalledWith("/beatgaler-api/catalog/v1/public/reports", expect.objectContaining({ credentials: "same-origin" }));
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ target: { kind: "BEAT", doorToken: "fake-door", beatId: page.beats[0].beatId },
      reason: "COPYRIGHT", sworn: true, evidence: [], details: "" });
    expect(open).not.toHaveBeenCalled();
    expect(host.querySelector("h1")?.textContent).toBe(page.title);
  });

  it("an anonymous visitor is asked to log in before the report form, and nothing is sent", async () => {
    const { session } = sessionDouble(PACK);
    const submit = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "fake-door", submit } }} />); });
    await settle();
    act(() => button("More options for Vanta")!.click());
    act(() => button("Report")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[aria-label="Log in to report"]')).not.toBeNull(); });
    expect(button("Submit")).toBeUndefined();
    expect(host.querySelector('[role="switch"]')).toBeNull();
    act(() => button("Continue with email")!.click());
    expect(open).toHaveBeenCalledWith("/login?method=email", "_blank", "noopener");
    expect(submit).not.toHaveBeenCalled();
  });
});

it.each(["PACK", "LINK"] as const)("opens a separate save prompt in %s", async kind => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const { session } = sessionDouble({ ...PACK, kind, ownerId: "share:opaque", beats: kind === "PACK" ? PACK.beats : [PACK.beats[0]] });
  act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "a_b-c" } }} />); });
  await settle();
  if (kind === "PACK") {
    expect(button("Save a copy")).toBeUndefined();
    act(() => button("More options for Fable")!.click());
    expect(button("Save a copy")).toBeDefined();
    act(() => button("More options for Fable")!.click());
    act(() => button("More options for Vanta")!.click());
  }
  act(() => button("Save a copy")!.click());
  expect(open).toHaveBeenCalledWith("/save#door=a_b-c&owner=share%3Aopaque&beat=b1", "_blank", "noopener,noreferrer");
});

// Owner (2026-12-19): «opening a shared Quick Pack it looks without covers». The pile showed 3 random beats of the whole pack while only the
// first 3 covers were asked at once: a long pack's pile waited for rows far below. And the first beat's audio head went ahead of the covers.
describe("a long Quick Pack: covers first", () => {
  const LONG: SharePage = { kind: "PACK", title: "Long pack", ownerName: "purp", expiresAt: null,
    beats: Array.from({ length: 20 }, (_, i) => beat(`b${i + 1}`, `Beat ${i + 1}`, { hasArtwork: true, files: mp3File() })) };
  /** Rows never come into view (a long list on a phone): only what the page asks at once is asked. */
  class OffScreen { observe() {} disconnect() {} }

  it("the pile's three covers are the first ones asked, and they are shown without scrolling", async () => {
    vi.stubGlobal("IntersectionObserver", OffScreen);
    const { media } = await show(LONG);
    const pile = [...host.querySelectorAll<HTMLImageElement>(".bg-pile img")];
    expect(pile).toHaveLength(3);
    expect(pile.every((img) => img.src.startsWith("blob:art-"))).toBe(true);
    const shown = pile.map((img) => img.src.replace("blob:art-", ""));
    expect(media.artworkUrl.mock.calls.slice(0, 3).map(([id]) => id).sort()).toEqual([...shown].sort());
    // Among the first 12 with a cover: the ones whose grant came with `open`.
    expect(shown.every((id) => Number(id.slice(1)) <= 12)).toBe(true);
  });

  it("the first beat's head is read only after the covers on screen, and a tap before that plays at once", async () => {
    vi.stubGlobal("IntersectionObserver", OffScreen);
    window.innerWidth = 390;
    const double = sessionDouble(LONG);
    let coversIn!: () => void;
    double.media.artworkIdle.mockImplementation(() => new Promise<void>((resolve) => { coversIn = resolve; }));
    act(() => { root = createRoot(host); root.render(<SharePackPage session={double.session} />); });
    await settle();
    const masters = () => double.media.access.mock.calls.filter(([, slot]) => slot === "MASTER");
    expect(double.media.artworkIdle).toHaveBeenCalledWith(1_500);
    expect(double.media.artworkUrl.mock.invocationCallOrder[0]).toBeLessThan(double.media.artworkIdle.mock.invocationCallOrder[0]);
    expect(masters()).toHaveLength(0); // nothing of the audio yet
    act(() => coversIn());
    await settle();
    expect(masters().map(([id]) => id)).toEqual(["b1"]);

    // A tap never waits for the covers.
    act(() => root?.unmount()); root = null;
    const early = sessionDouble(LONG);
    early.media.artworkIdle.mockImplementation(() => new Promise<void>(() => {}));
    act(() => { root = createRoot(host); root.render(<SharePackPage session={early.session} />); });
    await settle();
    act(() => button("Play")!.click());
    expect(early.audio.plays).toHaveLength(1);
    expect(early.media.access).toHaveBeenCalledWith("b1", "MASTER", expect.anything());
  });
});
