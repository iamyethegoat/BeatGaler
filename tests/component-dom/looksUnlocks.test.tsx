// @vitest-environment jsdom
// Ola 8 · pendientes del dueño (19-dic): «Create profile» shows what the account already has after the Beta Hat (not a fixed order),
// every piece unlocked later gets its own screen and an Inbox notice, and the slide rows move smoothly.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateProfileFlow } from "../../src/features/looks/CreateProfileFlow";
import { PieceReveal, revealGroups, unlockedText } from "../../src/features/looks/PieceReveal";
import { UnlockLayer } from "../../src/features/looks/UnlockLayer";
import { createRowMotion } from "../../src/features/looks/SlideRow";
import { inboxRow } from "../../src/features/social/inbox/inboxRows";
import { resetPieceCache } from "../../src/features/looks/lookAssets";
import type { LookLayer, LookPiece, LooksApi, LooksMe, OwnedPiece } from "../../src/features/looks/looksApi";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const color = (c: string) => ({ kind: "COLOR" as const, color: c });
const piece = (id: string, name: string, slot: LookPiece["slot"], layer: LookPiece["layer"], asset: LookPiece["asset"] = { kind: "SVG", src: `/looks/${id}.svg` }): LookPiece => ({ id, slot, layer, name, asset });
const own = (p: LookPiece, source: string, over: Partial<OwnedPiece> = {}): OwnedPiece => ({ ...p, source, grantedAt: "2026-12-19T10:00:00.000Z", isNew: true, unlockedBy: null, ...over });
const BG = own(piece("bg-rosa", "Rosa", "BACKGROUND", "BACKGROUND", color("#FF3399")), "STARTER", { isNew: false });
const SIL = own(piece("sil-crema", "Crema", "SILHOUETTE", "SILHOUETTE", color("#F0F0D8")), "STARTER", { isNew: false });
const HAT = own(piece("hat-beta", "Beta Hat", "HAT", "HAT"), "WELCOME");
const FIRST = { metric: "BEATS_UPLOADED", target: 1 };
const EARS_L = own(piece("ears-light", "Headphones (light)", "EARS", "ACCESSORY"), "MILESTONE", { unlockedBy: FIRST, grantedAt: "2026-12-18T09:00:00.000Z" });
const EARS_D = own(piece("ears-dark", "Headphones (dark)", "EARS", "ACCESSORY"), "MILESTONE", { unlockedBy: FIRST, grantedAt: "2026-12-18T09:00:00.000Z" });
const SEASON = own(piece("hat-xmas", "Christmas hat", "HAT", "HAT"), "SEASON", { unlockedBy: { metric: "SEASON", target: 1 }, grantedAt: "2026-12-19T11:00:00.000Z" });
const layers: LookLayer[] = [
  { slot: "BACKGROUND", itemId: BG.id, asset: BG.asset }, { slot: "SILHOUETTE", itemId: SIL.id, asset: SIL.asset }, { slot: "HAT", itemId: HAT.id, asset: HAT.asset },
];
const me = (items: OwnedPiece[], over: Partial<LooksMe> = {}): LooksMe => ({
  created: true, setup: "DONE", version: "7", layers, equipped: { BACKGROUND: BG.id, SILHOUETTE: SIL.id, HAT: HAT.id }, items, locked: [], newCount: items.filter((i) => i.isNew).length,
  invite: null, ...over,
});
function fakeApi() {
  return {
    me: vi.fn(async () => me([BG, SIL, HAT])), start: vi.fn(), finish: vi.fn(), seen: vi.fn(async () => ({ seen: 1 })), claimInvite: vi.fn(), palette: vi.fn(), users: vi.fn(),
    equip: vi.fn(async (_v: string, changes: Record<string, string | null>) => ({ version: "8", layers, equipped: changes })),
  } as unknown as LooksApi & { equip: ReturnType<typeof vi.fn> };
}

let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  resetPieceCache();
  vi.stubGlobal("fetch", vi.fn(async () => new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><path d="M0 0h10v10z"/></svg>', { status: 200 })));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); sessionStorage.clear(); document.body.innerHTML = ""; });
const render = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
const press = async (label: string) => {
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label);
  expect(button, label).toBeTruthy();
  await act(async () => { button!.click(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
};
const title = () => document.querySelector(".bgl-reveal-title")?.textContent;

describe("the screens of the pieces you get", () => {
  it("one screen per piece, or per set given together (light and dark headphones); never the draw or the welcome piece; oldest first", () => {
    const groups = revealGroups([BG, SIL, HAT, SEASON, EARS_L, EARS_D], () => true);
    expect(groups.map((g) => [g.title, g.note, g.pieces.map((p) => p.id)])).toEqual([
      ["Headphones", "For uploading your first beat.", ["ears-dark", "ears-light"]],
      ["Christmas hat", "This month's piece.", ["hat-xmas"]],
    ]);
    expect(revealGroups([EARS_L, { ...EARS_D, isNew: false }], (item) => item.isNew).map((g) => g.pieces.length)).toEqual([1]);
  });
  it("says why you have it", () => {
    expect(unlockedText({ source: "WELCOME" })).toBe("For the first ones.");
    expect(unlockedText({ source: "MILESTONE", unlockedBy: { metric: "BEATS_UPLOADED", target: 10 } })).toBe("For uploading 10 beats.");
    expect(unlockedText({ source: "MILESTONE", unlockedBy: { metric: "INVITES_MONTH", target: 3 } })).toBe("For inviting 3 friends this month.");
    expect(unlockedText({ source: "GIFT" })).toBe("A gift from BeatGaler.");
  });
  it("«Put it on» wears the one you chose, then moves on", async () => {
    const api = fakeApi();
    const done = vi.fn();
    const [group] = revealGroups([EARS_L, EARS_D], () => true);
    await render(<PieceReveal group={group} layers={layers} onDone={done} onSkip={() => undefined}
      onPutOn={async (item) => { await api.equip("7", { [item.slot]: item.id }); return null; }} />);
    await press("Headphones (light)");
    await press("Put it on");
    expect(api.equip).toHaveBeenCalledWith("7", { EARS: "ears-light" });
    expect(done).toHaveBeenCalledTimes(1);
  });
  it("«Create profile» is not a fixed order: after the Beta Hat comes what the account already had (its first beat's headphones)", async () => {
    const api = fakeApi();
    const onLooks = vi.fn();
    await render(<CreateProfileFlow api={api} me={me([BG, SIL, HAT, EARS_L, EARS_D], { setup: "STARTED" })} initialStep="pieces" handle="goat" line={null}
      palette={{ tones: [], pieces: [] }} saveLine={async () => ({ handle: "goat" })} onLooks={onLooks} onFinished={() => undefined} onClose={() => undefined} />);
    expect(title()).toBe("Beta Hat");
    expect([...document.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Not now");
    await press("Put it on");
    expect(api.equip).not.toHaveBeenCalled(); // the Beta Hat was already on
    expect(title()).toBe("Headphones");
    expect(document.querySelector(".bgl-reveal-note")?.textContent).toBe("For uploading your first beat.");
    await press("Put it on");
    expect(api.equip).toHaveBeenCalledWith("7", { EARS: "ears-dark" });
    expect(onLooks).toHaveBeenCalled();
    expect(document.querySelector(".bgl-line-step")).not.toBeNull(); // then the Line
  });
  it("«Create profile» can always be left: its last step has an X and «Go to profile», and leaving does not finish it", async () => {
    const api = fakeApi();
    const [onClose, onFinished] = [vi.fn(), vi.fn()];
    await render(<CreateProfileFlow api={api} me={me([BG, SIL, HAT], { setup: "STARTED" })} initialStep="editor" handle="goat" line={null}
      palette={{ tones: [], pieces: [] }} saveLine={async () => ({ handle: "goat" })} onLooks={() => undefined} onFinished={onFinished} onClose={onClose} />);
    await press("Close");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.finish).not.toHaveBeenCalled();
    await press("Go to profile");
    expect(onFinished).toHaveBeenCalledTimes(1);
  });
  it("over the Gallery: each new piece in turn, «Not now» goes on, and the last one closes", async () => {
    const api = fakeApi();
    const onClose = vi.fn();
    const account = me([BG, SIL, HAT, EARS_L, EARS_D, SEASON]);
    await render(<UnlockLayer api={api} me={account} groups={revealGroups(account.items, (item) => item.isNew)} onLooks={() => undefined} onClose={onClose} />);
    expect(document.querySelector(".bgl-unlock-kicker")?.textContent).toBe("Unlocked · 1 of 2");
    await press("Not now");
    expect(title()).toBe("Christmas hat");
    await press("Not now");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.equip).not.toHaveBeenCalled();
  });
});

describe("the rows slide smoothly", () => {
  const row = (scrollWidth = 1000, clientWidth = 400) => { const el = { scrollLeft: 0, scrollWidth, clientWidth } as HTMLElement; return el; };
  it("a wheel notch eases toward its place instead of jumping, and notches add up", () => {
    const frames: (() => void)[] = [];
    const el = row();
    const motion = createRowMotion(el, (fn) => { frames.push(fn); return frames.length; }, () => undefined);
    motion.wheel(100);
    expect(el.scrollLeft).toBe(0); // nothing moves until the next frame
    frames.shift()!();
    expect(el.scrollLeft).toBeGreaterThan(0);
    expect(el.scrollLeft).toBeLessThan(100);
    motion.wheel(100);
    for (let i = 0; i < 200 && frames.length; i++) frames.shift()!();
    expect(el.scrollLeft).toBe(200);
    motion.wheel(5000);
    for (let i = 0; i < 400 && frames.length; i++) frames.shift()!();
    expect(el.scrollLeft).toBe(600); // never past the end
  });
  it("a drag let go keeps gliding a little and stops by itself", () => {
    const frames: (() => void)[] = [];
    const el = row(); el.scrollLeft = 100;
    createRowMotion(el, (fn) => { frames.push(fn); return frames.length; }, () => undefined).glide(20);
    let count = 0;
    while (frames.length && count < 500) { frames.shift()!(); count++; }
    expect(el.scrollLeft).toBeGreaterThan(200);
    expect(count).toBeLessThan(500);
  });
});

describe("the Inbox", () => {
  it("an unlocked or given piece is a row with its own drawing", () => {
    const notice = { seq: 3, kind: "LOOK_UNLOCK", actor: null, count: 1, unread: true, createdAt: "2026-12-19T10:00:00.000Z", updatedAt: "2026-12-19T10:00:00.000Z",
      subject: { itemId: "ears-dark", name: "Headphones (dark)", slot: "EARS", asset: { kind: "SVG", src: "/looks/ears-dark.svg" } }, actions: [] } as never;
    const unlocked = inboxRow(notice, Date.parse("2026-12-19T10:00:30.000Z"))!;
    expect([unlocked.title, unlocked.image, unlocked.actor]).toEqual([["You unlocked ", { bold: "Headphones (dark)" }], "/looks/ears-dark.svg", null]);
    const gift = inboxRow({ ...(notice as object), kind: "LOOK_GIFT", subject: { name: "Zzz", asset: { kind: "SVG", src: "https://evil.example/x.svg" } } } as never, 0)!;
    expect([gift.title, gift.image]).toEqual([["BeatGaler gave you ", { bold: "Zzz" }], undefined]);
  });
});
