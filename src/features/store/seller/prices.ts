// The producer's own prices: what a beat is put on sale with, and the ones kept for new beats. They travel in cents and are written in whole
// dollars; the server checks everything again.
import { LICENSES, type LicenseTier } from "../licenses";
import type { ListingTiers } from "./sellerApi";

export interface PriceChoice { on: boolean; priceMinor: number }
export type Prices = Record<LicenseTier, PriceChoice>;
const priced = (choose: (license: (typeof LICENSES)[number]) => PriceChoice) => Object.fromEntries(LICENSES.map((license) => [license.tier, choose(license)])) as Prices;
/** Until the producer says otherwise: every license at its suggested price, and Exclusive off — it takes the beat off sale for good. */
export const SUGGESTED: Prices = priced(({ tier, suggestedMinor }) => ({ on: tier !== "EXCLUSIVE", priceMinor: suggestedMinor }));
/** A beat's own licenses; the ones it does not sell keep the producer's price, ready to be turned on. */
export const pricesOf = (tiers: readonly { tier: LicenseTier; priceMinor: number }[], mine: Prices): Prices => priced(({ tier }) => {
  const sold = tiers.find((item) => item.tier === tier);
  return { on: Boolean(sold), priceMinor: sold?.priceMinor ?? mine[tier].priceMinor };
});
/** What is sent to sell with these prices. */
export const listingTiers = (prices: Prices): ListingTiers =>
  Object.fromEntries(LICENSES.filter(({ tier }) => prices[tier].on).map(({ tier }) => [tier, { priceMinor: prices[tier].priceMinor }]));
export const anyOn = (prices: Prices) => LICENSES.some(({ tier }) => prices[tier].on);

// The producer's prices for new beats live in this browser: the store's server only keeps the prices of each beat.
const KEY = (accountId: string) => `beatgaler:store-prices:v1:${accountId}`;
export function readMyPrices(accountId: string): Prices {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY(accountId)) ?? "null") as Partial<Prices> | null;
    return priced(({ tier }) => {
      const mine = saved?.[tier];
      return mine && typeof mine.on === "boolean" && Number.isInteger(mine.priceMinor) && mine.priceMinor >= 100 && mine.priceMinor <= 1_000_000 ? { on: mine.on, priceMinor: mine.priceMinor } : SUGGESTED[tier];
    });
  } catch { return SUGGESTED; }
}
export function keepMyPrices(accountId: string, prices: Prices) {
  try { localStorage.setItem(KEY(accountId), JSON.stringify(prices)); } catch { /* this device keeps nothing: the suggested prices */ }
}
