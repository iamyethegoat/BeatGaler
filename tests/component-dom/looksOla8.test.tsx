// @vitest-environment jsdom
// Ola 8: the BeatGaler picture (layers drawn back to front), its editor (tabs only for what the account has, pieces change the picture at
// once, at most 2 accessories, only the changes are sent; «My profile» has the same pieces: myProfile.behavior.test.tsx), invite links (kept from /i/<@>, claimed once) and «Create profile»'s wheel.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProfileLook } from "../../src/features/looks/ProfileLook";
import { LookEditor, goalText, pieceLayers } from "../../src/features/looks/LookEditor";
import { InvitePanel, inviteGoals } from "../../src/features/looks/InvitePanel";
import { previewLayers, type LookLayer, type LookPiece, type LooksApi, type LooksMe } from "../../src/features/looks/looksApi";
import { captureInviteLink, claimPendingInvite, inviteHandleOf, pendingInvite } from "../../src/features/looks/inviteLink";
import { ROLL_TOTAL_MS, rollPlan, rollPosition, wallPictures } from "../../src/features/looks/CreateProfileFlow";
import { nearLimit } from "../../src/features/billing/NearLimitNotice";
import { resetPieceCache, scopeIds } from "../../src/features/looks/lookAssets";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const color = (c: string) => ({ kind: "COLOR" as const, color: c });
const piece = (id: string, slot: LookPiece["slot"], layer: LookPiece["layer"], asset: LookPiece["asset"] = { kind: "SVG", src: `/looks/${id}.svg` }): LookPiece => ({ id, slot, layer, name: id, asset });
const own = (p: LookPiece, isNew = false) => ({ ...p, source: "STARTER", grantedAt: "2026-12-19T00:00:00.000Z", isNew });
const BG = piece("bg-naranja", "BACKGROUND", "BACKGROUND", color("#FF6600"));
const BG2 = piece("bg-rosa", "BACKGROUND", "BACKGROUND", color("#FF3399"));
const SIL = piece("sil-azul-marino", "SILHOUETTE", "SILHOUETTE", color("#003366"));
const HAT = piece("hat-beta", "HAT", "HAT");
const EARS = piece("ears-dark", "EARS", "ACCESSORY");
const EYES = piece("eyes-shades", "EYES", "ACCESSORY");
const NECK = piece("neck-chain", "NECK", "ACCESSORY");

function makeMe(over: Partial<LooksMe> = {}): LooksMe {
  const layers: LookLayer[] = [
    { slot: "BACKGROUND", itemId: BG.id, asset: BG.asset }, { slot: "SILHOUETTE", itemId: SIL.id, asset: SIL.asset }, { slot: "HAT", itemId: HAT.id, asset: HAT.asset },
  ];
  return {
    created: true, setup: "DONE", version: "4", layers, equipped: { BACKGROUND: BG.id, SILHOUETTE: SIL.id, HAT: HAT.id },
    items: [own(BG), own(BG2), own(SIL), own(HAT), own(EARS, true), own(EYES), own(NECK)], newCount: 1,
    locked: [{ milestoneId: "INVITE_3", metric: "INVITES_MONTH", target: 3, progress: 1, resetsAt: "2027-01-01T00:00:00.000Z", items: [piece("hat-spikes", "HAT", "HAT")] }],
    invite: { handle: "goat_host", joined: 1, month: "2026-12", joinedThisMonth: 1, resetsAt: "2027-01-01T00:00:00.000Z", tiers: [], pending: 2, qualify: { verifiedEmail: true, beats: 5 } },
    ...over,
  };
}
function fakeApi(): LooksApi & { equip: ReturnType<typeof vi.fn>; seen: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn> } {
  return {
    me: vi.fn(), start: vi.fn(), finish: vi.fn(async () => ({ setup: "DONE" as const })), seen: vi.fn(async () => ({ seen: 1 })), claimInvite: vi.fn(), palette: vi.fn(), users: vi.fn(),
    equip: vi.fn(async (_version: string, changes: Record<string, string | null>) => ({ version: "5", layers: [], equipped: changes })),
  } as never;
}

let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  resetPieceCache();
  vi.stubGlobal("fetch", vi.fn(async () => new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><script>bad()</script><path id="p" fill="currentColor" onclick="x()" d="M0 0h10v10z"/><use href="https://evil.example/x.svg#a"/></svg>', { status: 200 })));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); localStorage.clear(); });
const render = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const click = async (el: Element | null) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).click(); }); };

describe("ProfileLook", () => {
  it("draws the layers back to front inside a circle, and a hat file inline without scripts, handlers or outside links", async () => {
    await render(<ProfileLook layers={makeMe().layers} size={120} label="Your picture" />);
    const svg = host.querySelector("svg.bgl-look")!;
    expect(svg.getAttribute("aria-label")).toBe("Your picture");
    expect(svg.querySelector('[data-slot="BACKGROUND"] rect')!.getAttribute("fill")).toBe("#FF6600");
    expect(Array.from(svg.querySelectorAll('[data-slot="SILHOUETTE"] circle')).map((c) => c.getAttribute("r"))).toEqual(["360", "180"]);
    const hat = svg.querySelector('[data-piece="/looks/hat-beta.svg"]')!;
    expect(hat.getAttribute("color")).toBe("#003366"); // tint HEAD = the silhouette's colour
    expect(hat.innerHTML).not.toMatch(/script|onclick|evil\.example/);
    expect(hat.querySelector("path")!.id).toMatch(/^p-/); // ids scoped per copy
  });
  it("under 40 px draws only background, silhouette, head piece and hat", async () => {
    const layers = previewLayers(makeMe().layers, { EARS });
    await render(<ProfileLook layers={layers} size={28} />);
    expect(host.querySelector('[data-piece="/looks/ears-dark.svg"]')).toBeNull();
    expect(host.querySelector('[data-piece="/looks/hat-beta.svg"]')).not.toBeNull();
  });
  it("with no layers shows the plain person", async () => {
    await render(<ProfileLook layers={[]} size={44} />);
    expect(host.querySelector("svg")!.hasAttribute("data-empty")).toBe(true);
  });
  it("scopes ids, url() and href references", () => {
    expect(scopeIds('<a id="x"/><b fill="url(#x)"/><use href="#x"/>', "s1")).toBe('<a id="x-s1"/><b fill="url(#x-s1)"/><use href="#x-s1"/>');
  });
});

describe("LookEditor", () => {
  const goToProfile = () => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Go to profile")!;
  it("shows tabs only for the layers the account has, changes the picture at once and keeps only what changed", async () => {
    const api = fakeApi(); const onSaved = vi.fn();
    await render(<LookEditor api={api} me={makeMe()} handle="goat_host" onSaved={onSaved} onFinished={() => {}} onStale={() => {}} />);
    const tabs = Array.from(host.querySelectorAll('.bgl-tab')).map((b) => b.textContent);
    expect(tabs).toEqual(["Background", "Silhouette", "Hat", "Accessories"]);
    expect(api.seen).toHaveBeenCalledTimes(1); // the new piece's dot goes out
    await click(host.querySelector('button[aria-label="bg-rosa"]'));
    expect(host.querySelector('.bgl-editor-look [data-slot="BACKGROUND"] rect')!.getAttribute("fill")).toBe("#FF3399");
    await click(goToProfile());
    expect(api.equip).toHaveBeenCalledWith("4", { BACKGROUND: "bg-rosa" });
    expect(onSaved).toHaveBeenCalled();
  });
  it("takes a hat off with «None» and allows at most 2 accessories", async () => {
    const api = fakeApi();
    await render(<LookEditor api={api} me={makeMe()} handle="goat_host" onSaved={() => {}} onFinished={() => {}} onStale={() => {}} />);
    await click(Array.from(host.querySelectorAll(".bgl-tab")).find((b) => b.textContent === "Hat")!);
    await click(host.querySelector('button[aria-label="None"]'));
    await click(Array.from(host.querySelectorAll(".bgl-tab")).find((b) => b.textContent === "Accessories")!);
    await click(host.querySelector('button[aria-label="ears-dark"]'));
    await click(host.querySelector('button[aria-label="eyes-shades"]'));
    await click(host.querySelector('button[aria-label="neck-chain"]'));
    expect(host.querySelector('[role="alert"]')!.textContent).toMatch(/Up to 2 accessories/);
    await click(goToProfile());
    expect(api.equip).toHaveBeenCalledWith("4", { HAT: null, EARS: "ears-dark", EYES: "eyes-shades" });
  });
  it("as the last step of «Create profile», «Go to profile» finishes; with nothing changed the picture is not written", async () => {
    const api = fakeApi(); const onFinished = vi.fn();
    await render(<LookEditor api={api} me={makeMe({ setup: "STARTED" })} handle="goat_host" onSaved={() => {}} onFinished={onFinished} onStale={() => {}} />);
    await click(goToProfile());
    expect(api.equip).not.toHaveBeenCalled();
    expect(api.finish).toHaveBeenCalledTimes(1);
    expect(onFinished).toHaveBeenCalled();
  });
  it("a picture that could not be kept does not finish «Create profile»", async () => {
    const api = fakeApi(); const onFinished = vi.fn();
    api.equip.mockRejectedValueOnce(new Error("offline"));
    await render(<LookEditor api={api} me={makeMe({ setup: "STARTED" })} handle="goat_host" onSaved={() => {}} onFinished={onFinished} onStale={() => {}} />);
    await click(host.querySelector('button[aria-label="bg-rosa"]'));
    await click(goToProfile());
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't save. Try again.");
    expect(api.finish).not.toHaveBeenCalled();
    expect(onFinished).not.toHaveBeenCalled();
  });
  it("shows the month's goals with their progress, and no invite link", async () => {
    await render(<LookEditor api={fakeApi()} me={makeMe()} handle="goat_host" onSaved={() => {}} onFinished={() => {}} onStale={() => {}} />);
    expect(host.querySelector(".bgl-goal")!.textContent).toContain("Invite 3 friends this month");
    expect(host.querySelector(".bgl-goal em")!.textContent).toBe("1/3");
    expect(host.textContent).not.toContain("beatgaler.com/i/");
  });
  it("inviting shows the months earned as two digits, what inviting gives, the counts and the link to copy or share", async () => {
    const invite = { ...makeMe().invite!, joined: 5, paid: 2, monthsEarned: 2 };
    const writeText = vi.fn(async () => {}); const share = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await render(<InvitePanel invite={invite} handle="goat_host" />);
    expect(host.querySelector(".bgl-inv-label")!.textContent).toBe("Months earned");
    expect(Array.from(host.querySelectorAll(".bgl-inv-count b")).map((digit) => digit.textContent)).toEqual(["0", "2"]);
    expect(host.querySelector(".bgl-inv-count")!.getAttribute("aria-label")).toBe("2 free months earned");
    expect(host.querySelector("h3")!.textContent).toBe("Refer friends and earn free months");
    expect(Array.from(host.querySelectorAll(".bgl-inv-how")).map((row) => row.textContent)).toEqual(["Give a friend a free monthWhen they join with your link",
      "You get a free monthWhen a friend subscribesThey count once they verify their email and upload 5 beats"]);
    expect(host.querySelector(".bgl-inv-numbers")!.textContent).toBe("5 invited · 2 subscribed");
    expect(host.querySelector(".bgl-inv-link span")!.textContent).toBe("beatgaler.com/i/goat_host");
    const button = (text: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text)!;
    await click(button("Copy"));
    expect(writeText).toHaveBeenCalledWith("https://beatgaler.com/i/goat_host");
    expect(button("Copied")).toBeTruthy();
    // Without a share sheet (a computer) «Share invite» copies; with one (a phone) it opens it.
    await click(button("Share invite"));
    expect(writeText).toHaveBeenCalledTimes(2);
    Object.defineProperty(navigator, "share", { configurable: true, value: share });
    await click(button("Share invite"));
    expect(share).toHaveBeenCalledWith({ url: "https://beatgaler.com/i/goat_host" });
    delete (navigator as { share?: unknown }).share;
  });
  it("inviting also shows the profile pieces inviting unlocks, with their progress, and nothing else", async () => {
    const beats = { milestoneId: "BEATS_10", metric: "BEATS_UPLOADED", target: 10, progress: 4, items: [HAT] };
    const goals = inviteGoals([...makeMe().locked, beats]);
    expect(goals.map((goal) => goal.milestoneId)).toEqual(["INVITE_3"]);
    await render(<InvitePanel invite={makeMe().invite!} handle="goat_host" goals={goals} />);
    expect(host.querySelector(".bgl-inv-goals .bgl-label")!.textContent).toBe("Unlock by inviting");
    expect(host.querySelector(".bgl-goal")!.textContent).toContain("Invite 3 friends this month");
    expect(host.querySelector(".bgl-goal em")!.textContent).toBe("1/3");
    await render(<InvitePanel invite={makeMe().invite!} handle="goat_host" />);
    expect(host.querySelector(".bgl-inv-goals")).toBeNull();
  });
  it("an older answer without the new counts reads as nothing earned yet", async () => {
    await render(<InvitePanel invite={makeMe().invite!} handle="goat_host" />);
    expect(Array.from(host.querySelectorAll(".bgl-inv-count b")).map((digit) => digit.textContent)).toEqual(["0", "0"]);
    expect(host.querySelector(".bgl-inv-numbers")!.textContent).toBe("1 invited · 0 subscribed");
  });
  it("a piece alone sits on a plain silhouette; a light one on a dark silhouette", () => {
    expect(pieceLayers(HAT).map((l) => l.slot)).toEqual(["BACKGROUND", "SILHOUETTE", "HAT"]);
    const light = pieceLayers(piece("ears-light", "EARS", "ACCESSORY"));
    expect(light[1].asset).toEqual(color("#16161A"));
    expect(goalText({ metric: "BEATS_UPLOADED", target: 1 })).toBe("Upload your first beat");
  });
});

describe("invite links", () => {
  it("keeps the @ of /i/<@> and goes on to the start", () => {
    const replaceState = vi.fn();
    expect(captureInviteLink({ pathname: "/i/Goat.Beats" }, { replaceState })).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(pendingInvite()).toBe("goat.beats");
    expect(captureInviteLink({ pathname: "/p/goat" }, { replaceState })).toBe(false);
    expect(inviteHandleOf("/i/../x")).toBeNull();
  });
  it("claims once; a refusal that will not change forgets it, a network error keeps it", async () => {
    captureInviteLink({ pathname: "/i/goat_host" }, { replaceState: () => {} });
    expect(await claimPendingInvite(async () => { throw new Error("offline"); })).toBe("kept");
    expect(await claimPendingInvite(async () => { throw new CatalogApiError(409, "INVITE_NOT_VALID", "no"); })).toBe("dropped");
    expect(await claimPendingInvite(async () => ({}))).toBe("none");
    captureInviteLink({ pathname: "/i/goat_host" }, { replaceState: () => {} });
    const claim = vi.fn(async () => ({ claimed: true }));
    expect(await claimPendingInvite(claim)).toBe("claimed");
    expect(claim).toHaveBeenCalledWith("goat_host");
  });
  it("an invite older than 14 days is forgotten", () => {
    localStorage.setItem("beatgaler.invite.v1", JSON.stringify({ handle: "goat_host", at: Date.now() - 15 * 24 * 3_600_000 }));
    expect(pendingInvite()).toBeNull();
  });
});

describe("Create profile", () => {
  it("the wheel slows down, misses a little (past or short) and settles exactly on the result", () => {
    for (let seed = 1; seed < 40; seed++) {
      const plan = rollPlan(seed);
      expect(rollPosition(0, plan)).toBe(0);
      expect(Math.abs(plan.miss)).toBeGreaterThan(0.25);
      expect(rollPosition(ROLL_TOTAL_MS, plan)).toBeCloseTo(plan.lead, 6);
      const steps = [1000, 2000, 3000, 4000].map((t) => rollPosition(t, plan));
      expect(steps[1] - steps[0]).toBeGreaterThan(steps[3] - steps[2]); // slower and slower
    }
  });
  it("the wall is made of example pictures, never the same tone twice in one picture", () => {
    const palette = { tones: [{ tone: "a", background: "#111111", silhouette: "#EEEEEE" }, { tone: "b", background: "#222222", silhouette: "#DDDDDD" }], pieces: [HAT] };
    const wall = wallPictures(palette, 30, 7);
    expect(wall).toHaveLength(30);
    expect(wallPictures(palette, 30, 7)).toEqual(wall);
    for (const layers of wall) expect(layers[0].asset).not.toEqual(layers[1].asset);
  });
});

describe("near the plan's limit", () => {
  it("shows from 80% of the beats on", () => {
    const plan = { quotas: { max_beats: 100 } } as never;
    expect(nearLimit(plan, 79)).toBeNull();
    expect(nearLimit(plan, 80)).toEqual({ used: 80, max: 100 });
    expect(nearLimit({ quotas: { max_beats: null } } as never, 5000)).toBeNull();
  });
});
