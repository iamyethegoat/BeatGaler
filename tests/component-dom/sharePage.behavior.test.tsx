// @vitest-environment jsdom
// Ola 3 · W5: la página del visitante sin cuenta (pack y enlace de un beat) con dobles del audio y de los archivos del enlace (`shareMedia`).
// Play y una fila suenan dentro del toque; descargas solo de lo permitido, con el dueño como autor (ID3); «Download all» en un ZIP con sus
// nombres; ocupado → aviso y reintento; ningún texto nombra al proveedor. A 390 y 1440 px de ancho: la misma página, otra hoja de estilo.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";
import { SHARE_TEXT, ShareGone, SharePackPage, ShareSkeleton } from "../../src/share/SharePackPage";
import type { SharePage } from "../../src/share/shareApi";
import { beat, mp3File, savedFiles, sessionDouble } from "../helpers/shareDoubles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PACK: SharePage = {
  kind: "PACK", title: "Dark pack", ownerName: "purp", expiresAt: null, downloads: true,
  beats: [beat("b1", "Vanta", { hasArtwork: true, files: mp3File() }), beat("b2", "Kairo", { bpm: 144, key: "G minor", files: mp3File() }), beat("b3", "Fable", { bpm: null, key: null })],
};
const LINK: SharePage = { kind: "LINK", title: "Kairo", ownerName: "purp", expiresAt: null, downloads: false, beats: [beat("b2", "Kairo", { bpm: 144, key: "G minor" })] };

let host: HTMLDivElement;
let root: Root | null = null;
let saved: ReturnType<typeof savedFiles>;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); saved = savedFiles();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); // jsdom draws nothing: covers fall back as without a 2D context
});
afterEach(() => { act(() => root?.unmount()); root = null; host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
async function show(page: SharePage, width = 390) {
  window.innerWidth = width;
  const double = sessionDouble(page);
  act(() => { root = createRoot(host); root.render(<SharePackPage session={double.session} />); });
  await settle();
  return double;
}
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label) as HTMLButtonElement | undefined;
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
  it("offers a download only for the beats whose MP3 the owner allows, writes the owner as the MP3's author and counts it", async () => {
    const { downloaded } = await show(PACK);
    expect(rows().map((row) => !!row.querySelector('[aria-label^="Download"]'))).toEqual([true, true, false]);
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

  it("without downloads allowed there is no download at all", async () => {
    await show({ ...PACK, downloads: false });
    expect(host.querySelector('[aria-label^="Download"]')).toBeNull();
  });

  it("Download all saves <title>.zip with every allowed MP3 in order, each tagged and counted once", async () => {
    const { downloaded } = await show(PACK);
    act(() => button("Download all")!.click());
    await settle();
    expect(saved.map((file) => file.filename)).toEqual(["Dark pack.zip"]);
    expect(downloaded.mock.calls).toEqual([["b1"], ["b2"]]);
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

  it("a beat's link: its cover, name, owner · BPM · key and Play; Download only if the owner turned it on", async () => {
    const { audio } = await show(LINK, 1440);
    expect(host.querySelector(".sm-cover")).not.toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe("Kairo");
    expect(host.querySelector(".sm-head > p")?.textContent).toBe("purp · 144 BPM · Gm");
    expect(button("Download")).toBeUndefined();
    act(() => button("Play")!.click());
    expect(audio.plays).toHaveLength(1);
    act(() => root?.unmount()); root = null;
    await show({ ...LINK, downloads: true, beats: [{ ...LINK.beats[0], files: mp3File() }] });
    expect(button("Download")).toBeDefined();
  });

  it("brand on top: BeatGaler leads to the Landing, with Log in and Sign up", async () => {
    await show(PACK);
    const links = [...host.querySelectorAll(".sm-brand a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([["beat galer", "/"], ["Log in", "/login"], ["Sign up", "/signup"]]);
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

  it("Report opens the main Web in another tab with the door and the beat in the fragment, and loads no moderation code", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const cover = `blob:${location.origin}/public-cover`;
    for (const [page, expected] of [[PACK, ["b1", "b2", "b3"]], [LINK, ["b2"]]] as const) {
      act(() => root?.unmount()); root = null; open.mockClear();
      const double = await show(page);
      double.session.report = { doorToken: "door token/1" };
      double.media.artworkUrl.mockResolvedValue(cover);
      act(() => root?.unmount()); root = createRoot(host);
      act(() => root!.render(<SharePackPage session={double.session} />));
      await settle();
      const reports = [...host.querySelectorAll("button")].filter((b) => b.textContent === "Report");
      expect(reports).toHaveLength(expected.length);
      act(() => reports[0].click());
      expect(open).toHaveBeenCalledTimes(1);
      const [target, tab, options] = open.mock.calls[0];
      const url = new URL(target!, location.origin);
      expect(url.origin + url.pathname + url.search).toBe(`${location.origin}/report`);
      expect(Object.fromEntries(new URLSearchParams(url.hash.slice(1)))).toEqual({
        door: "door token/1", beat: expected[0], title: page.beats[0].name, by: page.ownerName,
        ...(page.beats[0].hasArtwork && { cover }),
      });
      expect([tab, options]).toEqual(["_blank", "noopener,noreferrer"]);
    }
  });

  it("hands off the artwork request when Report is opened before the cover loads", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { session, media } = sessionDouble({ ...LINK, beats: [{ ...LINK.beats[0], hasArtwork: true }] });
    media.artworkUrl.mockReturnValue(new Promise(() => {}));
    act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "door-token" } }} />); });
    const report = [...host.querySelectorAll("button")].find(button => button.textContent === "Report");
    act(() => report!.click());
    const target = new URL(open.mock.calls[0][0]!, location.origin);
    expect(new URLSearchParams(target.hash.slice(1)).get("artwork")).toBe("1");
  });
});

it.each(["PACK", "LINK"] as const)("opens a separate save prompt only for downloadable beats in %s", async kind => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const { session } = sessionDouble({ ...PACK, kind, ownerId: "share:opaque", beats: kind === "PACK" ? PACK.beats : [PACK.beats[0]] });
  act(() => { root = createRoot(host); root.render(<SharePackPage session={{ ...session, report: { doorToken: "a_b-c" } }} />); });
  await settle();
  const saves = [...host.querySelectorAll("button")].filter(b => b.textContent === "Save a copy");
  expect(saves).toHaveLength(kind === "PACK" ? 2 : 1);
  act(() => saves[0].click());
  expect(open).toHaveBeenCalledWith("/save#door=a_b-c&owner=share%3Aopaque&beat=b1", "_blank", "noopener,noreferrer");
});
