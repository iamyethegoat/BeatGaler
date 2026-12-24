// Ola 7: the producer's side of /store/v1 (docs/plans/tienda/CONTRATO.md). With the store off every route answers 404 and nothing of
// this shows.
import { createStoreRequest, type StoreAccountOptions } from "../accountRequest";
import type { FileClass, LicenseTier } from "../licenses";
import { COUNTRY_CLOSED } from "../countries";
import { storeRefusal } from "../storeClient";

export type SellerState = "ONBOARDING" | "RESTRICTED" | "READY" | "SIGNATURE_REQUIRED" | "COUNTRY_NOT_AVAILABLE" | "DISCONNECTED" | "CLOSED";
/** Selling to the European Union and the United Kingdom, paid through Whop. `null`: not on offer. */
export type EuropeState = "NONE" | "ACTION" | "CHECKING" | "READY";
export interface Seller {
  state: SellerState; europe: EuropeState | null; country: string; legalName: string; chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean;
  signedAt: string | null; signedTermsVersion: string | null;
}
export interface SellerStatus {
  seller: Seller | null; feeBps: number; currency: string; paymentsConfigured: boolean; /** ISO codes where producers can sell. */ sellerCountries: string[];
  sellerTerms: { version: string; sha256: string };
}
export interface BeatListing {
  listing: {
    beatId: string; public: boolean; soldExclusive: boolean; /** It has samples that are not cleared. */ samples: boolean;
    tiers: { tier: LicenseTier; priceMinor: number; includeProject: boolean; /** What the buyer gets. */ files: FileClass[]; /** What the beat needs to be sold with this license. */ missing: FileClass[]; available: boolean }[];
  };
  sellerState: SellerState | "NONE";
}
export type ListingTiers = Partial<Record<LicenseTier, { priceMinor: number }>>;
/** `samples`: whether it contains uncleared samples; absent = as it was. */
export interface SaleOptions { includeProject?: boolean; samples?: boolean }
export interface Sale {
  orderId: string; status: "PAID" | "DISPUTED" | "REFUNDED" | "REVOKED" | string; beatId: string; beatName: string; tier: string;
  amountMinor: number; currency: string; buyerName: string; paidAt: string;
}

export function createSellerApi(options: StoreAccountOptions) {
  const request = createStoreRequest(options);
  const listingPath = (beatId: string) => `/beats/${encodeURIComponent(beatId)}/listing`;
  return Object.freeze({
    status: () => request<SellerStatus>("GET", "/seller"),
    /** Reads the accounts again in Stripe and Whop (on the way back from them). */
    refresh: () => request<SellerStatus>("POST", "/seller/refresh"),
    /** The producer's signature of the store terms, and the address where Stripe goes on: none if the account can already be paid. Can be repeated. */
    connect: (input: { country: string; legalName: string; termsVersion: string }) => request<{ url: string | null }>("POST", "/seller/onboarding", { ...input, accept: true }),
    /** Whop's own page: to be verified or, once ready, to withdraw the money. Can be repeated. */
    europe: () => request<{ url: string }>("POST", "/seller/europe"),
    listing: (beatId: string, signal?: AbortSignal) => request<BeatListing>("GET", listingPath(beatId), undefined, signal),
    /** Leaves exactly these licenses on sale; none takes the beat off sale. */
    sell: (beatId: string, tiers: ListingTiers, { includeProject = false, samples }: SaleOptions = {}) => request<BeatListing>("PUT", listingPath(beatId), { tiers, includeProject, samples }),
    sales: (signal?: AbortSignal) => request<{ sales: Sale[] }>("GET", "/seller/sales", undefined, signal).then((body) => body.sales),
  });
}
export type SellerApi = ReturnType<typeof createSellerApi>;

/** What the producer still has to do in Settings → Selling before anyone can buy; undefined when there is nothing. */
export interface SellerStep { title: string; note: string; action: string; /** «… to start selling». */ todo: string }
export function sellerStep(state: SellerState | "NONE"): SellerStep | undefined {
  if (state === "READY") return undefined;
  return state === "SIGNATURE_REQUIRED" ? { title: "New Store Terms", note: "Nobody can buy until you accept them", action: "Review", todo: "Accept the new Store Terms" }
    : { title: "Connect Stripe", note: "Nobody can buy until you do", action: "Connect", todo: "Connect Stripe" };
}

/** What went wrong, in the producer's words. */
export function sellerErrorText(error: unknown): string {
  const { code, detail: { reason, provider } } = storeRefusal(error);
  if (reason === "LEGAL_NAME") return "Write your full legal name.";
  if (reason === "COUNTRY") return "Choose your country.";
  if (reason === "PRICE") return "Prices go from $1 to $10,000.";
  const text = ({
    COUNTRY_NOT_AVAILABLE: provider ? "Stripe doesn't open seller accounts in that country yet. You can choose another." : COUNTRY_CLOSED,
    PROFILE_REQUIRED: "Create your public profile first. That's where your beats are sold.",
    TERMS_CHANGED: "The Store Terms changed. Read them and try again.",
    BEAT_NOT_PUBLIC: "Only public beats can be for sale.",
    STORE_PAYMENTS_UNAVAILABLE: "Payments aren't available right now. Try again later.",
    EMAIL_REQUIRED: "Add an email to your account first, in Settings.",
    PAYMENT_PROVIDER_UNAVAILABLE: "The payment service didn't answer. Try again in a moment.",
    RATE_LIMITED: "Too many tries. Wait a moment.",
  } as Record<string, string>)[code];
  if (text) return text;
  return "Something went wrong. Try again.";
}
