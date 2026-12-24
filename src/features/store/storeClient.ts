// Cliente de la tienda para quien compra sin cuenta (`/store/v1/public`, docs/plans/tienda/CONTRATO.md): va como en los enlaces, sin
// credenciales y con el token del pedido solo en el cuerpo. Lo cargan el perfil público y la página de un pedido (la entrada ligera): no importa
// la galería ni la sesión. Con cuenta, buyerApi. Con la tienda apagada, toda ruta responde 404.
import type { FileClass, LicenseTier } from "./licenses";
import type { CardPaymentState } from "./pay/CardPayment";
import { ShareApiError, shareVisitor, type MediaSlot, type ShareApi, type ShareMediaAccess } from "../../share/shareApi";

/** `null` = sin límite. */
export interface LicenseLimits { audioStreams: number | null; sales: number | null; musicVideos: number | null; videoStreams: number | null; exclusive: boolean }
export interface License { tier: LicenseTier; name: string; files: FileClass[]; priceMinor: number; term: string; limits: LicenseLimits;
  /** El impuesto de este precio en cada país que lo lleva; sin el país, esta licencia cuesta demasiado poco para venderse allí. */ taxMinor?: Record<string, number> }
export interface Offer {
  beatId: string; name: string; seller: { handle: string; name: string }; soldExclusive: boolean; /** Lleva samples sin limpiar. */ samples: boolean; termsVersion: string; buyerCountries: string[];
  /** Licencias anteriores de este beat que siguen vivas: se dice antes de pagar una exclusiva. */ priorLicenses: number; licenses: License[];
  /** Los países donde el comprador paga un impuesto además del precio. */ taxes?: { country: string; name: string; rateBps: number }[];
}
export interface BeatPrice { fromMinor: number | null; soldExclusive: boolean }
export interface CheckoutInput {
  handle: string; beatId: string; tier: LicenseTier; priceMinor: number; /** Los que el comprador vio: si ya no son esos, 409 FILES_CHANGED. */ files: readonly FileClass[]; /** Si vio que lleva samples sin limpiar: 409 SAMPLES_CHANGED. */ samples: boolean; termsVersion: string; legalName: string; country: string;
  /** Sin cuenta, obligatorio. */ email?: string; /** En un país con impuesto, obligatorio: pide la entrega inmediata. */ deliverNow?: boolean;
}
export interface Checkout { orderId: string; checkoutUrl: string; orderPath: string }

export type OrderStatus = "PENDING" | "PAID" | "DISPUTED" | "REFUNDED" | "REVOKED" | "EXPIRED";
export interface OrderFile { slot: MediaSlot; role: string | null; filename: string; mime: string | null; plainSize: number }
export interface Order {
  orderId: string; status: OrderStatus; /** El cobro está en revisión: puede tardar días. */ review?: true; delivered: boolean; available: boolean; /** El id público del beat, el de su perfil. */ beatId: string; beatName: string; bpm: number | null; key: string | null; tier: LicenseTier; licenseName: string; amountMinor: number;
  seller: { handle: string; name: string }; claimed: boolean; license: { samples: boolean }; terms: { text: string }; files: OrderFile[];
  tax?: { name: string; country: string; rateBps: number; taxMinor: number }; /** Falta pagarlo, y se paga en su propia página. */ pay?: { publishableKey: string };
  /** Se cerró porque quien pagó es de otro país que el que dijo. */ countryMismatch?: true;
  /** El dinero de una venta que no pudo ser: vuelve solo (BACK), lo devuelve el productor en su PayPal (SELLER), ya volvió (DONE) o no se puede saber (UNKNOWN). */ refund?: "BACK" | "SELLER" | "DONE" | "UNKNOWN";
}

/** Lo que el servidor respondió, venga de la ruta pública (ShareApiError) o de la de la cuenta (CatalogApiError). Un fallo de red no tiene código. */
export const storeRefusal = (error: unknown) => {
  const { status = 0, code = "", detail = {} } = (error ?? {}) as { status?: number; code?: string; detail?: Record<string, unknown> };
  return { status, code, detail };
};
/** Apagada, beat no publicado o pedido inexistente: el servidor no los distingue. */
export const isStoreNotFound = (error: unknown) => storeRefusal(error).status === 404;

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
  return {
    /** Para una página que no es de nadie: apagada, la tienda responde 404 a todo; encendida, que a esta petición le falta algo. */
    isOpen: () => publicPost("prices", {}).then(() => true, error => { const { status } = storeRefusal(error); return status > 0 && status !== 404; }),
    prices: (handle: string, beatIds: string[]) => publicPost<{ prices: Record<string, BeatPrice> }>("prices", { handle, beatIds }),
    offer: (handle: string, beatId: string) => publicPost<Offer>("offer", { handle, beatId }),
    /** El contrato tal como quedará, con el nombre del comprador por rellenar (Markdown). */
    terms: (handle: string, beatId: string, tier: LicenseTier) => publicPost<{ text: string }>("terms", { handle, beatId, tier }),
    checkout: (input: CheckoutInput) => publicPost<Checkout>("checkout", { ...input, accept: true }),
    openOrder: (token: string) => publicPost<{ order: Order }>("orders/open", { token }),
    /** Pagar en la página del pedido (compra con impuesto): dar una tarjeta, y preguntar cómo va. */
    payOrder: (token: string, cardId: string) => publicPost<CardPaymentState>("orders/pay", { token, cardId }),
    paymentStatus: (token: string) => publicPost<CardPaymentState>("orders/pay/status", { token }),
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
  };
}
export type StoreClient = ReturnType<typeof createStoreClient>;
export const storeClient = createStoreClient();

/** El token de `/o/<token>`; null si la ruta no es la de un pedido. */
export const orderToken = (path: string) => /^\/o\/([A-Za-z0-9_-]{22})\/?$/.exec(path)?.[1] ?? null;
