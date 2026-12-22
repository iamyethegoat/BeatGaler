import type { BeatGalerAccount, BeatGalerBillingInterval, BeatGalerPlanDefinition, BeatGalerPlanId, BeatGalerPlanPrice } from "../auth/webSession";

export type CurrentPlan = NonNullable<BeatGalerAccount["plan"]>;

function planName(id: BeatGalerPlanId, catalog: BeatGalerPlanDefinition[]): string {
  return catalog.find(plan => plan.id === id)?.label || id.replace(/_/g, " ");
}

/** Hay un plan por encima del actual (la barra de arriba ofrece «Upgrade»). Sin plan conocido no se ofrece. */
export function canUpgrade(plan: CurrentPlan | null): boolean {
  return plan !== null && plan.effective_plan_id !== "highest_paid";
}

export function planStatus(plan: CurrentPlan, catalog: BeatGalerPlanDefinition[]): string[] {
  const access = plan.access;
  if (!access) return plan.effective_until ? [`Access through ${date(plan.effective_until)}`] : [];
  const billing = access.billing;
  const lines: string[] = [];
  if (access.commercialAccessState === "grace" && access.commercialAccessPlanId === plan.effective_plan_id) {
    lines.push("Payment issue");
    if (billing.graceUntil) lines.push(`Your ${plan.label} access remains active during the grace period until ${date(billing.graceUntil)}.`);
  } else if (billing.cancelAtPeriodEnd && access.commercialAccessPlanId === plan.effective_plan_id && billing.paidThrough) {
    lines.push(`Canceled — access remains until ${date(billing.paidThrough)}`);
  } else if (plan.effective_plan_id !== "free" && plan.effective_until) {
    lines.push(`Access through ${date(plan.effective_until)}`);
  }
  const paid = plan.effective_plan_id !== "free" && access.commercialAccessPlanId === plan.effective_plan_id;
  if (paid && billing.interval === "year") lines.push("Billed yearly");
  const nextInterval = billing.nextInterval && billing.interval && billing.nextInterval !== billing.interval ? billing.nextInterval : null;
  if (paid && billing.nextPlanId && (billing.nextPlanId !== plan.effective_plan_id || nextInterval)) {
    const name = billing.nextPlanId !== plan.effective_plan_id ? planName(billing.nextPlanId, catalog) : null;
    const per = nextInterval && (nextInterval === "year" ? "yearly billing" : "monthly billing");
    lines.push(`Scheduled: ${[name, per].filter(Boolean).join(", ")}`);
    lines.push(billing.nextPlanEffectiveAt ? `Effective ${date(billing.nextPlanEffectiveAt)}` : "Effective next billing period");
  }
  return lines;
}

function date(value: number): string { return new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }); }

export function planFeatures(plan: BeatGalerPlanDefinition): string[] {
  const features = [
    plan.quotas.max_beats === null ? "Unlimited beats" : `Up to ${plan.quotas.max_beats} beats`,
    plan.entitlements.upload_project && plan.quotas.max_project_zip_bytes != null
      ? `PROJECT uploads up to ${formatProjectBytes(plan.quotas.max_project_zip_bytes)}`
      : "New PROJECT uploads unavailable",
  ];
  if (plan.entitlements.early_access) features.push("Early Access included");
  return features;
}

function formatProjectBytes(bytes: number): string {
  return `${(bytes / 1_000_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 })} GB`;
}

/** The plan's price for one interval. Pages of a Galer Cloud without `prices` have only the monthly `price`. */
export function planOffer(plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval = "month"): BeatGalerPlanPrice | null {
  const prices = plan.prices ?? (plan.price?.interval ? [plan.price] : []);
  return prices.find(price => price.interval === interval) ?? null;
}

/** Some paid plan can be bought by the year: the plans screen then offers Monthly / Yearly. */
export const yearlyAvailable = (catalog: readonly BeatGalerPlanDefinition[]): boolean => catalog.some(plan => planOffer(plan, "year") !== null);

/** A discounted price as the card shows it: the full price struck through and the saving in whole percent, rounded down so
 *  it never says more than the real one (Polar's payment page shows the same discount). Null without a discount. */
export function planDiscount(plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval): { before: string; percent: number; firstYear: boolean } | null {
  const price = planOffer(plan, interval);
  const list = price?.list_amount_minor;
  if (!price || price.currency !== "usd" || !list || list <= price.amount_minor) return null;
  const percent = Math.floor((list - price.amount_minor) * 100 / list);
  // A yearly price is shown per month like the price itself, so the struck price compares with it; rounded down so it never overstates the saving.
  const before = interval === "year" ? Math.floor(list / 12) : list;
  return percent > 0 ? { before: `USD ${(before / 100).toFixed(2)}`, percent, firstYear: price.discount_first_year === true } : null;
}

const PER: Record<BeatGalerBillingInterval, string> = { month: "/ month", year: "/ year" };

export function planPrice(plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval = "month"): string | null {
  if (plan.price?.currency === "usd" && plan.price.amount_minor === 0 && !plan.price.interval) return "$0";
  const price = planOffer(plan, interval);
  if (!price || price.currency !== "usd") return null;
  return `USD ${(price.amount_minor / 100).toFixed(2)} ${PER[interval]}`;
}

/** The same price in pieces, for the plan card: "USD" · "6.99" · "/ month". A yearly price shows per month (the year ÷ 12, rounded up to the
 *  cent so the month is never shown cheaper than it is) and `billed` says what is really charged each year. */
export function planPriceParts(plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval = "month"): { currency: string; amount: string; per: string; billed?: string } | null {
  const price = planPrice(plan, interval);
  if (!price) return null;
  if (interval === "year") {
    const cents = planOffer(plan, "year")!.amount_minor;
    return { currency: "USD", amount: (Math.ceil(cents / 12) / 100).toFixed(2), per: PER.month, billed: `Billed USD ${(cents / 100).toFixed(2)} yearly` };
  }
  const parts = /^(USD) (\S+) (\/ (?:month|year))$/.exec(price);
  return parts ? { currency: parts[1], amount: parts[2], per: parts[3] } : { currency: "", amount: price, per: "" };
}

/** The line under a plan's name on its card (approved design). A plan without a line shows none. */
const PLAN_LINES: Partial<Record<BeatGalerPlanId, string>> = {
  paid_entry: "For the beats you actually finish.",
  highest_paid: "Everything, without counting.",
};
export const planLine = (plan: BeatGalerPlanDefinition): string | null => PLAN_LINES[plan.id] ?? null;
/** The plan the design lights up: the highest one. */
export const planIsBest = (plan: BeatGalerPlanDefinition): boolean => plan.id === "highest_paid";
