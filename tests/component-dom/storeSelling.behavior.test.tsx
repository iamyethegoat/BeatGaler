// @vitest-environment jsdom
// Ola 7 · the producer's side of the store, on the signed-in Gallery with the store's contract in memory (tests/helpers/storeFakeServer):
// with the store off nothing shows; Settings → Selling connects Stripe and keeps the prices; «For sale» in Edit; «Sell» on a selection,
// more than fits on screen included; the sales, also from the Inbox.
import { createRequire } from "node:module";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { inboxRow } from "../../src/features/social/inbox/inboxRows";
import { SellingPane } from "../../src/features/store/seller/SellingPane";
import { sellBeats, bulkText } from "../../src/features/store/seller/bulkSell";
import { LICENSES } from "../../src/features/store/licenses";
import { listingTiers, SUGGESTED } from "../../src/features/store/seller/prices";
import { createSelectedBeatsReader, type SaleBeat } from "../../src/features/store/seller/selectedBeats";
import { createSellerApi, type Sale } from "../../src/features/store/seller/sellerApi";
import { openSales } from "../../src/features/store/seller/storeReturn";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import type { MyProfileApi } from "../../src/features/profile/myProfileApi";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { notice } from "../helpers/socialFakeApi";
import { sellerOf, storeServer, type FakeStoreBeat } from "../helpers/storeFakeServer";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LIB = { era: "era-fake", epoch: "1" };
let roots: Root[] = [];
let teardown: (() => Promise<void>) | null = null;
beforeEach(() => {
  installDomPolyfills();
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 503 }))); // nothing reaches a real service
  window.history.replaceState(null, "", "/gallery");
});
afterEach(async () => {
  for (const root of roots) act(() => root.unmount());
  roots = [];
  await teardown?.(); teardown = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
function mount(node: React.ReactNode) { const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el); roots.push(root); act(() => root.render(node)); return el; }
const byText = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const press = async (node: Element | null | undefined) => { expect(node).toBeTruthy(); await act(async () => { (node as HTMLElement).click(); }); await flush(); };
const toggle = (label: string) => document.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);
const write = (input: HTMLInputElement | HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })); });
};
/** The lines of the open window: the license, what it says and how it is (off = can be turned on; blocked = it can't). */
const lines = () => [...document.querySelectorAll<HTMLElement>(".bgsl-window [data-license]")].map((line) => {
  const control = line.querySelector<HTMLButtonElement>('[role="switch"]')!;
  return `${line.querySelector("b")!.textContent}: ${line.querySelector("small")!.textContent} [${control.disabled ? "blocked" : control.getAttribute("aria-checked") === "true" ? "on" : "off"}]`;
});
const crossedOut = () => [...document.querySelectorAll(".bgsl-window [data-license] s")].map((mark) => mark.closest("[data-license]")!.getAttribute("data-license"));
const sent = (tiers: string[]) => Object.fromEntries(LICENSES.filter(({ tier }) => tiers.includes(tier)).map(({ tier, suggestedMinor }) => [tier, { priceMinor: suggestedMinor }]));
const pick = async (opens: () => Promise<void>, name: string) => { // the browser's own file window, answered
  const inputs: HTMLInputElement[] = [], click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) { inputs.push(this); });
  await opens();
  click.mockRestore();
  const input = inputs.find((item) => item.type === "file")!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File([new Uint8Array(64)], name)] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); }); await flush();
};
const saleRow = () => document.querySelector<HTMLElement>('section[aria-label="For sale"]');
const sale = (change: Partial<Sale> = {}): Sale => ({ orderId: "o1", status: "PAID", beatId: "g1", beatName: "Kairo", tier: "PREMIUM", amountMinor: 4900, currency: "usd", buyerName: "Mika Sol", paidAt: "2026-12-24T18:00:00.000Z", ...change });

/** The signed-in Gallery of u1 (g0…g3): g0 is public with every file, g1 public without WAV or stems, g2 and g3 private. */
async function mountGallery(store: Partial<Parameters<typeof storeServer>[0]> = {}, capabilities: Record<string, unknown> = {}, g0: FakeStoreBeat["classes"] = ["MP3", "WAV", "STEMS"]) {
  const facts: Record<string, FakeStoreBeat> = { g0: { public: true, classes: g0 }, g1: { public: true, classes: ["MP3"] }, g2: { public: false, classes: ["MP3", "WAV"] }, g3: { public: false, classes: ["MP3"] } };
  const shown = (i: number) => { const f = facts[`g${i}`]; return { ...fakeBeats(4)[i], version: "1", manualRank: i * 1000, visibility: f.public ? "PUBLIC" : "PRIVATE", hasWav: f.classes.includes("WAV"), hasStems: f.classes.includes("STEMS") }; };
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(4) });
  const patches: string[] = [];
  const catalogFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const id = /\/beats\/(g\d)$/.exec(new URL(String(input)).pathname)?.[1];
    if (id && init?.method === "PATCH" && String(init.body).includes('"PUBLIC"')) { patches.push(id); facts[id].public = true; }
    return catalog.fetchImpl(input, init);
  }) as typeof fetch;
  const server = storeServer({ seller: sellerOf("READY"), beats: (id) => facts[id] ?? null, ...store });
  const base = createCatalogFakeApi({ n: 4, generate: (i) => shown(i) as never });
  const api = { ...base, listBeats: async (...args: Parameters<typeof base.listBeats>) => { // the double's beats have no files nor visibility of their own
    const page = await base.listBeats(...args);
    return { ...page, items: page.items.map((beat) => { const { visibility, hasWav, hasStems } = shown(Number(beat.id.slice(1))); return { ...beat, visibility, hasWav, hasStems }; }) };
  } };
  const real = createCatalogServices({ api: api as never, accountId: "u1", fetchImpl: server.fetchOver(catalogFetch), baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c",
    context: { authority_era: LIB.era, authority_epoch: LIB.epoch, capabilities: { visibility: true, store: true, ...capabilities } } });
  const profile = { getMine: async () => ({ profile: { handle: "alex" }, suggestion: "alex" }) } as unknown as MyProfileApi;
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={{ ...real, profile }} accountId="u1" context={{ authority_era: LIB.era, authority_epoch: LIB.epoch, revision: "1" }} viewportHeightFallback={800} /></div>);
  teardown = () => act(async () => { await real.teardown(); });
  await flush(12);
  const openEdit = async (id: string) => {
    await press(el.querySelector(`[data-beat-card-id="${id}"] .bg-card-more`));
    await press([...document.querySelectorAll('.bg-card-menu [role="menuitem"]')].find((item) => item.textContent === "Edit"));
    await flush();
  };
  const select = async (...ids: string[]) => { await press(byText("Select", el)); for (const id of ids) await press(el.querySelector(`[data-beat-card-id="${id}"] .bg-card-cover`)); await flush(); };
  const puts = () => server.calls.filter((call) => call.method === "PUT").map((call) => [call.path, call.body]);
  return { el, server, patches, openEdit, select, puts };
}

describe("the store is off", () => {
  it("nothing of it is asked nor shows: neither in Edit nor on a selection", async () => {
    const g = await mountGallery({}, { store: undefined });
    await g.openEdit("g1");
    expect(saleRow()).toBeNull();
    expect(document.body.textContent).not.toMatch(/For sale|Stems/);
    await press(document.querySelector('[data-beat-object] ~ * [aria-label="Close"], [aria-label="Close"]'));
    await g.select("g0");
    expect(byText("Sell")).toBeUndefined();
    expect(g.server.calls).toEqual([]);
  });
  it("on, but with no country open to this account: it is told nothing about selling", async () => {
    const other = await mountGallery({ seller: null, countries: [] });
    await other.openEdit("g1");
    expect(saleRow()).toBeNull();
    await press(document.querySelector('[data-beat-object] ~ * [aria-label="Close"], [aria-label="Close"]'));
    await other.select("g0");
    expect(byText("Sell")).toBeUndefined();
  });
  it("who already sells keeps selling even with no country open", async () => {
    const mine = await mountGallery({ countries: [] });
    await mine.openEdit("g1");
    expect(saleRow()).not.toBeNull();
  });
});

describe("Settings → Selling", () => {
  const pane = async (options: Partial<Parameters<typeof storeServer>[0]> = {}) => {
    const server = storeServer({ beats: () => null, ...options });
    const api = createSellerApi({ fetchImpl: server.fetchOver(vi.fn() as never), baseUrl: () => "https://cloud.invalid/api", token: () => "t", csrf: () => "csrf-1", headers: () => LIB });
    const go = vi.fn(), choose = vi.fn();
    const first = await api.status();
    function Host() {
      const [status, setStatus] = React.useState(first);
      const [view, setView] = React.useState<"setup" | "sales">("setup");
      return <SellingPane accountId="u1" api={api} status={status} onStatus={setStatus} view={view} onView={setView} onChooseBeats={choose} go={go} />;
    }
    mount(<Host />); await flush();
    return { server, go, choose };
  };

  it("country, legal name and the terms: only then it goes to Stripe, with the version that was shown", async () => {
    const h = await pane();
    const connect = () => byText("Connect Stripe")!;
    expect(connect().disabled).toBe(true);
    expect(document.querySelector(".bgsl-licenses")).toBeNull(); // the prices come once there is someone to pay
    write(document.querySelector<HTMLSelectElement>('select[aria-label="Country"]')!, "MX");
    write(document.querySelector<HTMLInputElement>('input[placeholder="Legal name"]')!, " Alex Rivera ");
    expect(connect().disabled).toBe(true); // the terms are not accepted yet
    await press(document.querySelector('input[type="checkbox"]'));
    expect(connect().disabled).toBe(false);
    await press(connect());
    const sent = h.server.calls.at(-1)!;
    expect([sent.method, sent.path, sent.body]).toEqual(["POST", "/seller/onboarding", { country: "MX", legalName: "Alex Rivera", termsVersion: "v2", accept: true }]);
    expect(sent.headers.get("X-BeatGaler-CSRF")).toBe("csrf-1");
    expect(h.go).toHaveBeenCalledWith("https://connect.stripe.com/setup/s/test");
    // Back with the browser's own Back, the same page is shown again: it can go on.
    const submit = () => document.querySelector<HTMLButtonElement>('.bgsl-setup button[type="submit"]')!;
    expect(submit().disabled).toBe(true);
    act(() => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
    expect(submit().disabled).toBe(false);
  });
  it("a country where the store is not open cannot go on", async () => {
    await pane();
    write(document.querySelector<HTMLSelectElement>('select[aria-label="Country"]')!, "OTHER");
    expect(document.body.textContent).toContain("isn't available in your country yet");
    expect(byText("Connect Stripe")).toBeUndefined();
  });
  it("a country Stripe itself refuses is explained, and another can be chosen right there", async () => {
    const h = await pane({ stripeRefuses: ["MX"] });
    const country = document.querySelector<HTMLSelectElement>('select[aria-label="Country"]')!;
    write(country, "MX");
    write(document.querySelector<HTMLInputElement>('input[autocomplete="name"]')!, "Alex Rivera");
    await press(document.querySelector('.bgsl-accept input'));
    await press(byText("Connect Stripe"));
    expect(document.body.textContent).toContain("Stripe doesn't open seller accounts in that country yet");
    expect(h.go).not.toHaveBeenCalled();
    write(country, "US");
    await press(byText("Connect Stripe"));
    expect(h.go).toHaveBeenCalledWith("https://connect.stripe.com/setup/s/test");
  });
  it("Stripe is still checking: «Check again» reads it again and says «Ready to sell»; from there, straight to choosing beats", async () => {
    const h = await pane({ seller: sellerOf("RESTRICTED") });
    expect(document.body.textContent).toContain("Stripe is checking your account");
    await press(byText("Check again"));
    expect(document.body.textContent).toContain("Ready to sell");
    await press(byText("Choose beats"));
    expect(h.choose).toHaveBeenCalledOnce();
  });
  it("the prices come with the suggested ones, Exclusive off, and what is written is kept", async () => {
    await pane({ seller: sellerOf("READY") });
    const prices = () => [...document.querySelectorAll<HTMLInputElement>(".bgsl-licenses input")].map((input) => input.value);
    expect(prices()).toEqual(["29", "49", "99", "199", "499"]);
    expect(toggle("Sell Exclusive")!.getAttribute("aria-checked")).toBe("false");
    // No beat in front: nothing is blocked nor crossed out.
    expect(document.querySelectorAll('.bgsl-licenses s, .bgsl-licenses :disabled')).toHaveLength(0);
    const basic = document.querySelector<HTMLInputElement>(".bgsl-licenses input")!;
    act(() => basic.focus()); write(basic, "35"); act(() => basic.blur());
    for (const root of roots) act(() => root.unmount()); roots = [];
    await pane({ seller: sellerOf("READY") });
    expect(prices()[0]).toBe("35");
  });
  it("new Store Terms: it says nobody can buy and what is new; one box and one button open the store again, without going to Stripe", async () => {
    const h = await pane({ seller: sellerOf("SIGNATURE_REQUIRED") });
    expect(document.body.textContent).toMatch(/Accept the new Store Terms to sell again\. They now cover sales with PayPal, and the VAT that BeatGaler adds and pays/);
    expect(document.body.textContent).toContain("with my legal name, Alex Rivera");
    expect(byText("Accept")!.disabled).toBe(true);
    await press(document.querySelector('input[type="checkbox"]'));
    await press(byText("Accept"));
    expect(h.server.calls.filter((call) => call.method === "POST").map((call) => [call.path, call.body])).toEqual([["/seller/onboarding", { country: "MX", legalName: "Alex Rivera", termsVersion: "v2", accept: true }]]);
    expect(h.go).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Ready to sell");
  });
  it("the sales: what, which license, who, when, how much, and what is not a plain sale; the money itself is in Stripe", async () => {
    await pane({ seller: sellerOf("READY"), sales: [sale(), sale({ orderId: "o2", beatName: "Bloom", tier: "BASIC", amountMinor: 2900, status: "REFUNDED" })] });
    await press(byText("Sales"));
    const rows = [...document.querySelectorAll("[data-sale]")].map((row) => row.textContent);
    expect(rows[0]).toMatch(/^KairoPremium · Mika Sol · Dec 24.*\$49$/);
    expect(rows[1]).toMatch(/^Bloom.*Refunded\$29$/);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await press(byText("Open Stripe"));
    expect(open.mock.calls[0][0]).toMatch(/^https:\/\/dashboard\.stripe\.com/);
  });
  it("a country paid by PayPal: the same form, with one option and its name; the money is in PayPal", async () => {
    const h = await pane({ countries: ["MX", "AR"], paypal: ["AR"] });
    const country = document.querySelector<HTMLSelectElement>('select[aria-label="Country"]')!;
    write(country, "MX");
    expect(byText("Connect Stripe")).toBeDefined();
    expect(document.body.textContent).not.toContain("approve $1");
    write(country, "AR");
    expect(document.body.textContent).toContain("straight to your PayPal");
    expect(document.body.textContent).toContain("PayPal will ask you to approve $1. We never charge it.");
    expect(document.body.textContent).not.toContain("Stripe");
    write(document.querySelector<HTMLInputElement>('input[autocomplete="name"]')!, "Alex Rivera");
    await press(document.querySelector('.bgsl-accept input'));
    await press(byText("Connect PayPal"));
    expect(h.go).toHaveBeenCalledWith("https://www.paypal.com/checkoutnow?token=ORDER1");
  });
  it("who is paid by PayPal opens PayPal from the sales", async () => {
    await pane({ seller: sellerOf("READY", { provider: "PAYPAL", country: "AR" }), sales: [sale(), sale({ orderId: "o2", status: "REVOKED", refundDue: true })] });
    expect(document.body.textContent).toContain("Straight to your PayPal");
    await press(byText("Sales"));
    expect(document.querySelector('[data-sale="o2"]')!.textContent).toContain("Refund it in PayPal");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await press(byText("Open PayPal"));
    expect(open.mock.calls[0][0]).toBe("https://www.paypal.com/");
  });
});

describe("back from PayPal", () => {
  const store = { seller: null, countries: ["AR"], paypal: ["AR"] };
  it("connects the account that approved, opens Selling on «Ready to sell» and cleans the address", async () => {
    window.history.replaceState(null, "", "/gallery?store=paypal-return&token=ORDER1&PayerID=X&keep=1");
    const g = await mountGallery({ ...store, trip: { country: "AR" } });
    expect(g.server.calls[0]).toMatchObject({ method: "POST", path: "/seller/paypal" });
    expect(g.server.calls[0].body).toEqual({}); // nothing of the address is sent: the server knows which order it was
    expect(document.body.textContent).toContain("Ready to sell");
    expect(document.body.textContent).toContain("Straight to your PayPal");
    expect(window.location.search).toBe("?keep=1");
  });
  it.each([
    ["too late", {}, "That took too long. Connect PayPal again."],
    ["not verified", { trip: {}, paypalRefuses: "NOT_VERIFIED" }, "Verify your account in PayPal first"],
    ["another country", { trip: {}, paypalRefuses: "OTHER_COUNTRY" }, "That PayPal is from another country"],
  ])("%s: it says so over the form, ready to try again", async (_, change, text) => {
    window.history.replaceState(null, "", "/gallery?store=paypal-return&token=ORDER1");
    await mountGallery({ ...store, ...change });
    expect(document.body.textContent).toContain(text);
    expect(byText("Connect PayPal")).toBeDefined();
    expect(window.location.search).toBe("");
  });
  it.each([[2, "Ready to sell", 3], [3, "PayPal didn't answer", 3]])("PayPal doesn't answer %i times: it is asked again with the same approval", async (paypalSilent, text, asked) => {
    const later = window.setTimeout; // its pauses, at once
    const pauses = vi.spyOn(window, "setTimeout").mockImplementation(((run: () => void, ms?: number) => later(run, ms === 2_000 ? 0 : ms)) as typeof window.setTimeout);
    window.history.replaceState(null, "", "/gallery?store=paypal-return&token=ORDER1");
    const g = await mountGallery({ ...store, trip: { country: "AR" }, paypalSilent });
    await flush();
    pauses.mockRestore();
    expect(document.body.textContent).toContain(text);
    expect(g.server.calls.filter((call) => call.path === "/seller/paypal")).toHaveLength(asked);
  });
  it("who said no in PayPal is back in the form, and nothing is connected", async () => {
    window.history.replaceState(null, "", "/gallery?store=paypal-canceled&token=ORDER1");
    const g = await mountGallery({ ...store, trip: { country: "AR" } });
    expect(g.server.calls.map((call) => call.path)).not.toContain("/seller/paypal");
    expect(byText("Connect PayPal")).toBeDefined();
    expect(window.location.search).toBe("");
  });
  it("in Edit, what is missing has its name", async () => {
    const g = await mountGallery(store);
    await g.openEdit("g0");
    await press(toggle("For sale"));
    await press(byText("Put on sale") ?? byText("Save prices"));
    expect(saleRow()!.textContent).toContain("Connect PayPal to start selling");
  });
});

describe("back from Stripe and «View» in the Inbox", () => {
  it("reads the account again, opens Selling on «Ready to sell» and cleans the address", async () => {
    window.history.replaceState(null, "", "/gallery?store=onboarding-return");
    const g = await mountGallery({ seller: sellerOf("ONBOARDING") });
    expect(g.server.calls[0]).toMatchObject({ method: "POST", path: "/seller/refresh" });
    expect(document.body.textContent).toContain("Ready to sell");
    expect(window.location.search).toBe("");
  });
  it("a sale is a row that says who bought what, and opens the sales", async () => {
    const row = inboxRow(notice(3, "SALE", { actor: null, subject: { orderId: "o1", beatId: "g1", name: "Kairo", tier: "PREMIUM", amountMinor: 4900, buyerName: "Mika Sol" } }), Date.now())!;
    expect(row).toMatchObject({ sale: true, title: [{ bold: "Mika Sol" }, " bought ", { bold: "Kairo" }], note: "Premium license · $49" });
    // Paid with PayPal and couldn't be: the seller has to return it, and the sale says so.
    const back = inboxRow(notice(4, "SALE", { actor: null, subject: { orderId: "o1", beatId: "g1", name: "Kairo", tier: "EXCLUSIVE", amountMinor: 4900, buyerName: "Mika Sol", refund: true } }), Date.now())!;
    expect(back).toMatchObject({ sale: true, title: ["Refund ", { bold: "Mika Sol" }, " in PayPal"], note: "Kairo · $49 · The sale couldn't be completed" });
    await mountGallery({ sales: [sale()] });
    await act(async () => { openSales(); }); await flush();
    expect(document.querySelector('[data-sale="o1"]')).not.toBeNull();
  });
});

describe("«For sale» in Edit", () => {
  it("on: the window with the licenses filled in, one press and it is on sale; off: it leaves the store at once", async () => {
    const g = await mountGallery();
    await g.openEdit("g0");
    await press(toggle("For sale"));
    await press(byText("Put on sale"));
    expect(g.puts()).toEqual([["/beats/g0/listing", { tiers: { BASIC: { priceMinor: 2900 }, PREMIUM: { priceMinor: 4900 }, TRACKOUT: { priceMinor: 9900 }, UNLIMITED: { priceMinor: 19900 } }, includeProject: false, samples: false }]]);
    expect(saleRow()!.textContent).toContain("From $29 · 4 licenses");
    await press(toggle("For sale"));
    expect(g.puts().at(-1)).toEqual(["/beats/g0/listing", { tiers: {}, includeProject: false }]);
    expect(toggle("For sale")!.getAttribute("aria-checked")).toBe("false");
  });
  it("when it can't be taken off the store, that is said as the error it is", async () => {
    let gone = false;
    const g = await mountGallery({ beats: () => (gone ? null : { public: true, classes: ["MP3"] }) });
    await g.openEdit("g0");
    await press(toggle("For sale"));
    await press(byText("Put on sale"));
    gone = true;
    await press(toggle("For sale"));
    expect(document.querySelector("[data-notice-tone]")?.getAttribute("data-notice-tone")).toBe("error");
    expect(toggle("For sale")!.getAttribute("aria-checked")).toBe("true");
  });
  it("only the MP3: what can't be sold is off and blocked, says what it needs, and is not sent", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    await press(toggle("For sale"));
    expect(lines()).toEqual(["Basic: MP3 [on]", "Premium: Needs the WAV [blocked]", "Trackout: Needs the WAV and stems [blocked]", "Unlimited: Needs the WAV [blocked]", "Exclusive: Needs the WAV [blocked]"]);
    await press(byText("Put on sale"));
    expect(g.puts().at(-1)![1]).toEqual({ tiers: sent(["BASIC"]), includeProject: false, samples: false });
    expect(saleRow()!.textContent).toContain("From $29 · 1 license");
  });
  it("MP3 and WAV: Unlimited and Exclusive are sold without stems, crossed out; only Trackout is blocked", async () => {
    const g = await mountGallery({}, {}, ["MP3", "WAV"]);
    await g.openEdit("g0");
    await press(toggle("For sale"));
    expect(lines()).toEqual(["Basic: MP3 [on]", "Premium: MP3, WAV [on]", "Trackout: Needs stems [blocked]", "Unlimited: MP3, WAV, no stems [on]", "Exclusive: MP3, WAV, no stems [off]"]);
    expect(crossedOut()).toEqual(["UNLIMITED", "EXCLUSIVE"]);
    await press(toggle("Sell Exclusive"));
    await press(byText("Put on sale"));
    expect(g.puts().at(-1)![1]).toEqual({ tiers: sent(["BASIC", "PREMIUM", "UNLIMITED", "EXCLUSIVE"]), includeProject: false, samples: false });
    expect(saleRow()!.textContent).toContain("4 licenses");
  });
  it("adding the file from its line brings the license back as it usually is, also on a beat already on sale; Save is still needed", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    await press(toggle("For sale"));
    await press(byText("Put on sale"));
    await press(byText("Prices"));
    await pick(() => press(document.querySelector('[data-license="PREMIUM"] button[aria-label^="Add WAV"]')), "take.wav");
    expect(lines()).toEqual(["Basic: MP3 [on]", "Premium: MP3, WAV [on]", "Trackout: Needs stems [blocked]", "Unlimited: MP3, WAV, no stems [on]", "Exclusive: MP3, WAV, no stems [off]"]);
    expect(document.body.textContent).toContain("Save the beat to add the WAV.");
    await press(byText("Save", document.querySelector(".bgsl-window")!));
    expect(g.puts().at(-1)![1]).toEqual({ tiers: sent(["BASIC", "PREMIUM", "UNLIMITED"]), includeProject: false, samples: false });
  });
  it("a private beat is made public first, said and by one press; without Stripe the prices are kept and it says what is missing", async () => {
    const g = await mountGallery({ seller: null });
    await g.openEdit("g2");
    await press(toggle("For sale"));
    expect(document.body.textContent).toMatch(/It will show on beatgaler\.com\/alex.*rights to sell it/);
    await press(byText("Make public and sell"));
    expect(g.patches).toEqual(["g2"]);
    expect(g.puts()).toHaveLength(1);
    expect(saleRow()!.textContent).toMatch(/Connect Stripe to start selling/);
  });
});

describe("beats with samples that are not cleared", () => {
  const SAMPLES = "Contains uncleared samples";
  it("one switch, off at first and with nothing else to fill in; the beat remembers it", async () => {
    const g = await mountGallery();
    await g.openEdit("g0");
    await press(toggle("For sale"));
    expect(toggle(SAMPLES)!.getAttribute("aria-checked")).toBe("false");
    expect(document.body.textContent).toContain("except any samples declared here.");
    await press(toggle(SAMPLES));
    await press(byText("Put on sale"));
    expect(g.puts().at(-1)![1]).toMatchObject({ samples: true });
    await press(byText("Prices"));
    expect(toggle(SAMPLES)!.getAttribute("aria-checked")).toBe("true");
    await press(toggle(SAMPLES));
    await press(byText("Save", document.querySelector(".bgsl-window")!));
    expect(g.puts().at(-1)![1]).toMatchObject({ samples: false });
  });
  it("on a selection, the same switch for all; off, it does not erase what a beat already said", async () => {
    const g = await mountGallery();
    await g.select("g0", "g1");
    await press(byText("Sell"));
    await press(byText("Put 2 beats on sale"));
    expect(g.puts().every(([, body]) => !("samples" in (body as object)))).toBe(true);
    await g.select("g0", "g1");
    await press(byText("Sell"));
    await press(toggle(SAMPLES));
    await press(byText("Put 2 beats on sale"));
    expect(g.puts().slice(-2).map(([, body]) => (body as { samples: unknown }).samples)).toEqual([true, true]);
  });
});

describe("new Store Terms, for who was already selling", () => {
  const paused = () => document.body.textContent!.includes("Your store is paused");
  it("the Gallery says it by itself; accepting opens the store there, and it is not asked again", async () => {
    const g = await mountGallery({ seller: sellerOf("SIGNATURE_REQUIRED") });
    expect(paused()).toBe(true);
    await press(document.querySelector('input[type="checkbox"]'));
    await press(byText("Accept"));
    expect(paused()).toBe(false);
    expect(document.body.textContent).toContain("Your store is open again");
    expect(g.server.state.seller).toMatchObject({ state: "READY", signedTermsVersion: "v2" });
  });
  it("closed, it can wait: the beat itself says why nobody can buy it, and leads to it", async () => {
    const g = await mountGallery({ seller: sellerOf("SIGNATURE_REQUIRED") });
    await press(document.querySelector('[role="dialog"] [aria-label="Close"], .bg-object [aria-label="Close"]'));
    expect(paused()).toBe(false);
    await g.openEdit("g0");
    await press(toggle("For sale"));
    expect(document.body.textContent).toContain("New Store TermsNobody can buy until you accept them");
    await press(byText("Put on sale"));
    expect(saleRow()!.textContent).toContain("Accept the new Store Terms to start selling");
    await press(byText("Prices"));
    await press(byText("Review"));
    expect(byText("Accept")).toBeTruthy();
  });
  it("who never finished with Stripe is not interrupted", async () => {
    await mountGallery({ seller: sellerOf("SIGNATURE_REQUIRED", { chargesEnabled: false }) });
    expect(paused()).toBe(false);
  });
});

describe("«Sell» on a selection", () => {
  it("a license that some beat can't have is blocked for all, one line says why; one press puts them all on sale with the rest", async () => {
    const g = await mountGallery();
    await g.select("g0", "g1", "g2");
    await press(byText("Sell"));
    expect(lines()).toEqual(["Basic: MP3 [on]", "Premium: MP3, WAV [blocked]", "Trackout: MP3, WAV, stems [blocked]", "Unlimited: MP3, WAV, no stems [blocked]", "Exclusive: MP3, WAV, no stems [blocked]"]);
    expect(document.body.textContent).toContain("1 beat without WAV, 2 without stemsSome licenses stay off without them");
    expect(document.body.textContent).toContain("Make 1 beat public");
    await press(byText("Put 3 beats on sale"));
    await flush();
    expect(g.puts().map(([path]) => path).sort()).toEqual(["/beats/g0/listing", "/beats/g1/listing", "/beats/g2/listing"]);
    expect(g.puts().map(([, body]) => (body as { tiers: object }).tiers)).toEqual(Array(3).fill(sent(["BASIC"])));
    expect(g.patches).toEqual(["g2"]);
    expect(document.body.textContent).toContain("3 beats on sale");
  });
  it("only stems missing: Trackout alone is blocked, and the beats left private don't count", async () => {
    const g = await mountGallery();
    await g.select("g0", "g2");
    await press(byText("Sell"));
    expect(document.body.textContent).toContain("1 beat without stemsTrackout stays off without them");
    expect(crossedOut()).toEqual(["UNLIMITED", "EXCLUSIVE"]);
    await press(toggle("Make the private beats public")); // only g0 is left, with every file
    expect(lines().filter((line) => /blocked|no stems/.test(line))).toEqual([]);
  });
  it("without making them public, the private ones are left alone", async () => {
    const g = await mountGallery();
    await g.select("g0", "g2");
    await press(byText("Sell"));
    await press(toggle("Make the private beats public"));
    await press(byText("Put 1 beat on sale"));
    expect(g.patches).toEqual([]);
    expect(g.puts().map(([path]) => path)).toEqual(["/beats/g0/listing"]);
  });
});

it("the licenses here are the server's: same files needed, same extras, same prices", () => {
  const server = createRequire(import.meta.url)("../../cloud-server/store/licenses.js") as { TIERS: string[]; licenseOf: (tier: string) => { name: string; needs: string[]; extras: string[]; suggestedPriceMinor: number } };
  expect(LICENSES.map(({ tier, name, needs, extras, suggestedMinor }) => ({ tier, name, needs, extras, suggestedMinor })))
    .toEqual(server.TIERS.map((tier) => { const { name, needs, extras, suggestedPriceMinor } = server.licenseOf(tier); return { tier, name, needs, extras, suggestedMinor: suggestedPriceMinor }; }));
});

describe("many beats at once", () => {
  const beat = (n: number, change: Partial<SaleBeat> = {}): SaleBeat => ({ id: `b${n}`, version: "1", public: true, copy: false, hasWav: true, hasStems: false, ...change });
  const tiers = listingTiers(SUGGESTED);
  it("one that fails, or that its folder keeps private, never stops the rest", async () => {
    const sell = vi.fn(async (id: string) => { if (id === "b1") throw new CatalogApiError(500, "X", "x"); return {} as never; });
    const patchBeat = vi.fn(async () => ({ status: "error", error: new CatalogApiError(409, "FOLDER_CONTROLS_VISIBILITY", "folder") }) as never);
    const result = await sellBeats({ beats: [beat(0), beat(1), beat(2, { public: false }), beat(3), beat(4), beat(5)], tiers, api: { sell }, mutations: { patchBeat } });
    expect(result).toEqual({ sold: 4, inFolder: 1, failed: 1 });
    expect(bulkText(result)).toBe("4 beats on sale. Not on sale: 1 beat in a private folder, 1 beat failed: try again");
    expect(sell.mock.calls.map(([id]) => id)).not.toContain("b2");
  });
  it("at most four at a time, and closing the window starts no more", async () => {
    let live = 0, most = 0, closed = false;
    const sell = vi.fn(async () => { most = Math.max(most, ++live); await new Promise((r) => setTimeout(r, 1)); live--; return {} as never; });
    const result = await sellBeats({ beats: Array.from({ length: 40 }, (_, n) => beat(n)), tiers, api: { sell }, mutations: { patchBeat: vi.fn() }, onProgress: (done) => { if (done === 8) closed = true; }, stopped: () => closed });
    expect(most).toBe(4);
    expect(result.sold).toBeLessThan(13);
  });
  it("the selection is read whole, beyond the page on screen, without other people's beats, and stops when it has them all", async () => {
    const pages = [0, 1, 2].map((p) => ({ items: Array.from({ length: 3 }, (_, i) => ({ id: `p${p}-${i}`, version: "1", hasWav: true, hasStems: false, visibility: "PUBLIC", ...(p === 0 && i === 0 ? { owner: { userId: "x" } } : {}) })), nextCursor: p < 2 ? `c${p + 1}` : null }));
    const listBeats = vi.fn(async ({ cursor }: { cursor?: string | null }) => pages[cursor ? Number(cursor.slice(1)) : 0] as never);
    const read = createSelectedBeatsReader({ listBeats, query: () => ({}) as never, selection: () => ({ selectionId: "s1", count: 3 }),
      getSelection: async (_id, ids) => ({ defaultSelected: false, flags: Object.fromEntries(ids.map((id) => [id, ["p0-1", "p1-0", "p1-2"].includes(id)])) }) });
    expect((await read()).map((b) => b.id)).toEqual(["p0-1", "p1-0", "p1-2"]);
    expect(listBeats).toHaveBeenCalledTimes(2);
  });
});
