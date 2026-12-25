// Ola 7: the producer's side of /store/v1 (docs/plans/tienda/CONTRATO.md). With the store off every route answers 404 and nothing of
// this shows.
import { createStoreRequest, type StoreAccountOptions } from "../accountRequest";
import type { FileClass, LicenseTier } from "../licenses";
import { COUNTRY_CLOSED, guessCountry } from "../countries";
import { storeRefusal } from "../storeClient";

export type SellerState = "ONBOARDING" | "RESTRICTED" | "READY" | "SIGNATURE_REQUIRED" | "COUNTRY_NOT_AVAILABLE" | "DISCONNECTED" | "CLOSED";
/** Who pays the producer: one, by their country. */
export type Provider = "Stripe" | "PayPal";
export interface Seller {
  provider: "STRIPE" | "PAYPAL"; state: SellerState; country: string; legalName: string; chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean;
  signedAt: string | null; signedTermsVersion: string | null;
}
export interface SellerStatus {
  seller: Seller | null; feeBps: number; currency: string; paymentsConfigured: boolean; /** ISO codes where producers can sell. */ sellerCountries: string[]; /** Of those, the ones paid by PayPal; the rest, by Stripe. */ paypalCountries: string[];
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
  amountMinor: number; currency: string; buyerName: string; paidAt: string; /** The seller still has to return it, in PayPal. */ refundDue?: true;
}

export function createSellerApi(options: StoreAccountOptions) {
  const request = createStoreRequest(options);
  const listingPath = (beatId: string) => `/beats/${encodeURIComponent(beatId)}/listing`;
  return Object.freeze({
    status: () => request<SellerStatus>("GET", "/seller"),
    /** Reads the account again in Stripe (on the way back from it). */
    refresh: () => request<SellerStatus>("POST", "/seller/refresh"),
    /** The producer's signature of the store terms, and the address where Stripe or PayPal goes on: none if the account can already be paid. Can be repeated. */
    connect: (input: { country: string; legalName: string; termsVersion: string }) => request<{ url: string | null }>("POST", "/seller/onboarding", { ...input, accept: true }),
    /** Back from PayPal: the server reads there which account approved. */
    finishPaypal: () => request<SellerStatus>("POST", "/seller/paypal"),
    listing: (beatId: string, signal?: AbortSignal) => request<BeatListing>("GET", listingPath(beatId), undefined, signal),
    /** Leaves exactly these licenses on sale; none takes the beat off sale. */
    sell: (beatId: string, tiers: ListingTiers, { includeProject = false, samples }: SaleOptions = {}) => request<BeatListing>("PUT", listingPath(beatId), { tiers, includeProject, samples }),
    sales: (signal?: AbortSignal) => request<{ sales: Sale[] }>("GET", "/seller/sales", undefined, signal).then((body) => body.sales),
  });
}
export type SellerApi = ReturnType<typeof createSellerApi>;

/** The country of this producer, or the one their browser suggests if it is open; "" when it is not known. */
export function countryOf({ seller, sellerCountries }: SellerStatus): string {
  const country = seller?.country ?? guessCountry(sellerCountries);
  return seller || sellerCountries.includes(country) ? country : "";
}
export const paidBy = (seller: Seller): Provider => (seller.provider === "PAYPAL" ? "PayPal" : "Stripe");
/** Who pays in that country; null while it is not known and there are two. */
export function providerOf({ seller, sellerCountries, paypalCountries }: SellerStatus, country: string): Provider | null {
  if (seller) return paidBy(seller);
  if (sellerCountries.includes(country)) return paypalCountries.includes(country) ? "PayPal" : "Stripe";
  return !paypalCountries.length ? "Stripe" : paypalCountries.length === sellerCountries.length ? "PayPal" : null;
}

/** What the producer still has to do in Settings → Selling before anyone can buy; undefined when there is nothing. */
export interface SellerStep { title: string; note: string; action: string; /** «… to start selling». */ todo: string }
export function sellerStep(state: SellerState | "NONE", provider: Provider | null): SellerStep | undefined {
  if (state === "READY") return undefined;
  const connect = provider ? `Connect ${provider}` : "Connect your payments";
  return state === "SIGNATURE_REQUIRED" ? { title: "New Store Terms", note: "Nobody can buy until you accept them", action: "Review", todo: "Accept the new Store Terms" }
    : { title: connect, note: "Nobody can buy until you do", action: "Connect", todo: connect };
}

/** What went wrong, in the producer's words. */
export function sellerErrorText(error: unknown, by: Provider | null = null): string {
  const { code, detail: { reason, provider } } = storeRefusal(error);
  if (reason === "LEGAL_NAME") return "Write your full legal name.";
  if (reason === "COUNTRY") return "Choose your country.";
  if (reason === "NOT_APPROVED") return "PayPal didn't get your approval. Try again.";
  if (reason === "NO_ACCOUNT") return "Use your own PayPal account, not a card.";
  if (reason === "NOT_VERIFIED") return "Verify your account in PayPal first, then connect it.";
  if (reason === "OTHER_COUNTRY") return "That PayPal is from another country. Use one from yours.";
  if (reason === "PRICE") return "Prices go from $1 to $10,000.";
  const text = ({
    COUNTRY_NOT_AVAILABLE: provider ? "Stripe doesn't open seller accounts in that country yet. You can choose another." : COUNTRY_CLOSED,
    PROFILE_REQUIRED: "Create your public profile first. That's where your beats are sold.",
    TERMS_CHANGED: "The Store Terms changed. Read them and try again.",
    BEAT_NOT_PUBLIC: "Only public beats can be for sale.",
    STORE_PAYMENTS_UNAVAILABLE: "Payments aren't available right now. Try again later.",
    PAYMENT_PROVIDER_UNAVAILABLE: `${by ?? "Your payment account"} didn't answer. Try again in a moment.`,
    PAYPAL_CONNECT_EXPIRED: "That took too long. Connect PayPal again.",
    ACCOUNT_IN_USE: "That PayPal already sells on BeatGaler. Use another one.",
    RATE_LIMITED: "Too many tries. Wait a moment.",
  } as Record<string, string>)[code];
  if (text) return text;
  return "Something went wrong. Try again.";
}
