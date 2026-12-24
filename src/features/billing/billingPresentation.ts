import { betaDate } from "./betaLink";
import type { BeatGalerAccount, BeatGalerBillingInterval, BeatGalerPlanDefinition, BeatGalerPlanId, BeatGalerPlanPrice } from "../auth/webSession";

export type CurrentPlan = NonNullable<BeatGalerAccount["plan"]>;

function planName(id: BeatGalerPlanId, catalog: BeatGalerPlanDefinition[]): string {
  return catalog.find(plan => plan.id === id)?.label || id.replace(/_/g, " ");
}

/** Hay un plan por encima del actual (la barra de arriba ofrece «Upgrade»). Sin plan conocido no se ofrece. */
export function canUpgrade(plan: CurrentPlan | null): boolean {
  return plan !== null && plan.effective_plan_id !== "highest_paid";
}

/** Where a beta tester who does not pay yet is in the beta's calendar: its last two weeks ("ending"), the days the beta
 *  discount can be used ("discount"), or neither. Null for anyone else. */
export function betaPhase(plan: Pick<CurrentPlan, "beta" | "base_plan_id"> | null, now: number): "ending" | "discount" | null {
  const beta = plan?.beta;
  if (!beta || plan.base_plan_id !== "free") return null;
  if (now >= beta.notice_from && now <= beta.ends_at) return "ending";
  return now >= beta.discount_from && now < beta.discount_until ? "discount" : null;
}

/** The catalog a person is shown: inside the discount window, a beta tester gets the beta price of each offer that has one,
 *  against its full price, as a discount that ends with the window. Galer Cloud charges the same (and only them). */
export function betaCatalog(catalog: BeatGalerPlanDefinition[], plan: CurrentPlan | null, now: number): BeatGalerPlanDefinition[] {
  if (betaPhase(plan, now) !== "discount" || !catalog.some(item => (item.prices ?? [item.price]).some(price => price?.beta_amount_minor))) return catalog;
  const until = plan!.beta!.discount_until;
  const shown = (price: BeatGalerPlanPrice): BeatGalerPlanPrice => price.beta_amount_minor
    ? { ...price, amount_minor: price.beta_amount_minor, list_amount_minor: price.list_amount_minor ?? price.amount_minor, discount_first_year: true, discount_until: until } : price;
  return catalog.map(item => ({ ...item, ...(item.price ? { price: shown(item.price) } : {}), ...(item.prices ? { prices: item.prices.map(shown) } : {}) }));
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
  } else if (plan.access_source === "beta_tester" && plan.effective_until) {
    lines.push(`Beta tester · ${plan.label} free until ${betaDate(plan.effective_until)}`);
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

/** What the plan includes, a line each, with the limits Galer Cloud sent. One that did not come has no line. */
export function planFeatures({ entitlements, quotas }: BeatGalerPlanDefinition): string[] {
  const upTo = (limit: number | null | undefined, one: string, all: string) => limit === undefined ? null : limit === null ? all : one;
  return [
    upTo(quotas.max_beats, `Up to ${quotas.max_beats} beats`, "Unlimited beats"),
    entitlements.upload_project && quotas.max_project_zip_bytes != null ? `Projects up to ${formatProjectBytes(quotas.max_project_zip_bytes)}` : null,
    upTo(quotas.max_quick_packs, `${quotas.max_quick_packs} Quick Packs`, "Unlimited Quick Packs"),
    upTo(quotas.youtube_uploads_per_month, `${quotas.youtube_uploads_per_month} YouTube videos a month`, "Unlimited YouTube videos"),
    entitlements.early_access ? "Early access to new features" : null,
  ].filter((line) => line !== null);
}

function formatProjectBytes(bytes: number): string {
  return `${(bytes / 1_000_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 })} GB`;
}

/** The plan's price for one interval. Pages of a Galer Cloud without `prices` have only the monthly `price`. */
export function planOffer(plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval = "month"): BeatGalerPlanPrice | null {
  const prices = plan.prices ?? (plan.price?.interval ? [plan.price] : []);
  return prices.find(price => price.interval === interval) ?? null;
}

/** Why a checkout did not open, and what to do about it. `error` is Galer Cloud's answer. */
export function checkoutProblem(error: unknown, catalog: BeatGalerPlanDefinition[]): string {
  const { code, offerId, expiresAt } = (error ?? {}) as { code?: unknown; offerId?: unknown; expiresAt?: unknown };
  switch (code) {
    case "BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED": return "Use Subscriber management to change your plan.";
    case "BILLING_OFFER_PRICE_CHANGED": return "The price just changed. Check the new price and try again.";
    case "BILLING_CHECKOUT_UNVERIFIED": return "We couldn't check your earlier checkout. Please try again in a minute.";
    // Its link never reached anyone, so it cannot have been paid; the server lets go of it after a day.
    case "BILLING_CHECKOUT_AMBIGUOUS": return "Your last checkout didn't open, and you weren't charged. Please try again tomorrow.";
    // Another plan's checkout can still be paid: it is finished, or it expires on its own.
    case "BILLING_CHECKOUT_UNRESOLVED_EXISTS": {
      const interval = (["month", "year"] as const).find(each => catalog.some(plan => planOffer(plan, each)?.offer_id === offerId));
      const plan = interval && catalog.find(item => planOffer(item, interval)?.offer_id === offerId);
      const until = typeof expiresAt === "string" ? new Date(expiresAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "tomorrow";
      return `You already started a checkout${plan ? ` for ${plan.label}${interval === "year" ? " (yearly)" : ""}` : ""}. Finish that one, or wait until ${until} to choose another plan.`;
    }
    default: return "Checkout could not be opened. Please try again later.";
  }
}

/** Some paid plan can be bought by the year: the plans screen then offers Monthly / Yearly. */
export const yearlyAvailable = (catalog: readonly BeatGalerPlanDefinition[]): boolean => catalog.some(plan => planOffer(plan, "year") !== null);

/** A discounted price as the card shows it: the full price struck through and the saving in dollars, exact to the cent (Polar's
 *  payment page charges the same). `saving` is per charge: a year for a yearly price, a month for a monthly one. Null without a discount. */
export function planDiscount(plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval): { before: string; saving: string; firstYear: boolean; /** Its last day, when it has one: «Apr 14». */ ends?: string } | null {
  const price = planOffer(plan, interval);
  const list = price?.list_amount_minor;
  if (!price || price.currency !== "usd" || !list || list <= price.amount_minor) return null;
  // A yearly price is shown per month like the price itself, so the struck price compares with it; rounded down so it never overstates the saving.
  const before = interval === "year" ? Math.floor(list / 12) : list;
  return { before: `USD ${(before / 100).toFixed(2)}`, saving: `USD ${((list - price.amount_minor) / 100).toFixed(2)}`, firstYear: price.discount_first_year === true,
    ...(price.discount_until ? { ends: betaDate(price.discount_until - 1, false) } : {}) };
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
