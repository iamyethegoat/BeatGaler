// Cliente de la tienda para quien compra (`/store/v1`, docs/plans/tienda/CONTRATO.md). Lo público va como en los enlaces (sin credenciales,
// token del pedido solo en el cuerpo); lo de la cuenta, con su sesión y CSRF. Lo cargan el perfil público, la Gallery y la página de un pedido
// (la entrada ligera): no importa la galería ni la sesión. Con la tienda apagada, toda ruta responde 404.
import { readWebCsrfToken } from "../../lib/webCsrfToken";
import { ShareApiError, shareVisitor, type MediaSlot, type ShareApi, type ShareMediaAccess } from "../../share/shareApi";

export type LicenseTier = "BASIC" | "PREMIUM" | "TRACKOUT" | "UNLIMITED" | "EXCLUSIVE";
export type FileClass = "MP3" | "WAV" | "STEMS" | "PROJECT";
/** `null` = sin límite. */
export interface LicenseLimits { audioStreams: number | null; sales: number | null; musicVideos: number | null; videoStreams: number | null; exclusive: boolean }
export interface License { tier: LicenseTier; name: string; files: FileClass[]; priceMinor: number; term: string; highlights: string[]; limits: LicenseLimits }
export interface Offer {
  beatId: string; name: string; seller: { handle: string; name: string }; soldExclusive: boolean; termsVersion: string; buyerCountries: string[];
  /** Licencias anteriores de este beat que siguen vivas: se dice antes de pagar una exclusiva. */ priorLicenses: number; licenses: License[];
}
export interface BeatPrice { fromMinor: number | null; soldExclusive: boolean }
export interface CheckoutInput {
  handle: string; beatId: string; tier: LicenseTier; priceMinor: number; termsVersion: string; legalName: string; country: string;
  /** Sin cuenta, obligatorio. */ email?: string;
}
export interface Checkout { orderId: string; checkoutUrl: string; orderPath: string }

export type OrderStatus = "PENDING" | "PAID" | "DISPUTED" | "REFUNDED" | "REVOKED" | "EXPIRED";
export interface OrderFile { slot: MediaSlot; role: string | null; filename: string; mime: string | null; plainSize: number }
export interface Order {
  orderId: string; status: OrderStatus; delivered: boolean; available: boolean; beatName: string; tier: LicenseTier; licenseName: string; amountMinor: number;
  seller: { handle: string; name: string }; claimed: boolean; terms: { text: string }; files: OrderFile[];
}
export interface MyOrder { orderId: string; status: OrderStatus; beatName: string; tier: LicenseTier; delivered: boolean; copyBeatId: string | null; orderPath: string }

export const storeErrorCode = (error: unknown) => (error instanceof ShareApiError ? error.code : "");
/** Apagada, beat no publicado o pedido inexistente: el servidor no los distingue. */
export const isStoreNotFound = (error: unknown) => error instanceof ShareApiError && error.status === 404;

const BASE = "/beatgaler-api/store/v1";
const TIMEOUT_MS = 20_000;

/** Los errores son los de los enlaces (ShareApiError): el transporte de las descargas entiende los mismos. */
async function read<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null);
  if (response.ok && payload) return payload as T;
  const code = response.status === 401 ? "UNAUTHENTICATED" : typeof payload?.code === "string" ? payload.code : "UNAVAILABLE";
  const retryAfterS = Number(response.headers.get("Retry-After"));
  throw new ShareApiError(response.status, code, retryAfterS > 0 ? retryAfterS * 1000 : null,
    payload?.detail && typeof payload.detail === "object" ? payload.detail : {});
}

export function createStoreClient({ fetchImpl = (...args) => fetch(...args) }: { fetchImpl?: typeof fetch } = {}) {
  async function publicPost<T>(path: string, body: Record<string, unknown>, keepalive = false): Promise<T> {
    return read<T>(await fetchImpl(`${BASE}/public/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-BeatGaler-Share": "1" }, body: JSON.stringify(body),
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", ...(keepalive ? { keepalive } : { signal: AbortSignal.timeout(TIMEOUT_MS) }),
    }));
  }
  async function account<T>(method: "GET" | "POST", path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { "X-BeatGaler-Client": "web", ...extra };
    if (method === "POST") { headers["Content-Type"] = "application/json"; headers["X-BeatGaler-CSRF"] = readWebCsrfToken(); }
    return read<T>(await fetchImpl(`${BASE}${path}`, {
      method, headers, credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  }
  return {
    prices: (handle: string, beatIds: string[]) => publicPost<{ prices: Record<string, BeatPrice> }>("prices", { handle, beatIds }),
    offer: (handle: string, beatId: string) => publicPost<Offer>("offer", { handle, beatId }),
    /** El contrato tal como quedará, con el nombre del comprador por rellenar (Markdown). */
    terms: (handle: string, beatId: string, tier: LicenseTier) => publicPost<{ text: string }>("terms", { handle, beatId, tier }),
    checkout(input: CheckoutInput, withAccount: boolean): Promise<Checkout> {
      const body = { ...input, accept: true };
      return withAccount ? account("POST", "/checkout", body) : publicPost("checkout", body);
    },
    openOrder: (token: string) => publicPost<{ order: Order }>("orders/open", { token }),
    /** Lo que el transporte y los archivos de un enlace piden, sobre un pedido (`beatId` solo identifica el archivo en la página). */
    orderMedia(token: string, visitor = shareVisitor()): Pick<ShareApi, "session" | "stop" | "report" | "access"> {
      return {
        session: (input = {}) => publicPost("orders/session", { token, ...input, visitor }),
        stop: sessionId => publicPost("orders/session/stop", { token, sessionId, visitor }, true),
        report: (sessionId, retryAfterMs) => publicPost("orders/session/report", { token, sessionId, code: "FLOOD_WAIT", retryAfterMs, visitor }),
        access: async items => {
          const found = await publicPost<{ items: { slot: MediaSlot; access: ShareMediaAccess | null }[] }>("orders/access", { token, slots: items.map(item => item.slot) });
          return { items: items.map(item => ({ ...item, access: found.items.find(({ slot }) => slot === item.slot)?.access ?? null })) };
        },
      };
    },
    myOrders: () => account<{ orders: MyOrder[] }>("GET", "/orders"),
    license: (orderId: string) => account<{ text: string }>("GET", `/orders/${encodeURIComponent(orderId)}/license`),
    /** Pone la compra en la biblioteca de quien tiene la sesión. */
    claim: (token: string, { era, epoch }: { era: string; epoch: string }) =>
      account<{ beatId: string }>("POST", "/orders/claim", { token }, { "X-Catalog-Era": era, "X-Catalog-Epoch": epoch }),
  };
}
export type StoreClient = ReturnType<typeof createStoreClient>;
export const storeClient = createStoreClient();

/** «$29», «$29.50», «$1,200»: siempre dólares. */
export const money = (minor: number) => `$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** El token de `/o/<token>`; null si la ruta no es la de un pedido. */
export const orderToken = (path: string) => /^\/o\/([A-Za-z0-9_-]{22})\/?$/.exec(path)?.[1] ?? null;
