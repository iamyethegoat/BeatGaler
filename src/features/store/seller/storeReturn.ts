// Two ways into Settings → Selling from outside it: coming back from Stripe (`/?store=onboarding-return`, or `-refresh` when its link had
// expired) or from PayPal (`/?code=…&state=paypal-…`, without `code` when the producer said no), read once and taken out of the address;
// and «View» on a sale in the Inbox, which is another layer of the same page.
export type StoreReturn = { paypal?: { code: string; state: string } };
export function takeStoreReturn(): StoreReturn | null {
  const url = new URL(window.location.href), { searchParams: query } = url;
  const state = query.get("state") ?? "", code = query.get("code");
  const paypal = state.startsWith("paypal-");
  if (!paypal && !["onboarding-return", "onboarding-refresh"].includes(query.get("store") ?? "")) return null;
  for (const name of paypal ? ["code", "state", "scope", "error", "error_description", "error_uri"] : ["store"]) query.delete(name);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return paypal && code ? { paypal: { code, state } } : {};
}
const EVENT = "beatgaler:open-sales";
export const openSales = () => { window.dispatchEvent(new Event(EVENT)); };
export function onOpenSales(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
