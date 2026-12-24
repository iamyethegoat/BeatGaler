// @vitest-environment jsdom
// Ola 4 · W5 — my profile (DISENO-OLA4 §2.2/§2.8 with the owner's decisions of §8, D8): the row in Settings → Account and
// the Edit profile object. The @ is checked while it is written, is written with its precondition (If-None-Match: * the
// first time, If-Match W/"p-<v>" afterwards) and every refusal of the server is said where it belongs. Nothing is drawn
// and nothing is asked unless the server announces capabilities.profile. The routes are a double that follows the contract.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { EditProfileObject } from "../../src/features/profile/EditProfileObject";
import { createMyProfileApi, type MyProfile } from "../../src/features/profile/myProfileApi";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { json, ola4Server, profileOf } from "../helpers/ola4FakeServer";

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
const dialog = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}

/** The object alone, over the double of the server. */
function mountObject({ profile = profileOf() as MyProfile | null, suggestion = "purp4821", xConnected = false, server = {} as Parameters<typeof ola4Server>[1] } = {}) {
  const ola4 = ola4Server(undefined, { profile, suggestion, ...server });
  const api = createMyProfileApi({ fetchImpl: ola4.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
  const ports = { onSaved: vi.fn(), onStale: vi.fn(), onConnectX: vi.fn(), onClose: vi.fn() };
  const el = mount(<div className="bg-root"><EditProfileObject api={api} read={{ profile, suggestion }} xConnected={xConnected} {...ports} /></div>);
  const link = () => el.querySelector<HTMLInputElement>('input[aria-label="Profile link"]')!;
  const hint = () => el.querySelector<HTMLElement>("p.bgp-hint")!;
  const save = () => byText("Save", el)!;
  const checks = () => ola4.of("GET", "/me/profile/handle-check");
  const puts = () => ola4.of("PUT", "/me/profile");
  return { el, ola4, ports, link, hint, save, checks, puts, note: () => el.querySelector(".bgo-note")!.textContent };
}

describe("Edit profile", () => {
  it("opens with the link of today, the photo still Coming soon, and nothing to save", () => {
    const o = mountObject();
    expect(dialog("Edit profile")).not.toBeNull();
    expect(o.el.textContent).toContain("beatgaler.com/");
    expect(o.link().value).toBe("purp4821");
    expect(o.hint().textContent).toBe("Your link today");
    expect(o.el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!.value).toBe("Producer · Mexico City");
    expect(o.note()).toBe("You can change your @ once every 30 days.");
    expect(o.save().disabled).toBe(true);
    expect(o.ola4.calls).toEqual([]);
  });

  it("without X an @ has to end in 4 numbers: said at once, without asking the server, and it cannot be saved", async () => {
    const o = mountObject();
    type(o.link(), "purp");
    await wait(CHECK_MS + 80);
    expect(o.hint().textContent).toBe("Letters, numbers, dots or _, then your 4 numbers");
    expect(o.hint().dataset.tone).toBe("bad");
    expect(o.save().disabled).toBe(true);
    type(o.link(), "pu rp4821");
    expect(o.hint().dataset.tone).toBe("bad");
    expect(o.checks()).toEqual([]);
  });

  it("a well-formed @ is checked once the typing rests; a free one is saved with the profile's version in If-Match", async () => {
    const o = mountObject();
    type(o.link(), "purp77");
    type(o.link(), "Purp7788");
    expect(o.checks()).toEqual([]);
    await wait(CHECK_MS + 80);
    expect(o.checks().map((call) => call.query)).toEqual(["?handle=purp7788"]);
    expect(o.hint().textContent).toBe("Available");
    expect(o.hint().dataset.tone).toBe("ok");
    press(o.save());
    await flush(6);
    const [put] = o.puts();
    expect(put.body).toEqual({ handle: "purp7788" });
    expect(put.headers["If-Match"]).toBe('W/"p-3"');
    expect(put.headers["If-None-Match"]).toBeUndefined();
    expect(put.headers).toMatchObject({ "X-Catalog-Era": "e1", "X-Catalog-Epoch": "1", "X-BeatGaler-CSRF": "c" });
    expect(put.headers["Idempotency-Key"]).toBeTruthy();
    expect(o.ports.onSaved).toHaveBeenCalledWith(expect.objectContaining({ handle: "purp7788", version: "4" }), undefined);
  });

  it("uses the exact ETag supplied by the profile read", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ profile: profileOf(), suggestion: "purp4821" }), { headers: { ETag: 'W/"p-17"' } }))
      .mockResolvedValueOnce(json(200, { profile: profileOf({ version: "18" }) }));
    const api = createMyProfileApi({ fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
    const read = await api.getMine();
    const el = mount(<EditProfileObject api={api} read={read} xConnected={false} onSaved={vi.fn()} onStale={vi.fn()} onClose={vi.fn()} />);
    type(el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!, "Tokyo");
    press(byText("Save", el)!);
    await flush(6);
    expect(new Headers(fetchImpl.mock.calls[1][1]?.headers).get("If-Match")).toBe('W/"p-17"');
  });

  it("a taken @ is said and cannot be saved", async () => {
    const o = mountObject({ server: { taken: ["mika0001"] } });
    type(o.link(), "mika0001");
    await wait(CHECK_MS + 80);
    expect(o.hint().textContent).toBe("Taken");
    expect(o.hint().dataset.tone).toBe("bad");
    expect(o.save().disabled).toBe(true);
    expect(o.puts()).toEqual([]);
  });

  it("only the line changed: the @ is not sent", async () => {
    const o = mountObject();
    type(o.el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!, "Producer · Tokyo");
    press(o.save());
    await flush(6);
    expect(o.puts()[0].body).toEqual({ line: "Producer · Tokyo" });
    expect(o.checks()).toEqual([]);
  });

  it("the first save creates the profile: If-None-Match * with the suggested @", async () => {
    const o = mountObject({ profile: null, suggestion: "mika0042" });
    expect(o.link().value).toBe("mika0042");
    expect(o.save().disabled).toBe(false);
    press(o.save());
    await flush(6);
    const [put] = o.puts();
    expect(put.headers["If-None-Match"]).toBe("*");
    expect(put.headers["If-Match"]).toBeUndefined();
    expect(put.body).toEqual({ handle: "mika0042" });
    expect(o.ports.onSaved).toHaveBeenCalledWith(expect.objectContaining({ handle: "mika0042" }), undefined);
  });

  it.each([
    ["429 HANDLE_CHANGE_COOLDOWN with retryAt", json(429, { code: "HANDLE_CHANGE_COOLDOWN", detail: { retryAt: "2027-01-13T12:00:00.000Z" } }), "You can change your @ again on Jan 13."],
    ["409 PROFILE_HELD", json(409, { code: "PROFILE_HELD", detail: {} }), "Your profile is hidden after a report, so its link can't change now."],
    ["400 INPUT_INVALID LINE", json(400, { code: "INPUT_INVALID", detail: { reason: "LINE", max: 80 } }), "That line can't be used."],
    ["412", json(412, { code: "PRECONDITION_FAILED" }), "Your profile changed. Try again."],
    ["428", json(428, { code: "PRECONDITION_REQUIRED" }), "Your profile changed. Try again."],
    ["503", json(503, {}), "Couldn't save. Try again."],
  ])("a refusal on save is said and the object stays open: %s", async (_name, refusal, text) => {
    const o = mountObject({ server: { putRefusal: refusal } });
    type(o.link(), "purp7788");
    await wait(CHECK_MS + 80);
    press(o.save());
    await flush(6);
    expect(o.note()).toBe(text);
    expect(o.el.querySelector(".bgo-note")!.getAttribute("role")).toBe("alert");
    expect(o.ports.onSaved).not.toHaveBeenCalled();
    expect(o.ports.onClose).not.toHaveBeenCalled();
  });

  it("409 HANDLE_UNAVAILABLE and 400 HANDLE_DIGITS on save mark the @ itself", async () => {
    const taken = mountObject({ server: { putRefusal: json(409, { code: "HANDLE_UNAVAILABLE", detail: {} }) } });
    type(taken.link(), "purp7788");
    press(taken.save());
    await flush(6);
    expect(taken.hint().textContent).toBe("Taken");
    expect(taken.save().disabled).toBe(true);

    const digits = mountObject({ xConnected: true, server: { putRefusal: json(400, { code: "INPUT_INVALID", detail: { reason: "HANDLE_DIGITS", digits: 4 } }) } });
    type(digits.link(), "purpreal");
    press(digits.save());
    await flush(6);
    expect(digits.hint().dataset.tone).toBe("bad");
    expect(digits.save().disabled).toBe(true);
  });

  it("with X, another name without the 4 numbers says what is missing, not that it has characters it does not have", async () => {
    const o = mountObject({ xConnected: true, profile: profileOf({ handle: "purp", xVerified: true }) });
    type(o.link(), "purpbeats");
    await wait(CHECK_MS + 80);
    expect(o.hint().textContent).toBe("Add 4 numbers at the end. Only your X username goes without them.");
    type(o.link(), "purp beats");
    expect(o.hint().textContent).toBe("Letters, numbers, dots or _");
  });

  it("opens the Coming soon notice and offers no file picker", () => {
    const o = mountObject();
    expect(o.el.querySelector('input[type="file"]')).toBeNull();
    const picture = byText("Edit profile picture", o.el);
    press(picture);
    expect(o.el.querySelector('[role="status"]')?.textContent).toBe("Coming soon");
    press(picture);
    expect(o.el.querySelector('[role="status"]')).toBeNull();
  });

  it("409 VERSION_CONFLICT asks for the profile again", async () => {
    const o = mountObject({ server: { putRefusal: json(409, { code: "VERSION_CONFLICT", detail: { current_version: "9" } }) } });
    type(o.el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!, "Other");
    press(o.save());
    await flush(6);
    expect(o.ports.onStale).toHaveBeenCalledTimes(1);
    expect(o.note()).toBe("Your profile changed. Try again.");
  });

  it("inside the 30 days the link cannot be written and says until when; the line still can", async () => {
    const until = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const o = mountObject({ profile: profileOf({ handleChangeAvailableAt: until }) });
    expect(o.link().disabled).toBe(true);
    expect(o.hint().textContent).toBe(`You can change it again on ${new Date(until).toLocaleDateString("en-US", { month: "short", day: "numeric" })}.`);
    type(o.el.querySelector<HTMLInputElement>('input[aria-label="Line"]')!, "Still here");
    expect(o.save().disabled).toBe(false);
  });

  it("the real @ comes only with X: the invitation is there without X, and with X any well-formed @ is asked to the server", async () => {
    const without = mountObject();
    expect(without.el.textContent).toContain("Connect with X to get your real @");
    press(without.el.querySelector('button[aria-label="Connect with X"]'));
    expect(without.ports.onConnectX).toHaveBeenCalledTimes(1);

    const withX = mountObject({ xConnected: true, profile: profileOf({ handle: "purp", xVerified: true }) });
    expect(withX.el.querySelector('button[aria-label="Connect with X"]')).toBeNull();
    type(withX.link(), "purpbeats");
    await wait(CHECK_MS + 80);
    // The server decides whether it is this account's X username (here it is not: 400 HANDLE_DIGITS).
    expect(withX.checks().map((call) => call.query)).toEqual(["?handle=purpbeats"]);
    expect(withX.hint().dataset.tone).toBe("bad");
  });
});

async function mountGallery({ profile }: { profile: boolean }) {
  installDomPolyfills();
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(4) });
  const ola4 = ola4Server(catalog.fetchImpl, { profile: profileOf() });
  const services = createCatalogServices({ api: createCatalogFakeApi({ n: 4 }) as never, accountId: "u1", fetchImpl: ola4.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: "e1", authority_epoch: "1", capabilities: profile ? { profile: true } : {} } });
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: "e1", authority_epoch: "1", revision: "1" }} viewportHeightFallback={800} /></div>);
  await flush(10);
  const openSettings = async () => { press(el.querySelector('button[aria-label="Account"]')); press(menuItem("Settings")); await flush(6); };
  return { el, ola4, openSettings, teardown: () => act(async () => { await services.teardown(); }) };
}

describe("Settings → Account follows the server's profile capability", () => {
  it("off: there is no profile row and nothing is asked", async () => {
    const g = await mountGallery({ profile: false });
    await g.openSettings();
    expect(document.querySelector(".bgst")).not.toBeNull();
    expect(byText("Edit profile")).toBeUndefined();
    expect(g.ola4.calls).toEqual([]);
    await g.teardown();
  });

  it("on: the row shows the link; Edit profile opens the object in place of Settings and a save comes back to the row", async () => {
    const g = await mountGallery({ profile: true });
    expect(g.ola4.of("GET", "/me/profile").length).toBe(1);
    await g.openSettings();
    const row = [...document.querySelectorAll<HTMLElement>(".bgst .bg-row")].find((item) => item.textContent?.includes("beatgaler.com/purp4821"))!;
    expect(row.querySelector("b")!.textContent).toBe("Profile");
    press(byText("Edit profile", row));
    await flush(6);
    const object = dialog("Edit profile")!;
    expect(object).not.toBeNull();
    expect(document.querySelector(".bgst")).toBeNull();
    type(object.querySelector<HTMLInputElement>('input[aria-label="Profile link"]')!, "purp7788");
    await wait(CHECK_MS + 80);
    press(byText("Save", object));
    await flush(8);
    expect(dialog("Edit profile")).toBeNull();
    expect(g.ola4.of("PUT", "/me/profile")[0].headers["If-Match"]).toBe('W/"p-3"');
    await g.openSettings();
    expect(document.querySelector(".bgst")!.textContent).toContain("beatgaler.com/purp7788");
    await g.teardown();
  });
});
