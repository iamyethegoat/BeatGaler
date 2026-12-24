// The producer's own prices: what a beat is put on sale with, and the ones kept for new beats. They travel in cents and are written in whole
// dollars; the server checks everything again.
import { LICENSES, missingFiles, type FileClass, type LicenseTier } from "../licenses";
import type { ListingTiers } from "./sellerApi";

export interface PriceChoice { on: boolean; priceMinor: number }
export type Prices = Record<LicenseTier, PriceChoice>;
const priced = (choose: (license: (typeof LICENSES)[number]) => PriceChoice) => Object.fromEntries(LICENSES.map((license) => [license.tier, choose(license)])) as Prices;
/** Until the producer says otherwise: every license at its suggested price, and Exclusive off — it takes the beat off sale for good. */
export const SUGGESTED: Prices = priced(({ tier, suggestedMinor }) => ({ on: tier !== "EXCLUSIVE", priceMinor: suggestedMinor }));
/** A beat's own licenses; the ones it does not sell keep the producer's price, ready to be turned on. One that can't be sold for want of a
    file keeps the producer's choice too: it comes back when the file is added. */
export const pricesOf = (tiers: readonly { tier: LicenseTier; priceMinor: number }[], mine: Prices, has: readonly FileClass[]): Prices => priced((license) => {
  const sold = tiers.find((item) => item.tier === license.tier);
  if (sold) return { on: true, priceMinor: sold.priceMinor };
  return { ...mine[license.tier], on: mine[license.tier].on && missingFiles(license, has).length > 0 };
});
/** The same prices, without the licenses that beats with these files can't be sold with. */
export const sellable = (prices: Prices, has: readonly FileClass[]): Prices =>
  priced((license) => ({ ...prices[license.tier], on: prices[license.tier].on && !missingFiles(license, has).length }));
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
