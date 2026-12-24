// Lo que esta pestaña recuerda de una compra mientras quien compra está en la página de pago, y lo que ya escribió. En `sessionStorage`: se va al
// cerrar la pestaña. El pedido de verdad está en el servidor; sin esto la página del pedido funciona igual, solo ofrece menos caminos de vuelta.
import type { FileClass, LicenseTier } from "../licenses";

export interface StartedPurchase { orderPath: string; checkoutUrl: string; handle: string; beatId: string; tier: LicenseTier; files: readonly FileClass[]; samples: boolean; priceMinor: number; /** Se compró con la cuenta puesta. */ account: boolean }
export interface BuyerDraft { legalName: string; email: string; country: string }

const PURCHASE_KEY = "beatgaler:store-purchase:v1";
const DRAFT_KEY = "beatgaler:store-buyer:v1";
/** En este navegador hay compras hechas con cuenta: la Gallery pregunta por ellas al abrir (orders/purchases). */
const ACCOUNT_KEY = "beatgaler:store-bought:v1";

function read<T>(key: string): T | null {
  try { return JSON.parse(sessionStorage.getItem(key) ?? "null") as T | null; } catch { return null; }
}
function write(key: string, value: unknown): void {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* sin almacenamiento: se escribe otra vez */ }
}

export function rememberPurchase(purchase: StartedPurchase): void {
  write(PURCHASE_KEY, purchase);
  if (purchase.account) markAccountPurchases();
}
/** El pedido empezado en esta pestaña, por su dirección. */
export function purchaseOfOrder(orderPath: string): StartedPurchase | null {
  const purchase = read<StartedPurchase>(PURCHASE_KEY);
  return purchase?.orderPath === orderPath ? purchase : null;
}
/** La compra de esta licencia ya empezada en esta pestaña: una exclusiva queda reservada para ella. `same`: con los mismos datos, precio, archivos y
    samples, así que se puede volver a su página de pago. */
export function startedPurchase({ beatId, tier, files, samples, priceMinor }: Omit<StartedPurchase, "orderPath" | "checkoutUrl" | "account">, draft: BuyerDraft): (StartedPurchase & { same: boolean }) | null {
  const purchase = read<StartedPurchase>(PURCHASE_KEY), before = buyerDraft();
  if (purchase?.beatId !== beatId || purchase.tier !== tier) return null;
  return { ...purchase, same: purchase.priceMinor === priceMinor && String(purchase.files) === String(files) && purchase.samples === samples && before?.legalName === draft.legalName && before.country === draft.country && before.email === draft.email };
}
export const buyerDraft = () => read<BuyerDraft>(DRAFT_KEY);
export const keepBuyerDraft = (draft: BuyerDraft) => write(DRAFT_KEY, draft);

export function markAccountPurchases(): void {
  try { localStorage.setItem(ACCOUNT_KEY, "1"); } catch { /* la Gallery lo sabrá por el aviso de Inbox */ }
}
export function hasAccountPurchases(): boolean {
  try { return localStorage.getItem(ACCOUNT_KEY) === "1"; } catch { return false; }
}

/** La página de pago: solo https (o este mismo origen, en la prueba manual). */
export function isPaymentUrl(url: string): boolean {
  try { const target = new URL(url); return target.protocol === "https:" || target.origin === window.location.origin; } catch { return false; }
}
/** La hoja de licencias de un beat, con una ya elegida: a dónde se vuelve desde el pago. */
export const buyPath = ({ handle, beatId, tier }: Pick<StartedPurchase, "handle" | "beatId" | "tier">) => `/${handle}/b/${encodeURIComponent(beatId)}?buy=${tier}`;
