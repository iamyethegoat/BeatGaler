import { describe, expect, it } from "vitest";
import { canUpgrade, planFeatures, planOffer, planPrice, planDiscount, planPriceParts, planStatus, yearlyAvailable } from "../../src/features/billing/billingPresentation";
import type { BeatGalerAccount, BeatGalerPlanDefinition } from "../../src/features/auth/accountTypes";

const catalog: BeatGalerPlanDefinition[] = [
  { id: "free", label: "Free", price: { amount_minor: 0, currency: "usd", interval: null, offer_id: null }, entitlements: { upload_project: false, early_access: false }, quotas: { max_beats: 20, max_project_zip_bytes: 0, max_quick_packs: 3, youtube_uploads_per_month: 31 } },
  { id: "paid_entry", label: "Producer", price: { amount_minor: 699, currency: "usd", interval: "month", offer_id: "entry" }, entitlements: { upload_project: true, early_access: false }, quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000, max_quick_packs: 20, youtube_uploads_per_month: 60 } },
  { id: "highest_paid", label: "Studio", price: { amount_minor: 1199, currency: "usd", interval: "month", offer_id: "highest" }, entitlements: { upload_project: true, early_access: true }, quotas: { max_beats: null, max_project_zip_bytes: 1_900_000_000, max_quick_packs: 50, youtube_uploads_per_month: null } },
];

type Plan = NonNullable<BeatGalerAccount["plan"]>;
const until = Date.UTC(2026, 9, 31);
function current(id: Plan["effective_plan_id"], overrides: Record<string, unknown> = {}): Plan {
  const definition = catalog.find(item => item.id === id)!;
  return {
    base_plan_id: id, effective_plan_id: id, label: definition.label, effective_until: id === "free" ? null : until,
    entitlements: { ...definition.entitlements, bulk_youtube_upload: "none" },
    quotas: { ...definition.quotas, youtube_uploads_per_day: null, youtube_uploads_per_month: null },
    access: {
      commercialPlanId: id, commercialAccessPlanId: id === "free" ? null : id,
      commercialAccessState: id === "free" ? "none" : "paid", effectivePlanId: id,
      capabilities: definition.entitlements, quotas: definition.quotas, accessSources: [], nextRecalculationAt: null,
      billing: { paidThrough: until, graceUntil: null, cancelAtPeriodEnd: false, nextPlanId: null, nextPlanEffectiveAt: null },
    }, ...overrides,
  };
}

describe("server-backed billing presentation", () => {
  it("offers an upgrade below the top plan and never before the plan is known", () => {
    expect([current("free"), current("paid_entry"), current("highest_paid"), null].map(canUpgrade)).toEqual([true, true, false, false]);
  });

  it("renders Free, Entry and Highest limits, prices and Early Access from the catalog", () => {
    expect(catalog.map(plan => planPrice(plan))).toEqual(["$0", "USD 6.99 / month", "USD 11.99 / month"]);
    expect(planFeatures(catalog[0])).toEqual(["Up to 20 beats", "3 Quick Packs", "31 YouTube videos a month"]);
    expect(planFeatures(catalog[1])).toEqual(["Up to 100 beats", "Projects up to 1 GB", "20 Quick Packs", "60 YouTube videos a month"]);
    expect(planFeatures(catalog[2])).toEqual(["Unlimited beats", "Projects up to 1.9 GB", "50 Quick Packs", "Unlimited YouTube videos", "Early access to new features"]);
    // A limit Galer Cloud does not send is not announced.
    expect(planFeatures({ ...catalog[1], quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000 } })).toEqual(["Up to 100 beats", "Projects up to 1 GB"]);
    expect(planPrice({ ...catalog[1], price: undefined })).toBeNull();
    expect(catalog.map(plan => plan.id)).toEqual(["free", "paid_entry", "highest_paid"]);
  });

  it("keeps the current plan during cancellation, grace and a pending upgrade", () => {
    const entry = current("paid_entry");
    expect(planStatus(entry, catalog)).toEqual([expect.stringContaining("Access through")]);
    const canceled = current("paid_entry", { access: { ...entry.access!, billing: { ...entry.access!.billing, cancelAtPeriodEnd: true } } });
    expect(canceled.effective_plan_id).toBe("paid_entry");
    expect(planStatus(canceled, catalog)[0]).toContain("Canceled — access remains until");
    const grace = current("paid_entry", { access: { ...entry.access!, commercialAccessState: "grace", billing: { ...entry.access!.billing, graceUntil: until } } });
    expect(planStatus(grace, catalog)).toEqual(["Payment issue", expect.stringContaining("Producer access remains active during the grace period")]);
    const pending = current("paid_entry", { access: { ...entry.access!, billing: { ...entry.access!.billing, nextPlanId: "highest_paid", nextPlanEffectiveAt: until } } });
    expect(pending.effective_plan_id).toBe("paid_entry");
    expect(planStatus(pending, catalog)).toContain("Scheduled: Studio");
    expect(planStatus(current("free"), catalog)).toEqual([]);
  });

  it("reads yearly prices next to the monthly ones, and only the monthly one from an older Galer Cloud", () => {
    const yearly = catalog.map(plan => plan.price?.offer_id ? { ...plan, prices: [plan.price, { amount_minor: plan.price.amount_minor * 10, currency: "usd", interval: "year" as const, offer_id: `${plan.price.offer_id}_year` }] } : plan);
    expect(yearlyAvailable(catalog)).toBe(false);
    expect(yearlyAvailable(yearly)).toBe(true);
    expect(planOffer(catalog[1], "month")?.offer_id).toBe("entry");
    expect(planOffer(catalog[1], "year")).toBeNull();
    expect(planOffer(yearly[2], "year")?.offer_id).toBe("highest_year");
    expect(yearly.map(plan => planPrice(plan, "year"))).toEqual(["$0", "USD 69.90 / year", "USD 119.90 / year"]);
    expect(planPriceParts(yearly[1], "year")).toEqual({ currency: "USD", amount: "5.83", per: "/ month", billed: "Billed USD 69.90 yearly" });
    // Without a Polar discount there is nothing struck through.
    expect(yearly.map(plan => planDiscount(plan, "year"))).toEqual([null, null, null]);
    // A Polar discount: its full price struck through and the saving in dollars (83.88 → 49 saves 34.88 a year); per month the struck price is 83.88 ÷ 12.
    const discounted = { ...catalog[1], prices: [catalog[1].price!, { amount_minor: 4900, list_amount_minor: 8388, discount_first_year: true, currency: "usd", interval: "year" as const, offer_id: "y" }] };
    expect(planDiscount(discounted, "year")).toEqual({ before: "USD 6.99", saving: "USD 34.88", firstYear: true });
    expect(planDiscount(discounted, "month")).toBeNull();
    expect(planDiscount({ ...discounted, prices: [{ ...discounted.prices[1], list_amount_minor: 4900 }] }, "year")).toBeNull();
  });

  it("says when the plan is billed yearly and when the billing interval changes", () => {
    const entry = current("paid_entry");
    const yearly = current("paid_entry", { access: { ...entry.access!, billing: { ...entry.access!.billing, interval: "year" } } });
    expect(planStatus(yearly, catalog)).toContain("Billed yearly");
    const toMonthly = current("paid_entry", { access: { ...entry.access!, billing: { ...entry.access!.billing, interval: "year", nextPlanId: "paid_entry", nextInterval: "month", nextPlanEffectiveAt: until } } });
    expect(planStatus(toMonthly, catalog)).toContain("Scheduled: monthly billing");
    const toStudioYearly = current("paid_entry", { access: { ...entry.access!, billing: { ...entry.access!.billing, interval: "month", nextPlanId: "highest_paid", nextInterval: "year", nextPlanEffectiveAt: until } } });
    expect(planStatus(toStudioYearly, catalog)).toContain("Scheduled: Studio, yearly billing");
    expect(planStatus(current("free", { access: { ...current("free").access!, billing: { ...entry.access!.billing, interval: "year" } } }), catalog)).not.toContain("Billed yearly");
  });
});
