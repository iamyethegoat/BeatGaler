// Two ways into Settings → Selling from outside it: coming back from Stripe (`/?store=onboarding-return`, or `-refresh` when its link had
// expired) or from PayPal (`paypal-return`, or `-canceled` when the producer said no), read once and taken out of the address; and «View»
// on a sale in the Inbox, which is another layer of the same page.
const RETURNS = ["onboarding-return", "onboarding-refresh", "paypal-return", "paypal-canceled"] as const;
export type StoreReturn = typeof RETURNS[number];
export function takeStoreReturn(): StoreReturn | null {
  const url = new URL(window.location.href);
  const value = RETURNS.find((item) => item === url.searchParams.get("store"));
  if (!value) return null;
  for (const name of ["store", "token", "PayerID"]) url.searchParams.delete(name); // the last two are PayPal's; the server doesn't need them
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return value;
}
const EVENT = "beatgaler:open-sales";
export const openSales = () => { window.dispatchEvent(new Event(EVENT)); };
export function onOpenSales(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
