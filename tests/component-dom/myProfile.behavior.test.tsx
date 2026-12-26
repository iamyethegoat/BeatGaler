// @vitest-environment jsdom
// «My profile» (owner, 23-dic): one window for the picture and its pieces, the name as Discord shows
// it (the number is the account's and is never written), the line, inviting and the way to the public gallery, with one
// Save that shows only once something changed; the row in Settings → Account opens it. The @ is checked while it is written,
// is written with its precondition (If-None-Match: * the first time, If-Match W/"p-<v>" afterwards) and every refusal of the
// server is said where it belongs. Nothing is drawn and nothing is asked unless the server announces capabilities.profile.
// The routes are a double that follows the contract.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { MyProfile, type MyProfileLook } from "../../src/features/profile/MyProfile";
import { handleParts, memberName } from "../../src/features/profile/memberName";
import { requestBeatEdit, requestMyProfile, takeMyProfileRequest } from "../../src/features/profile/galleryIntent";
import { createMyProfileApi, type MyProfile as Profile } from "../../src/features/profile/myProfileApi";
import type { LookLayer, LookPiece, LooksApi, LooksMe } from "../../src/features/looks/looksApi";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { json, foldersProfileServer, profileOf } from "../helpers/foldersProfileFakeServer";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BASE = "https://cloud.invalid/api";
const CHECK_MS = 400;

let roots: Root[] = [];
beforeEach(() => {
  // Nothing here may reach a real service: whatever is not the catalog's doubles is refused.
  vi.stubGlobal("fetch", vi.fn(async () => json(503, {})));
});
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const wait = async (ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); await flush(4); };
function mount(node: React.ReactNode) { const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el); roots.push(root); act(() => root.render(node)); return el; }
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const byText = (text: string, scope: ParentNode = document) => buttons(scope).find((b) => b.textContent?.trim() === text);
const menuItem = (label: string) => buttons().find((b) => b.getAttribute("role") === "menuitem" && b.textContent?.startsWith(label));
const press = (node: Element | null | undefined) => { expect(node).toBeTruthy(); act(() => (node as HTMLElement).click()); };
const shownAt = (scope: ParentNode) => { const row = scope.querySelector(".bgmp-name")!; return "@" + row.querySelector("input")!.value + (row.querySelector(".bgmp-digits")?.textContent ?? ""); };
/** The window of that name, whether the name is its label or its own heading. */
const dialog = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((item) =>
  (item.getAttribute("aria-label") ?? document.getElementById(item.getAttribute("aria-labelledby") ?? "")?.textContent) === label) ?? null;
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}

const color = (c: string) => ({ kind: "COLOR" as const, color: c });
const piece = (id: string, slot: LookPiece["slot"], layer: LookPiece["layer"], asset: LookPiece["asset"] = { kind: "SVG", src: `/looks/${id}.svg` }): LookPiece => ({ id, slot, layer, name: id, asset });
const own = (p: LookPiece) => ({ ...p, source: "STARTER", grantedAt: "2026-12-19T00:00:00.000Z", isNew: false });
const BG = piece("bg-naranja", "BACKGROUND", "BACKGROUND", color("#FF6600"));
const BG2 = piece("bg-rosa", "BACKGROUND", "BACKGROUND", color("#FF3399"));
const SIL = piece("sil-azul-marino", "SILHOUETTE", "SILHOUETTE", color("#003366"));
function looksMe(over: Partial<LooksMe> = {}): LooksMe {
  const layers: LookLayer[] = [{ slot: "BACKGROUND", itemId: BG.id, asset: BG.asset }, { slot: "SILHOUETTE", itemId: SIL.id, asset: SIL.asset }];
  return {
    created: true, setup: "DONE", version: "4", layers, equipped: { BACKGROUND: BG.id, SILHOUETTE: SIL.id }, items: [own(BG), own(BG2), own(SIL)], newCount: 0,
    locked: [{ milestoneId: "INVITE_3", metric: "INVITES_MONTH", target: 3, progress: 1, resetsAt: "2027-01-01T00:00:00.000Z", items: [piece("hat-spikes", "HAT", "HAT")] },
      { milestoneId: "BEATS_10", metric: "BEATS_UPLOADED", target: 10, progress: 4, items: [piece("hat-horns", "HAT", "HAT")] }],
    invite: { handle: null, joined: 5, month: "2026-12", joinedThisMonth: 1, resetsAt: "2027-01-01T00:00:00.000Z", tiers: [], paid: 2, monthsEarned: 2, qualify: { verifiedEmail: true, beats: 5 } },
    ...over,
  };
}
function fakeLook(over: Partial<LooksMe> = {}) {
  const equip = vi.fn(async (_version: string, changes: Record<string, string | null>) => ({ version: "5", layers: [] as LookLayer[], equipped: changes }));
  const api = { me: vi.fn(), start: vi.fn(), finish: vi.fn(), seen: vi.fn(async () => ({ seen: 0 })), claimInvite: vi.fn(), palette: vi.fn(), users: vi.fn(), equip } as unknown as LooksApi;
  const copyInvite = vi.fn();
  const look: MyProfileLook = { api, me: looksMe(over), inviteHandle: "purp4821", copyInvite, onSaved: vi.fn(), onStale: vi.fn() };
  return { look, equip, copyInvite };
}

/** The window alone, over the double of the server. */
function mountWindow({ profile = profileOf() as Profile | null, suggestion = "purp4821", xConnected = false, look = null as MyProfileLook | null, server = {} as Parameters<typeof foldersProfileServer>[1] } = {}) {
  const fakeServer = foldersProfileServer(undefined, { profile, suggestion, ...server });
  const api = createMyProfileApi({ fetchImpl: fakeServer.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
  const ports = { onProfileSaved: vi.fn(), onSaved: vi.fn(), onStale: vi.fn(), onConnectX: vi.fn(), onOpenGallery: vi.fn(), onClose: vi.fn() };
  const el = mount(<div className="bg-root"><MyProfile api={api} read={{ profile, suggestion, number: Number(/[0-9]+$/.exec(suggestion)?.[0] ?? 4821) }} look={look} xConnected={xConnected} {...ports} /></div>);
  // The name and the line are written where they show.
  const name = () => el.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  const line = () => el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!;
  const unsaved = () => [...el.querySelectorAll('[aria-label="Not saved"]')].map((mark) => mark.parentElement!.className);
  const hint = () => el.querySelector<HTMLElement>("p.bgmp-hint")!;
  const save = () => byText("Save", el);
  const checks = () => fakeServer.of("GET", "/me/profile/handle-check");
  const puts = () => fakeServer.of("PUT", "/me/profile");
  return { el, fakeServer, ports, name, line, unsaved, hint, save, checks, puts, said: () => el.querySelector('.bgmp-foot > .bgo-error')?.textContent };
}

describe("My profile", () => {
  it("shows the name as Discord does: the name large, the whole @ with its numbers under it, and nothing to save", () => {
    const o = mountWindow();
    expect(dialog("My profile")).not.toBeNull();
    // The large name is where it is written; the @ under it always carries the 4 numbers, which are not in any field.
    expect(o.name().value).toBe("purp");
    expect(shownAt(o.el)).toBe("@purp4821");
    expect(o.unsaved()).toEqual([]);
    // Nothing is explained until there is something to say about the name.
    expect(o.hint().textContent).toBe("");
    expect(o.line().value).toBe("Producer · Mexico City");
    // «Save» has its place from the start, off until something changes.
    expect(o.save()!.disabled).toBe(true);
    expect(o.fakeServer.calls).toEqual([]);
    expect(handleParts("purp4821", 4821)).toEqual({ name: "purp", digits: "4821" });
    expect(handleParts("goat0", 0)).toEqual({ name: "goat", digits: "0" });
    expect(handleParts("goat17", 7)).toEqual({ name: "goat17", digits: "" }); // an X username that ends in another number
    expect([memberName("goat7", 7), memberName("goat", 0), memberName("goat", null)]).toEqual(["goat", "goat", "goat"]);
    expect(handleParts("purp", 4821)).toEqual({ name: "purp", digits: "" });
  });

  it("only the name is written: the 4 numbers stay, whatever is typed, and the new @ is checked and saved with them", async () => {
    const o = mountWindow();
    type(o.name(), "Mika");
    expect(o.save()!.disabled).toBe(false);
    expect(shownAt(o.el)).toBe("@mika4821");
    // What is not saved yet carries an asterisk: the name, not the line.
    expect(o.unsaved()).toEqual(["bgmp-name"]);
    expect(o.checks()).toEqual([]);
    await wait(CHECK_MS + 80);
    expect(o.checks().map((call) => call.query)).toEqual(["?handle=mika4821"]);
    expect(o.hint().textContent).toBe("Available");
    expect(o.hint().dataset.tone).toBe("ok");
    press(o.save());
    await flush(6);
    const [put] = o.puts();
    expect(put.body).toEqual({ handle: "mika4821" });
    expect(put.headers["If-Match"]).toBe('W/"p-3"');
    expect(put.headers["If-None-Match"]).toBeUndefined();
    expect(put.headers).toMatchObject({ "X-Catalog-Era": "e1", "X-Catalog-Epoch": "1", "X-BeatGaler-CSRF": "c" });
    expect(put.headers["Idempotency-Key"]).toBeTruthy();
    expect(o.ports.onProfileSaved).toHaveBeenCalledWith(expect.objectContaining({ handle: "mika4821", version: "4" }), undefined);
    expect(o.ports.onSaved).toHaveBeenCalledTimes(1);
    expect(o.ports.onClose).not.toHaveBeenCalled();
  });

  it("a name that cannot be an @ is said at once, without asking the server, and cannot be saved", async () => {
    const o = mountWindow();
    for (const bad of ["pu rp", "", ".purp", "pu..rp", "purp9"]) {
      type(o.name(), bad);
      expect(o.hint().textContent, bad).toBe(bad === "purp9" ? "A name can't end in a number" : "Letters, numbers, dots or _");
      expect(o.hint().dataset.tone).toBe("bad");
      expect(o.save()!.disabled).toBe(true);
    }
    await wait(CHECK_MS + 80);
    expect(o.checks()).toEqual([]);
    // Whatever is typed, the account's 4 numbers stay after it.
    expect(shownAt(o.el)).toMatch(/4821$/);
  });

  it("with X the @ is the X username: it is shown whole, cannot be written and nothing offers to change it", () => {
    const o = mountWindow({ xConnected: true, profile: profileOf({ handle: "purp", xVerified: true }), suggestion: "purp" });
    expect(shownAt(o.el)).toBe("@purp");
    expect(o.name().value).toBe("purp");
    expect(o.name().disabled).toBe(true);
    expect(o.name().closest("label")!.title).toBe("Your X username. It can't be changed.");
    expect(o.el.querySelector('button[aria-label="Connect with X"]')).toBeNull();
    type(o.line(), "Tokyo");
    expect(o.save()!.disabled).toBe(false);
  });

  it("without X the invitation to connect it is there; once X is connected the account may take its X username", async () => {
    const without = mountWindow();
    // Right under the picture, beside the way to the public gallery.
    expect([...without.el.querySelectorAll(".bgmp-go button")].map((item) => item.getAttribute("aria-label") ?? item.textContent)).toEqual(["Open public gallery", "Connect with X"]);
    press(without.el.querySelector('button[aria-label="Connect with X"]'));
    expect(without.ports.onConnectX).toHaveBeenCalledTimes(1);

    // X connected after the profile was made: the server suggests the X username (it has no numbers).
    const later = mountWindow({ xConnected: true, suggestion: "purpx" });
    expect(later.el.querySelector('button[aria-label="Connect with X"]')).toBeNull();
    press(byText("Use your X username @purpx", later.el));
    expect(shownAt(later.el)).toBe("@purpx");
    expect(later.name().disabled).toBe(true);
    press(later.save());
    await flush(6);
    expect(later.puts()[0].body).toEqual({ handle: "purpx" });
  });

  it("uses the exact ETag supplied by the profile read", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ profile: profileOf(), suggestion: "purp4821", number: 4821 }), { headers: { ETag: 'W/"p-17"' } }))
      .mockResolvedValueOnce(json(200, { profile: profileOf({ version: "18" }) }));
    const api = createMyProfileApi({ fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
    const read = await api.getMine();
    const el = mount(<MyProfile api={api} read={read} xConnected={false} onProfileSaved={vi.fn()} onSaved={vi.fn()} onStale={vi.fn()} onOpenGallery={vi.fn()} onClose={vi.fn()} />);
    type(el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!, "Tokyo");
    press(byText("Save", el)!);
    await flush(6);
    expect(new Headers(fetchImpl.mock.calls[1][1]?.headers).get("If-Match")).toBe('W/"p-17"');
  });

  it("a taken @ is said and cannot be saved", async () => {
    const o = mountWindow({ server: { taken: ["mika4821"] } });
    type(o.name(), "mika");
    await wait(CHECK_MS + 80);
    expect(o.hint().textContent).toBe("Taken");
    expect(o.hint().dataset.tone).toBe("bad");
    expect(o.save()!.disabled).toBe(true);
    expect(o.puts()).toEqual([]);
  });

  it("only the line changed: the @ is not sent, and «Save» goes away once it is kept", async () => {
    const o = mountWindow();
    type(o.line(), "Producer · Tokyo");
    expect(o.unsaved()).toEqual(["bgmp-line"]);
    press(o.save());
    await flush(6);
    expect(o.line().value).toBe("Producer · Tokyo");
    expect(o.puts()[0].body).toEqual({ line: "Producer · Tokyo" });
    expect(o.checks()).toEqual([]);
  });

  it("the first save creates the profile with the @ the account was given: If-None-Match *", async () => {
    const o = mountWindow({ profile: null, suggestion: "mika42" });
    expect(o.name().value).toBe("mika");
    expect(shownAt(o.el)).toBe("@mika42");
    expect(o.save()!.disabled).toBe(false);
    press(o.save());
    await flush(6);
    const [put] = o.puts();
    expect(put.headers["If-None-Match"]).toBe("*");
    expect(put.headers["If-Match"]).toBeUndefined();
    expect(put.body).toEqual({ handle: "mika42" });
    expect(o.ports.onProfileSaved).toHaveBeenCalledWith(expect.objectContaining({ handle: "mika42" }), undefined);
  });

  it.each([
    ["429 HANDLE_CHANGE_COOLDOWN with retryAt", json(429, { code: "HANDLE_CHANGE_COOLDOWN", detail: { retryAt: "2027-01-13T12:00:00.000Z" } }), "You can change your name again on Jan 13."],
    ["409 PROFILE_HELD", json(409, { code: "PROFILE_HELD", detail: {} }), "Your profile is hidden after a report, so your name can't change now."],
    ["400 INPUT_INVALID HANDLE_LOCKED", json(400, { code: "INPUT_INVALID", detail: { reason: "HANDLE_LOCKED" } }), "Your @ is your X username, so it can't change."],
    ["400 INPUT_INVALID LINE", json(400, { code: "INPUT_INVALID", detail: { reason: "LINE", max: 80 } }), "That line can't be used."],
    ["412", json(412, { code: "PRECONDITION_FAILED" }), "Your profile changed. Try again."],
    ["428", json(428, { code: "PRECONDITION_REQUIRED" }), "Your profile changed. Try again."],
    ["503", json(503, {}), "Couldn't save. Try again."],
  ])("a refusal on save is said and the window stays open: %s", async (_name, refusal, text) => {
    const o = mountWindow({ server: { putRefusal: refusal } });
    type(o.name(), "mika");
    await wait(CHECK_MS + 80);
    press(o.save());
    await flush(6);
    expect(o.said()).toBe(text);
    expect(o.ports.onProfileSaved).not.toHaveBeenCalled();
    expect(o.ports.onSaved).not.toHaveBeenCalled();
    expect(o.ports.onClose).not.toHaveBeenCalled();
  });

  it("409 HANDLE_UNAVAILABLE and 400 HANDLE_DIGITS on save mark the name itself", async () => {
    const taken = mountWindow({ server: { putRefusal: json(409, { code: "HANDLE_UNAVAILABLE", detail: {} }) } });
    type(taken.name(), "mika");
    press(taken.save());
    await flush(6);
    expect(taken.hint().textContent).toBe("Taken");
    expect(taken.save()!.disabled).toBe(true);

    const digits = mountWindow({ server: { putRefusal: json(400, { code: "INPUT_INVALID", detail: { reason: "HANDLE_DIGITS", digits: 4 } }) } });
    type(digits.name(), "mika");
    press(digits.save());
    await flush(6);
    expect(digits.hint().dataset.tone).toBe("bad");
    expect(digits.save()!.disabled).toBe(true);
  });

  it("409 VERSION_CONFLICT asks for the profile again", async () => {
    const o = mountWindow({ server: { putRefusal: json(409, { code: "VERSION_CONFLICT", detail: { current_version: "9" } }) } });
    type(o.line(), "Other");
    press(o.save());
    await flush(6);
    expect(o.ports.onStale).toHaveBeenCalledTimes(1);
    expect(o.said()).toBe("Your profile changed. Try again.");
  });

  it("inside the 30 days the name cannot be written and says until when; the line still can", () => {
    const until = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const o = mountWindow({ profile: profileOf({ handleChangeAvailableAt: until }) });
    expect(o.name().disabled).toBe(true);
    expect(shownAt(o.el)).toBe("@purp4821");
    expect(o.hint().textContent).toBe(`You can change it again on ${new Date(until).toLocaleDateString("en-US", { month: "short", day: "numeric" })}.`);
    type(o.line(), "Still here");
    expect(o.save()!.disabled).toBe(false);
  });

  it("«Open public gallery» goes to your gallery; a profile hidden after a report has none to open", () => {
    const o = mountWindow();
    press(byText("Open public gallery", o.el));
    expect(o.ports.onOpenGallery).toHaveBeenCalledWith("purp4821");
    expect(byText("Open public gallery", mountWindow({ profile: profileOf({ held: true }) }).el)).toBeUndefined();
  });

  it("the account's plan is a small tag by the name, with «Beta tester» for one; without a known plan there is none", () => {
    const tags = (plan?: { label: string | null; betaTester?: boolean }) => {
      const fakeServer = foldersProfileServer(undefined, { profile: profileOf(), suggestion: "purp4821", number: 4821 });
      const api = createMyProfileApi({ fetchImpl: fakeServer.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
      const el = mount(<MyProfile api={api} read={{ profile: profileOf(), suggestion: "purp4821", number: 4821 }} plan={plan} xConnected={false} onProfileSaved={vi.fn()} onSaved={vi.fn()} onStale={vi.fn()} onOpenGallery={vi.fn()} onClose={vi.fn()} />);
      return [...el.querySelectorAll(".bgmp-id .bg-chip")].map((chip) => chip.textContent);
    };
    expect(tags({ label: "Producer", betaTester: true })).toEqual(["Producer", "Beta tester"]);
    // Free is not said: only a paid plan and «Beta tester».
    expect(tags({ label: null, betaTester: false })).toEqual([]);
    expect(tags({ label: null, betaTester: true })).toEqual(["Beta tester"]);
    expect(tags()).toEqual([]);
  });

  it("without the server's pictures the window is the name and the line: no pieces and no invites", () => {
    const o = mountWindow();
    expect(o.el.querySelector(".bgl-tab, .bgl-thumb, .bgl-inv")).toBeNull();
    expect(o.el.querySelector(".bgmp-letter")!.textContent).toBe("p");
  });
});

describe("My profile with the picture", () => {
  it("has the picture and its pieces right there, everything still to unlock together, the months earned and the link", async () => {
    const { look, copyInvite } = fakeLook();
    const o = mountWindow({ look });
    await flush(2);
    expect(o.el.querySelector('.bgl-editor-look [data-slot="BACKGROUND"] rect')!.getAttribute("fill")).toBe("#FF6600");
    expect([...o.el.querySelectorAll(".bgl-tab")].map((tab) => tab.textContent)).toEqual(["Background", "Silhouette"]);
    expect([...o.el.querySelectorAll(".bgmp-pieces .bgl-goal em")].map((goal) => goal.textContent)).toEqual(["1/3", "4/10"]);
    // Every piece still to unlock is in «Unlock», the ones a friend moves forward too; inviting shows none.
    expect(o.el.querySelector(".bgl-inv .bgl-goal")).toBeNull();
    expect(o.el.querySelector(".bgl-inv-numbers")!.textContent).toBe("2 free months earned · 5 invited · 2 subscribed");
    expect(o.el.querySelector(".bgl-inv-link")!.textContent).toBe("beatgaler.com/i/purp4821");
    // One button sends the link: without a share sheet of its own, the device copies it and says so.
    expect([...o.el.querySelectorAll(".bgl-inv button")].map((item) => item.textContent)).toEqual(["Share invite"]);
    press(byText("Share invite", o.el));
    expect(copyInvite).toHaveBeenCalledTimes(1);
    expect(o.save()!.disabled).toBe(true);
  });

  it("a piece changes the picture at once and «Save» appears; one Save keeps the picture and then the profile", async () => {
    const { look, equip } = fakeLook();
    const o = mountWindow({ look });
    await flush(2);
    press(o.el.querySelector('button[aria-label="bg-rosa"]'));
    expect(o.el.querySelector('.bgl-editor-look [data-slot="BACKGROUND"] rect')!.getAttribute("fill")).toBe("#FF3399");
    expect(o.save()!.disabled).toBe(false);
    type(o.line(), "Tokyo");
    press(o.save());
    await flush(8);
    expect(equip).toHaveBeenCalledWith("4", { BACKGROUND: "bg-rosa" });
    expect(look.onSaved).toHaveBeenCalledWith(expect.objectContaining({ version: "5" }));
    expect(o.puts().map((put) => put.body)).toEqual([{ line: "Tokyo" }]);
    expect(o.ports.onSaved).toHaveBeenCalledTimes(1);
  });

  it("only the picture changed: the profile is not written", async () => {
    const { look, equip } = fakeLook();
    const o = mountWindow({ look });
    await flush(2);
    press(o.el.querySelector('button[aria-label="bg-rosa"]'));
    press(o.save());
    await flush(8);
    expect(equip).toHaveBeenCalledTimes(1);
    expect(o.puts()).toEqual([]);
    expect(o.ports.onSaved).toHaveBeenCalledTimes(1);
  });

  it("a picture that cannot be kept says why, and the profile is not sent after it", async () => {
    const { look, equip } = fakeLook();
    equip.mockRejectedValueOnce(new CatalogApiError(409, "LOOK_VERSION_CONFLICT", "changed"));
    const o = mountWindow({ look });
    await flush(2);
    press(o.el.querySelector('button[aria-label="bg-rosa"]'));
    type(o.line(), "Tokyo");
    press(o.save());
    await flush(8);
    expect(o.said()).toBe("Your picture changed somewhere else. Try again.");
    expect(look.onStale).toHaveBeenCalledTimes(1);
    expect(o.puts()).toEqual([]);
    expect(o.ports.onSaved).not.toHaveBeenCalled();
    expect(o.save()).toBeTruthy();
  });
});

describe("the owner's public page", () => {
  it("«My profile» on your page is taken once by the Gallery", () => {
    expect(takeMyProfileRequest()).toBe(false);
    requestMyProfile();
    expect(takeMyProfileRequest()).toBe(true);
    expect(takeMyProfileRequest()).toBe(false);
  });

  it("Edit on a beat of your page opens the Gallery's editor on that beat, only that time", async () => {
    requestBeatEdit("g2");
    const g = await mountGallery({ profile: true });
    const editor = () => document.querySelector<HTMLElement>('[data-beat-object][data-mode="edit"]');
    expect(editor()?.dataset.beatObject).toBe("g2");
    expect(editor()!.querySelector<HTMLInputElement>('input[aria-label="Beat name"]')!.value).not.toBe("");
    await g.teardown();
    const again = await mountGallery({ profile: true });
    expect(again.el.querySelector("[data-beat-object]")).toBeNull();
    await again.teardown();
  });
});

async function mountGallery({ profile, looks = false }: { profile: boolean; /** The server has pictures too: the account has one, with invites. */ looks?: boolean }) {
  installDomPolyfills();
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(4) });
  const fakeServer = foldersProfileServer(catalog.fetchImpl, { profile: profileOf() });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname.includes("/looks/v1/") ? json(200, looksMe()) : fakeServer.fetchImpl(input, init)) as typeof fetch;
  const services = createCatalogServices({ api: createCatalogFakeApi({ n: 4 }) as never, accountId: "u1", fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: "e1", authority_epoch: "1", capabilities: profile ? { profile: true, ...(looks ? { looks: true } : {}) } : {} } });
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: "e1", authority_epoch: "1", revision: "1" }} viewportHeightFallback={800} /></div>);
  await flush(10);
  const openSettings = async () => { press(el.querySelector('button[aria-label="Account"]')); press(menuItem("Settings")); await flush(6); };
  return { el, fakeServer, openSettings, teardown: () => act(async () => { await services.teardown(); }) };
}

describe("Settings → Account follows the server's profile capability", () => {
  it("off: there is no profile row, no «My profile» in the account menu, and nothing is asked", async () => {
    const g = await mountGallery({ profile: false });
    press(g.el.querySelector('button[aria-label="Account"]'));
    expect(menuItem("My profile")).toBeUndefined();
    press(menuItem("Settings")); await flush(6);
    expect(document.querySelector(".bgst")).not.toBeNull();
    expect(byText("My profile")).toBeUndefined();
    expect(g.fakeServer.calls).toEqual([]);
    await g.teardown();
  });

  it("on: the row shows the link; «My profile» opens the window in place of Settings and a save comes back to the row", async () => {
    const g = await mountGallery({ profile: true });
    expect(g.fakeServer.of("GET", "/me/profile").length).toBe(1);
    await g.openSettings();
    const row = [...document.querySelectorAll<HTMLElement>(".bgst .bg-row")].find((item) => item.textContent?.includes("beatgaler.com/purp4821"))!;
    expect(row.querySelector("b")!.textContent).toBe("Profile");
    press(byText("My profile", row));
    await flush(6);
    const object = dialog("My profile")!;
    expect(object).not.toBeNull();
    expect(document.querySelector(".bgst")).toBeNull();
    type(object.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, "mika");
    await wait(CHECK_MS + 80);
    press(byText("Save", object));
    await flush(8);
    // Kept: the window stays, says the new @ and has nothing left to save.
    expect(shownAt(dialog("My profile")!)).toBe("@mika4821");
    expect(byText("Save", dialog("My profile")!)!.disabled).toBe(true);
    expect(dialog("My profile")!.querySelector('[aria-label="Not saved"]')).toBeNull();
    expect(g.fakeServer.of("PUT", "/me/profile")[0].headers["If-Match"]).toBe('W/"p-3"');
    press(dialog("My profile")!.querySelector(".bg-object-close"));
    await g.openSettings();
    expect(document.querySelector(".bgst")!.textContent).toContain("beatgaler.com/mika4821");
    await g.teardown();
  });

  it("with pictures: «Invite friends» only copies the link and says so; the row has the picture; «My profile» has the pieces and the invites", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const g = await mountGallery({ profile: true, looks: true });
    press(g.el.querySelector('button[aria-label="Account"]'));
    press(menuItem("Invite friends"));
    await flush(6);
    expect(writeText).toHaveBeenCalledWith("https://beatgaler.com/i/purp4821");
    expect(document.querySelector(".bg-floating-notice")!.textContent).toContain("Link copied");
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await g.openSettings();
    const row = [...document.querySelectorAll<HTMLElement>(".bgst .bg-row")].find((item) => item.textContent?.includes("beatgaler.com/purp4821"))!;
    expect(row.querySelector("b")!.textContent).toBe("Profile");
    expect(row.querySelector("b svg.bgl-look")).not.toBeNull();
    press(byText("My profile", row));
    await flush(6);
    const object = dialog("My profile")!;
    expect(object.querySelector(".bgl-editor-look")).not.toBeNull();
    expect(object.querySelectorAll(".bgl-thumb").length).toBeGreaterThan(0);
    expect(object.querySelector(".bgl-inv-link")!.textContent).toBe("beatgaler.com/i/purp4821");
    await g.teardown();
  });

  it("the account menu's «My profile» opens the same window, and Places calls your gallery «Public gallery»", async () => {
    const g = await mountGallery({ profile: true });
    press(g.el.querySelector('button[aria-label="Places"]'));
    expect(menuItem("Public gallery")).toBeTruthy();
    expect(menuItem("Profile")).toBeUndefined();
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    press(g.el.querySelector('button[aria-label="Account"]'));
    press(menuItem("My profile"));
    await flush(6);
    expect(dialog("My profile")).not.toBeNull();
    expect(dialog("Edit profile")).toBeNull();
    await g.teardown();
  });
});
