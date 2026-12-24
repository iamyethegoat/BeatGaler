// Two ways into Settings → Selling from outside it: coming back from Stripe (`/?store=onboarding-return`, or `-refresh` when its link had
// expired), read once and taken out of the address; and «View» on a sale in the Inbox, which is another layer of the same page.
export function takeStoreReturn(): boolean {
  const url = new URL(window.location.href);
  const value = url.searchParams.get("store");
  if (value !== "onboarding-return" && value !== "onboarding-refresh") return false;
  url.searchParams.delete("store");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return true;
}
const EVENT = "beatgaler:open-sales";
export const openSales = () => { window.dispatchEvent(new Event(EVENT)); };
export function onOpenSales(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
