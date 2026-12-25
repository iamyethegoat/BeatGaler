// The producer's side of /store/v1 as the contract tells it (docs/plans/tienda/CONTRATO.md), in memory: for the component tests and the
// visual fixture. `beats` says which files and visibility each beat has; the rest of the catalog is another double's.
import { LICENSES, missingFiles, type FileClass, type LicenseTier } from "../../src/features/store/licenses";
import type { Sale, Seller, SellerState } from "../../src/features/store/seller/sellerApi";

const SUGGESTED: Record<LicenseTier, number> = { BASIC: 2900, PREMIUM: 4900, TRACKOUT: 9900, UNLIMITED: 19900, EXCLUSIVE: 49900 };
export interface FakeStoreBeat { public: boolean; classes: FileClass[]; soldExclusive?: boolean }
export const sellerOf = (state: SellerState, change: Partial<Seller> = {}): Seller => ({ provider: "STRIPE", state, country: "MX", legalName: "Alex Rivera", chargesEnabled: state === "READY" || state === "SIGNATURE_REQUIRED", payoutsEnabled: state === "READY",
  detailsSubmitted: state === "READY" || state === "RESTRICTED", signedAt: "2026-12-24T00:00:00.000Z", signedTermsVersion: state === "SIGNATURE_REQUIRED" ? "v1" : "v2", ...change });

export function storeServer({ seller = null, beats, sales = [], countries = ["MX", "US", "ES", "IT", "GB"], payments = true, paypal = [], trip: left = null, paypalRefuses, paypalSilent = 0, afterStripe = "READY", stripeRefuses = [], stripeUrl = "https://connect.stripe.com/setup/s/test" }: {
  seller?: Seller | null; beats: (beatId: string) => FakeStoreBeat | null; sales?: Sale[]; countries?: string[]; /** Of those, the ones paid by PayPal. */ paypal?: string[]; /** Who left for PayPal and has not come back. */ trip?: Partial<Seller> | null; /** Why PayPal's account won't do. */ paypalRefuses?: string; /** Times PayPal doesn't answer first. */ paypalSilent?: number; payments?: boolean;
  /** What the account is once read again in Stripe. */ afterStripe?: SellerState; /** Countries open here where Stripe itself opens no account. */ stripeRefuses?: string[]; /** Where the producer goes on. */ stripeUrl?: string;
}) {
  const listings = new Map<string, { tiers: Partial<Record<LicenseTier, number>>; includeProject: boolean }>();
  const samples = new Map<string, boolean>();
  const calls: { method: string; path: string; body: Record<string, unknown> | null; headers: Headers }[] = [];
  const state = { seller };
  let trip = left;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const refuse = (status: number, code: string, detail = {}) => json(status, { error: code, code, detail });
  const status = () => ({ seller: state.seller, feeBps: 0, currency: "usd", paymentsConfigured: payments, sellerCountries: countries, paypalCountries: paypal, sellerTerms: { version: "v2", sha256: "f".repeat(64) } });
  const listing = (beatId: string) => {
    const beat = beats(beatId)!, saved = listings.get(beatId), sold = Boolean(beat.soldExclusive);
    return { listing: { beatId, public: beat.public, soldExclusive: sold, samples: samples.get(beatId) ?? false, tiers: LICENSES.filter(({ tier }) => saved?.tiers[tier]).map((license) => {
      const { tier, needs, extras } = license, missing = missingFiles(license, beat.classes);
      return { tier, priceMinor: saved!.tiers[tier]!, includeProject: tier === "EXCLUSIVE" && saved!.includeProject, files: [...needs, ...extras.filter((file) => beat.classes.includes(file))], missing, available: !missing.length && !sold && beat.public && state.seller?.state === "READY" };
    }) }, sellerState: state.seller?.state ?? "NONE", suggested: SUGGESTED };
  };
  /** null: not a route of the store. */
  function answer(url: string, init?: RequestInit): Response | null {
    const at = url.indexOf("/store/v1/");
    if (at < 0) return null;
    const path = url.slice(at + "/store/v1".length);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ method, path, body, headers: new Headers(init?.headers) });
    if (path === "/seller") return json(200, status());
    if (path === "/seller/sales") return json(200, { sales });
    if (path === "/seller/refresh") { if (state.seller) state.seller = { ...sellerOf(afterStripe), country: state.seller.country, legalName: state.seller.legalName }; return json(200, status()); }
    if (path === "/seller/onboarding") {
      if (body?.accept !== true) return refuse(400, "INPUT_INVALID", { reason: "ACCEPT_REQUIRED" });
      if (!state.seller && paypal.includes(String(body.country))) {
        trip = { country: String(body.country), legalName: String(body.legalName) };
        return json(200, { url: "https://www.paypal.com/checkoutnow?token=ORDER1" });
      }
      if (stripeRefuses.includes(String(body.country))) return refuse(409, "COUNTRY_NOT_AVAILABLE", { role: "SELLER", provider: true });
      if (state.seller?.chargesEnabled) { state.seller = sellerOf("READY", { country: state.seller.country, legalName: String(body.legalName) }); return json(200, { url: null }); }
      state.seller = sellerOf("ONBOARDING", { country: String(body.country), legalName: String(body.legalName) });
      return json(200, { url: stripeUrl });
    }
    if (path === "/seller/paypal") {
      if (!trip) return refuse(409, "PAYPAL_CONNECT_EXPIRED");
      if (paypalSilent-- > 0) return refuse(502, "PAYMENT_PROVIDER_UNAVAILABLE");
      if (paypalRefuses) return refuse(409, "PAYPAL_NOT_CONNECTED", { reason: paypalRefuses });
      state.seller = sellerOf("READY", { ...trip, provider: "PAYPAL" }); trip = null;
      return json(200, status());
    }
    const beatId = decodeURIComponent(/^\/beats\/([^/]+)\/listing$/.exec(path)?.[1] ?? "");
    if (!beatId || !beats(beatId)) return refuse(404, "NOT_FOUND");
    if (method === "PUT") {
      const tiers = Object.entries(body?.tiers as Record<string, { priceMinor?: number }>).map(([tier, value]) => [tier, value.priceMinor ?? SUGGESTED[tier as LicenseTier]]);
      if (tiers.length && !beats(beatId)!.public) return refuse(409, "BEAT_NOT_PUBLIC");
      listings.set(beatId, { tiers: Object.fromEntries(tiers), includeProject: body?.includeProject === true });
      if (typeof body?.samples === "boolean") samples.set(beatId, body.samples);
    }
    return json(200, listing(beatId));
  }
  const fetchOver = (next: typeof fetch) => (async (input: RequestInfo | URL, init?: RequestInit) => answer(input instanceof Request ? input.url : String(input), init) ?? next(input, init)) as typeof fetch;
  return { fetchOver, calls, listings, state, sold: sales };
}
