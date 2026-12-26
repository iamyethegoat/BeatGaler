// @vitest-environment jsdom
// Beta testers (owner, 23-dic): the personal link beatgaler.com/beta/<code> kept on the device and redeemed once there is an
// account; what the person is told; the line of the plan; the notices near the end of the beta and during the discount window;
// the beta price on the plan cards; the owner's row that creates links; and the «Beta» label beside BeatGaler's name.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ plan: vi.fn(), claim: vi.fn(), links: vi.fn(), create: vi.fn(), order: [] as string[] }));
vi.mock("../../src/features/auth/accountApi", async (original) => ({ ...(await original<object>()),
  getBeatGalerCurrentPlan: (...args: unknown[]) => { api.order.push("plan"); return api.plan(...args); },
  claimBeatGalerBeta: (...args: unknown[]) => { api.order.push("claim"); return api.claim(...args); },
  listBeatGalerBetaLinks: api.links, createBeatGalerBetaLink: api.create }));
vi.mock("../../src/features/analytics/analytics", async (original) => ({ ...(await original<object>()), track: () => {} }));

import { betaAddress, betaClaimNotice, betaDate, captureBetaLink, claimPendingBeta } from "../../src/features/billing/betaLink";
import { betaCatalog, betaPhase, planDiscount, planPrice, planStatus } from "../../src/features/billing/billingPresentation";
import { BetaLinks } from "../../src/features/billing/BetaLinks";
import { NearLimitNotice, betaNotice } from "../../src/features/billing/NearLimitNotice";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import LandingPage from "../../src/features/design/LANDING/LandingPage";
import type { BeatGalerAccount, BeatGalerPlanDefinition } from "../../src/features/auth/accountTypes";
import { mountEditHarness, type EditHarness } from "../helpers/catalogEditHarness";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const at = (iso: string) => Date.parse(iso);
const DATES = { ends_at: at("2027-03-31T23:59:59Z"), notice_from: at("2027-03-18T00:00:00Z"), discount_from: at("2027-04-01T00:00:00Z"), discount_until: at("2027-04-15T00:00:00Z") };
const UNTIL = DATES.ends_at;
const CODE = "k7m2p9x4qa";
const open = (pathname: string) => { const replaceState = vi.fn(); return { kept: captureBetaLink({ pathname }, { replaceState }), replaceState }; };
const httpError = (status: number) => Object.assign(new Error("refused"), { status });

type Plan = NonNullable<BeatGalerAccount["plan"]>;
const plan = (overrides: Partial<Plan> = {}): Plan => ({
  base_plan_id: "free", effective_plan_id: "highest_paid", label: "Studio", effective_until: UNTIL, access_source: "beta_tester", beta: DATES, initial_checkout_allowed: true,
  entitlements: { upload_project: true, bulk_youtube_upload: "none", early_access: false },
  quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000, youtube_uploads_per_day: null, youtube_uploads_per_month: null },
  access: {
    commercialPlanId: "free", commercialAccessPlanId: null, commercialAccessState: "none", effectivePlanId: "paid_entry",
    capabilities: { upload_project: true, early_access: false }, quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000 }, accessSources: [], nextRecalculationAt: null,
    billing: { paidThrough: null, graceUntil: null, cancelAtPeriodEnd: false, nextPlanId: null, nextPlanEffectiveAt: null },
  }, ...overrides,
} as Plan);
const afterBeta = (overrides: Partial<Plan> = {}) => plan({ effective_plan_id: "free", label: "Free", effective_until: null, access_source: "none", ...overrides });

let host: HTMLElement; let root: Root;
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); api.order.length = 0;
  for (const mock of [api.plan, api.claim, api.links, api.create]) mock.mockReset();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const click = async (text: string) => { const b = button(text); if (!b) throw new Error(`no button ${text}`); await act(async () => { b.click(); await Promise.resolve(); await Promise.resolve(); }); };

describe("a personal beta link", () => {
  it("/beta/<code> is kept on the device and the visit goes on at the start; anything else is left alone", () => {
    for (const path of [`/beta/${CODE}`, `/beta/${CODE}/`, `/Beta/${CODE.toUpperCase()}`]) {
      localStorage.clear();
      const { kept, replaceState } = open(path);
      expect(kept).toBe(true);
      expect(replaceState).toHaveBeenCalledWith(null, "", "/");
      expect(JSON.parse(localStorage.getItem("beatgaler.beta.v1")!).code).toBe(CODE);
    }
    localStorage.clear();
    for (const path of ["/", "/beta", "/beta/", "/beta/short", `/beta/${CODE}/x`, `/beta/${CODE}!`, `/i/${CODE}`, "/gallery"]) {
      const { kept, replaceState } = open(path);
      expect(kept).toBe(false);
      expect(replaceState).not.toHaveBeenCalled();
    }
    expect(localStorage.getItem("beatgaler.beta.v1")).toBeNull();
    expect(betaAddress(CODE)).toBe(`beatgaler.com/beta/${CODE}`);
  });

  it("nothing is redeemed for whoever did not come through a link", async () => {
    const claim = vi.fn();
    expect(await claimPendingBeta(claim)).toBeNull();
    expect(claim).not.toHaveBeenCalled();
  });

  it("redeems once: an answer or a refusal that will not change forgets the link, a failure that may pass keeps it", async () => {
    open(`/beta/${CODE}`);
    expect(await claimPendingBeta(async () => { throw new Error("offline"); })).toBeNull();
    expect(await claimPendingBeta(async () => { throw httpError(503); })).toBeNull();
    expect(await claimPendingBeta(async () => { throw httpError(401); })).toBeNull(); // not signed in yet: the next sign-in redeems it
    const claim = vi.fn(async () => ({ result: "ok" as const, until: UNTIL }));
    expect(await claimPendingBeta(claim)).toEqual({ result: "ok", until: UNTIL });
    expect(claim).toHaveBeenCalledWith(CODE);
    expect(await claimPendingBeta(claim)).toBeNull();
    expect(claim).toHaveBeenCalledTimes(1);

    open(`/beta/${CODE}`);
    expect(await claimPendingBeta(async () => { throw httpError(409); })).toBeNull();
    expect(await claimPendingBeta(claim)).toBeNull();
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("a link opened more than 14 days ago, or a damaged one, is forgotten", async () => {
    const claim = vi.fn();
    open(`/beta/${CODE}`);
    expect(await claimPendingBeta(claim, localStorage, Date.now() + 15 * 24 * 3_600_000)).toBeNull();
    expect(localStorage.getItem("beatgaler.beta.v1")).toBeNull();
    localStorage.setItem("beatgaler.beta.v1", JSON.stringify({ code: "<script>", at: Date.now() }));
    expect(await claimPendingBeta(claim)).toBeNull();
    expect(claim).not.toHaveBeenCalled();
  });

  it("says what happened: a place until the end date, a link that is not valid, or a beta that ended", () => {
    expect(betaDate(UNTIL)).toBe("Mar 31, 2027");
    expect(betaDate(DATES.discount_until - 1, false)).toBe("Apr 14");
    expect(betaClaimNotice({ result: "ok", until: UNTIL })).toEqual({ tone: "success", text: "You're a beta tester. Studio is free until Mar 31, 2027." });
    expect(betaClaimNotice({ result: "invalid", until: UNTIL })).toEqual({ tone: "info", text: "This beta link was already used or isn't valid." });
    expect(betaClaimNotice({ result: "ended", until: UNTIL })).toEqual({ tone: "info", text: "The beta has ended." });
  });
});

describe("the plan of a beta tester", () => {
  it("reads «Beta tester · Studio free until Mar 31, 2027»; any other access keeps its own line", () => {
    expect(planStatus(plan(), [])).toEqual(["Beta tester · Studio free until Mar 31, 2027"]);
    expect(planStatus(plan({ access_source: "welcome" }), [])).toEqual([expect.stringContaining("Access through")]);
    expect(planStatus(plan({ access_source: "paid" }), [])).toEqual([expect.stringContaining("Access through")]);
  });
});

describe("the beta's calendar", () => {
  const moments: Array<[string, ReturnType<typeof betaPhase>]> = [
    ["2027-03-17T23:59:59Z", null], ["2027-03-18T00:00:00Z", "ending"], ["2027-03-31T23:59:59Z", "ending"],
    ["2027-04-01T00:00:00Z", "discount"], ["2027-04-14T23:59:59Z", "discount"], ["2027-04-15T00:00:00Z", null],
  ];
  it("the last two weeks, then the discount from April 1 to April 14; only for a beta tester who does not pay yet", () => {
    for (const [iso, phase] of moments) expect([iso, betaPhase(iso < "2027-04" ? plan() : afterBeta(), at(iso))]).toEqual([iso, phase]);
    expect(betaPhase(plan({ beta: undefined }), at("2027-03-20T00:00:00Z"))).toBeNull();
    expect(betaPhase(afterBeta({ beta: undefined }), at("2027-04-02T00:00:00Z"))).toBeNull();
    expect(betaPhase(plan({ base_plan_id: "paid_entry" }), at("2027-03-20T00:00:00Z"))).toBeNull(); // already a subscriber
    expect(betaPhase(null, at("2027-04-02T00:00:00Z"))).toBeNull();
  });

  it("the notice says the end date, then the discount and its last day", () => {
    expect(betaNotice(plan(), at("2027-03-17T12:00:00Z"))).toBeNull();
    expect(betaNotice(plan(), at("2027-03-18T12:00:00Z"))).toEqual({ id: "beta-ending", text: "Your beta ends Mar 31 — then 70% off your first year, billed yearly" });
    expect(betaNotice(afterBeta(), at("2027-04-01T12:00:00Z"))).toEqual({ id: "beta-discount", text: "70% off your first year, billed yearly — ends Apr 14" });
    expect(betaNotice(afterBeta(), at("2027-04-15T12:00:00Z"))).toBeNull();
    expect(betaNotice(afterBeta({ beta: undefined }), at("2027-04-01T12:00:00Z"))).toBeNull();
  });

  it("the Gallery's pill shows it with «See plans», once per session and per notice, before the beat limit's", async () => {
    const onUpgrade = vi.fn();
    const show = (now: string, current: Plan, beats = 0) => act(() => root.render(<NearLimitNotice plan={current} beats={beats} onUpgrade={onUpgrade} now={at(now)} />));
    show("2027-03-10T00:00:00Z", plan());
    expect(host.textContent).toBe("");
    show("2027-03-20T00:00:00Z", plan(), 95);
    expect(host.querySelector("[role=status]")?.textContent).toContain("Your beta ends Mar 31 — then 70% off your first year, billed yearly");
    await click("See plans");
    expect(onUpgrade).toHaveBeenCalledTimes(1);
    // Closed: the limit's own notice takes its place, and the next beta notice still shows when its day comes.
    expect(host.querySelector("[role=status]")?.textContent).toContain("95 of 100 beats used.");
    expect(button("Upgrade")).toBeTruthy();
    show("2027-04-02T00:00:00Z", afterBeta());
    expect(host.querySelector("[role=status]")?.textContent).toContain("70% off your first year, billed yearly — ends Apr 14");
    await act(async () => { (host.querySelector('[aria-label="Dismiss"]') as HTMLElement).click(); });
    expect(host.textContent).toBe("");
    act(() => root.unmount()); root = createRoot(host);
    show("2027-04-03T00:00:00Z", afterBeta());
    expect(host.textContent).toBe(""); // still dismissed in this session
  });
});

describe("the beta price on the plans", () => {
  const catalog: BeatGalerPlanDefinition[] = [
    { id: "free", label: "Free", price: { amount_minor: 0, currency: "usd", interval: null, offer_id: null }, prices: [], entitlements: { upload_project: false, early_access: false }, quotas: { max_beats: 20, max_project_zip_bytes: 0 } },
    { id: "paid_entry", label: "Producer", entitlements: { upload_project: true, early_access: false }, quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000 },
      price: { amount_minor: 699, currency: "usd", interval: "month", offer_id: "entry" },
      prices: [{ amount_minor: 699, currency: "usd", interval: "month", offer_id: "entry" },
        { amount_minor: 4900, list_amount_minor: 8388, discount_first_year: true, currency: "usd", interval: "year", offer_id: "entry_year", beta_amount_minor: 2516 }] },
    { id: "highest_paid", label: "Studio", price: { amount_minor: 1199, currency: "usd", interval: "month", offer_id: "highest" }, prices: [{ amount_minor: 1199, currency: "usd", interval: "month", offer_id: "highest" },
      { amount_minor: 14388, currency: "usd", interval: "year", offer_id: "highest_year", beta_amount_minor: 4316 }], entitlements: { upload_project: true, early_access: true }, quotas: { max_beats: null, max_project_zip_bytes: 1_900_000_000 } },
  ];
  const inWindow = at("2027-04-02T12:00:00Z");

  it("inside the window a beta tester sees the beta price against the full one, the saving in dollars and its last day", () => {
    const shown = betaCatalog(catalog, afterBeta(), inWindow);
    expect(planPrice(shown[1], "year")).toBe("USD 25.16 / year");
    expect(planDiscount(shown[1], "year")).toEqual({ before: "USD 6.99", saving: "USD 58.72", firstYear: true, ends: "Apr 14" });
    expect(planPrice(shown[2], "year")).toBe("USD 43.16 / year");
    expect(planDiscount(shown[2], "year")).toEqual({ before: "USD 11.99", saving: "USD 100.72", firstYear: true, ends: "Apr 14" });
    // Polar gives no beta price by the month: the normal one, without a discount.
    for (const [item, price] of [[shown[1], "USD 6.99 / month"], [shown[2], "USD 11.99 / month"]] as const) expect([planPrice(item, "month"), planDiscount(item, "month")]).toEqual([price, null]);
    expect(shown[0]).toEqual(catalog[0]);
  });

  it("anyone else, and a beta tester outside the window, sees the normal prices", () => {
    for (const [who, when] of [[afterBeta({ beta: undefined }), inWindow], [null, inWindow], [afterBeta({ base_plan_id: "paid_entry" }), inWindow],
      [plan(), at("2027-03-31T12:00:00Z")], [afterBeta(), at("2027-04-15T00:00:00Z")]] as const) {
      expect(betaCatalog(catalog, who, when)).toBe(catalog);
    }
    expect(planDiscount(catalog[1], "year")).toEqual({ before: "USD 6.99", saving: "USD 34.88", firstYear: true });
    expect(planDiscount(catalog[1], "month")).toBeNull();
  });
});

describe("the owner's beta links", () => {
  it("lists them with who used each, and «Create beta link» makes one and copies its address", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    api.links.mockResolvedValue([{ code: "aaaaaaaaaa", created_at: 2, used: true, used_by: "@goat" }, { code: "bbbbbbbbbb", created_at: 1, used: false, used_by: null }]);
    api.create.mockResolvedValue({ code: CODE, created_at: 3, used: false, used_by: null });
    await act(async () => { root.render(<BetaLinks />); await Promise.resolve(); await Promise.resolve(); });
    expect(host.textContent).toContain("1 of 2 used");
    expect(host.textContent).not.toContain("aaaaaaaaaa"); // the list is folded until asked for
    await click("Create beta link");
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(`https://beatgaler.com/beta/${CODE}`);
    expect(host.textContent).toContain(`Copied beatgaler.com/beta/${CODE}`);
    await click("Show");
    const rows = [...host.querySelectorAll(".bg-row")].map((row) => row.textContent);
    expect(rows.slice(1)).toEqual([expect.stringMatching(new RegExp(`^beatgaler.com/beta/${CODE}Not used`)), "beatgaler.com/beta/aaaaaaaaaaUsed by @goat", expect.stringMatching(/^beatgaler.com\/beta\/bbbbbbbbbbNot used/)]);
  });

  it("a failure says so and adds nothing", async () => {
    api.links.mockResolvedValue([]);
    api.create.mockRejectedValue(new Error("offline"));
    await act(async () => { root.render(<BetaLinks />); await Promise.resolve(); await Promise.resolve(); });
    expect(button("Show")).toBeUndefined();
    await click("Create beta link");
    expect(host.textContent).toContain("The link could not be created.");
  });
});

describe("«Beta» beside BeatGaler's name", () => {
  it("the Landing header shows the name with a small Beta label, and the link keeps its accessible name", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    act(() => root.render(<LandingPage behind />));
    const brand = host.querySelector(".lab-landing-header a")!;
    expect(brand.getAttribute("aria-label")).toBe("BeatGaler home");
    expect(brand.querySelector(".bg-beta")?.textContent).toBe("Beta");
    expect(brand.textContent).toBe("beat galerBeta");
    expect(host.querySelectorAll(".bg-beta").length).toBe(1);
  });
});

describe("the Gallery of someone who came through a beta link", () => {
  let h: EditHarness | undefined;
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
  afterEach(async () => { vi.restoreAllMocks(); await h?.teardown(); h = undefined; vi.useRealTimers(); });
  const producer = { effective_plan_id: "paid_entry", entitlements: { upload_project: true }, quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000 } };

  it("redeems the link before reading the plan, once, and says so", async () => {
    open(`/beta/${CODE}`);
    api.claim.mockResolvedValue({ result: "ok", until: UNTIL });
    api.plan.mockResolvedValue(producer);
    h = await mountEditHarness();
    await h.flush();
    expect(api.order.slice(0, 2)).toEqual(["claim", "plan"]);
    expect(api.claim).toHaveBeenCalledTimes(1);
    expect(api.claim).toHaveBeenCalledWith(CODE);
    expect(h.scope().notice).toEqual(betaClaimNotice({ result: "ok", until: UNTIL }));
    expect(h.scope().settings.plans.current).toEqual(producer);
  });

  it.each([["invalid", "This beta link was already used or isn't valid."], ["ended", "The beta has ended."]] as const)("a link that is %s says so and the Gallery goes on", async (result, text) => {
    open(`/beta/${CODE}`);
    api.claim.mockResolvedValue({ result, until: UNTIL });
    api.plan.mockResolvedValue({ effective_plan_id: "free", entitlements: { upload_project: false }, quotas: { max_beats: 25, max_project_zip_bytes: 0 } });
    h = await mountEditHarness();
    await h.flush();
    expect(h.scope().notice).toEqual({ tone: "info", text });
    expect(h.scope().settings.plans.current?.effective_plan_id).toBe("free");
  });

  it("a beta tester on Studio, with no higher plan to go to, is still told that the beta ends", async () => {
    vi.setSystemTime(at("2027-03-20T12:00:00Z")); installDomPolyfills();
    api.plan.mockResolvedValue(plan({ quotas: { max_beats: null, max_project_zip_bytes: 1_900_000_000 } as Plan["quotas"] }));
    h = await mountEditHarness({}, (props) => <CatalogAppShell {...props} />);
    await h.flush();
    expect(document.querySelector(".bgl-near-limit")?.textContent).toContain("Your beta ends Mar 31 — then 70% off your first year, billed yearly");
  });

  it("without a link nothing is redeemed and nothing is said", async () => {
    api.plan.mockResolvedValue(producer);
    h = await mountEditHarness();
    await h.flush();
    expect(api.claim).not.toHaveBeenCalled();
    expect(h.scope().notice).toBeNull();
    expect(h.scope().settings.plans.current).toEqual(producer);
  });
});
