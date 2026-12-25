// Compra de un plan (plan de lanzamiento comercial, O1-6 y T8). Único camino de la Web hacia el pago de Polar: lo abre encima de la página y,
// si no puede, redirige. El pago nunca concede acceso por sí mismo: el plan cambia cuando el servidor lo confirma (webhook de Polar).
import { startBeatGalerCheckout } from "../auth/accountApi";
import { POLAR_HOSTS } from "./billingPortal";
import type { CurrentPlan } from "./billingPresentation";
import { sleep } from "../../lib/async";

const EMBED_LOAD_TIMEOUT_MS = 15_000;
const PLAN_POLL_MS = 2_000;
const PLAN_POLL_ATTEMPTS = 30;
// El servidor ya cerró esa petición de compra: se olvida su identificador y se pide una sesión nueva.
const CLOSED_REQUEST_CODES = ["BILLING_CHECKOUT_FAILED", "BILLING_CHECKOUT_EXPIRED", "BILLING_CHECKOUT_COMPLETED"];

type BillingReturn = "checkout" | "cancelled" | "portal";
/** Desde dónde se abre la pantalla de planes (también es la propiedad `source` del evento `plans_viewed`). */
export type PlansSource = "settings" | "upgrade_button" | "beat_limit" | "near_limit" | "folder_limit" | "project_locked" | "video_limit" | "billing_return";
export interface PlansEntry { source: PlansSource; billingReturn?: BillingReturn }

/** Vuelta de Polar por redirección (`?billing=`): se lee una vez y se retira de la dirección. */
function consumeBillingReturn(): BillingReturn | null {
  const url = new URL(window.location.href);
  const value = url.searchParams.get("billing");
  if (value === null) return null;
  url.searchParams.delete("billing");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return value === "success" ? "checkout" : value === "return" ? "cancelled" : value === "portal-return" ? "portal" : null;
}

/** Entrada a los planes cuando Polar devuelve a la Web por redirección; `null` si la visita no viene de Polar. */
export function plansEntryOnReturn(): PlansEntry | null {
  const billingReturn = consumeBillingReturn();
  return billingReturn ? { source: "billing_return", billingReturn } : null;
}

/** Lo que se compra: la oferta y el precio que se muestra (el anual vive en Polar y puede cambiar; el servidor lo compara). */
export interface CheckoutOffer { id: string; amountMinor?: number }
// Un precio distinto es otra compra: no reutiliza la petición del precio anterior.
const requestKey = (accountId: string, offer: CheckoutOffer) =>
  `beatgaler:checkout:${accountId}:${offer.id}${offer.amountMinor === undefined ? "" : `:${offer.amountMinor}`}`;

async function checkoutUrl(accountId: string, offer: CheckoutOffer, retry = true): Promise<string> {
  // El mismo identificador en cada reintento: el servidor devuelve la sesión abierta en vez de crear otra.
  const key = requestKey(accountId, offer);
  let requestId = localStorage.getItem(key);
  if (!requestId) {
    requestId = crypto.randomUUID();
    localStorage.setItem(key, requestId);
  }
  try { return (await startBeatGalerCheckout(offer.id, requestId, offer.amountMinor)).url; }
  catch (error) {
    const e = error as { code?: unknown; state?: unknown } | null;
    if (e?.state !== "FAILED" && !CLOSED_REQUEST_CODES.includes(String(e?.code))) throw error;
    localStorage.removeItem(key);
    if (!retry || e?.state === "FAILED" || e?.code === "BILLING_CHECKOUT_FAILED") throw error;
    return checkoutUrl(accountId, offer, false);
  }
}

async function embedCheckout(url: string) {
  if (!POLAR_HOSTS.includes(new URL(url).hostname)) return null;
  try {
    const { PolarEmbedCheckout } = await import("@polar-sh/checkout/embed");
    return await Promise.race([
      PolarEmbedCheckout.create(url, { theme: "dark" }),
      new Promise<null>((resolve) => { window.setTimeout(() => resolve(null), EMBED_LOAD_TIMEOUT_MS); }),
    ]);
  } catch { return null; }
}

/** «paid»: Polar confirmó el pago. «closed»: se cerró sin pagar. Si el pago no puede abrirse encima de la página, redirige y no resuelve. */
export async function openCheckout(
  accountId: string, offer: CheckoutOffer,
  redirect: (url: string) => void = (url) => { window.location.assign(url); },
): Promise<"paid" | "closed"> {
  const url = await checkoutUrl(accountId, offer);
  const embed = await embedCheckout(url);
  if (!embed) {
    redirect(url);
    return new Promise(() => {});
  }
  return new Promise((resolve) => {
    let processing = false;
    embed.addEventListener("confirmed", () => { processing = true; });
    embed.addEventListener("close", () => { if (!processing) resolve("closed"); });
    embed.addEventListener("success", (event) => {
      // Sin la redirección por defecto a `?billing=success`: la galería sigue abierta y el plan se confirma aquí.
      event.preventDefault();
      embed.close();
      localStorage.removeItem(requestKey(accountId, offer));
      resolve("paid");
    });
  });
}

/** Consulta el plan hasta que el servidor confirma el acceso de pago. `null`: sigue sin confirmarse tras la espera o la pantalla se cerró (`abandoned`). */
export async function awaitPaidPlan(
  refresh: () => Promise<CurrentPlan | null>,
  isPaid: (plan: CurrentPlan) => boolean,
  abandoned: () => boolean,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<CurrentPlan | null> {
  for (let attempt = 0; attempt < PLAN_POLL_ATTEMPTS && !abandoned(); attempt += 1) {
    const plan = await refresh();
    if (plan && isPaid(plan)) return plan;
    await wait(PLAN_POLL_MS);
  }
  return null;
}
