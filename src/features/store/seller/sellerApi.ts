// Ola 7: the producer's side of /store/v1 (docs/plans/tienda/CONTRATO.md). With the store off every route answers 404 and nothing of
// this shows. Writes carry the session's CSRF, and the ones on a beat the library's era and epoch, like /catalog/v1.
import { CatalogApiError, catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "../../library/catalog/catalogHttp";
import type { FileClass, LicenseTier } from "./licenses";

export type SellerState = "ONBOARDING" | "RESTRICTED" | "READY" | "SIGNATURE_REQUIRED" | "COUNTRY_NOT_AVAILABLE" | "DISCONNECTED" | "CLOSED";
export interface Seller {
  state: SellerState; country: string; legalName: string; chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean;
  signedAt: string | null; signedTermsVersion: string | null;
}
export interface SellerStatus {
  seller: Seller | null; feeBps: number; currency: string; paymentsConfigured: boolean; /** ISO codes where producers can sell. */ sellerCountries: string[];
  sellerTerms: { version: string; sha256: string };
}
export interface BeatListing {
  listing: {
    beatId: string; public: boolean; soldExclusive: boolean;
    tiers: { tier: LicenseTier; priceMinor: number; includeProject: boolean; files: FileClass[]; /** What the beat lacks for this license. */ missing: FileClass[]; available: boolean }[];
  };
  sellerState: SellerState | "NONE";
}
export type ListingTiers = Partial<Record<LicenseTier, { priceMinor: number }>>;
export interface Sale {
  orderId: string; status: "PAID" | "DISPUTED" | "REFUNDED" | "REVOKED" | string; beatId: string; beatName: string; tier: string;
  amountMinor: number; currency: string; buyerName: string; paidAt: string;
}

export function createSellerApi(options: CatalogHttpOptions & { headers: () => { era: string; epoch: string } }) {
  const http = createCatalogHttp(options, 30_000);
  async function request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
      headers["Content-Type"] = "application/json";
      const { era, epoch } = options.headers();
      headers["X-Catalog-Era"] = era; headers["X-Catalog-Epoch"] = epoch;
    }
    const response = await http.send(method, `/store/v1${path}`, { headers, body: method === "GET" ? undefined : body ?? {}, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }
  const listingPath = (beatId: string) => `/beats/${encodeURIComponent(beatId)}/listing`;
  return Object.freeze({
    status: () => request<SellerStatus>("GET", "/seller"),
    /** Reads the account again in Stripe (on the way back from it). */
    refresh: () => request<SellerStatus>("POST", "/seller/refresh"),
    /** The producer's signature of the store terms, and the address where Stripe goes on. Can be repeated. */
    connect: (input: { country: string; legalName: string; termsVersion: string }) => request<{ url: string }>("POST", "/seller/onboarding", { ...input, accept: true }),
    listing: (beatId: string, signal?: AbortSignal) => request<BeatListing>("GET", listingPath(beatId), undefined, signal),
    /** Leaves exactly these licenses on sale; none takes the beat off sale. */
    sell: (beatId: string, tiers: ListingTiers, includeProject = false) => request<BeatListing>("PUT", listingPath(beatId), { tiers, includeProject }),
    sales: (signal?: AbortSignal) => request<{ sales: Sale[] }>("GET", "/seller/sales", undefined, signal).then((body) => body.sales),
  });
}
export type SellerApi = ReturnType<typeof createSellerApi>;

/** What went wrong, in the producer's words. */
export function sellerErrorText(error: unknown): string {
  if (error instanceof CatalogApiError) {
    const reason = error.detail.reason;
    if (reason === "LEGAL_NAME") return "Write your full legal name.";
    if (reason === "COUNTRY") return "Choose your country.";
    if (reason === "PRICE") return "Prices go from $1 to $10,000.";
    const text = ({
      COUNTRY_NOT_AVAILABLE: "The store isn't available in your country yet.",
      PROFILE_REQUIRED: "Create your public profile first. That's where your beats are sold.",
      TERMS_CHANGED: "The Store Terms changed. Read them and try again.",
      BEAT_NOT_PUBLIC: "Only public beats can be for sale.",
      STORE_PAYMENTS_UNAVAILABLE: "Payments aren't available right now. Try again later.",
      PAYMENT_PROVIDER_UNAVAILABLE: "Stripe didn't answer. Try again in a moment.",
      RATE_LIMITED: "Too many tries. Wait a moment.",
    } as Record<string, string>)[error.code];
    if (text) return text;
  }
  return "Something went wrong. Try again.";
}
