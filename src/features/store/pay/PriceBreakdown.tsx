// What a license costs where the buyer owes a tax: its price, the tax and the total. The amounts are the server's.
import { countries } from "../countries";
import { money } from "../licenses";
import "./priceBreakdown.css";

/** `country`: the one the buyer declared. */
export interface TaxedBill { priceMinor: number; taxName: string; rateBps: number; taxMinor: number; country: string }
export const countryName = (country: string) => countries([country])[0].name;

export function PriceBreakdown({ bill }: { bill: TaxedBill }) {
  return <dl className="bgb-bill">
    <div><dt>License</dt><dd>{money(bill.priceMinor)}</dd></div>
    <div><dt>{bill.taxName} <small>{bill.rateBps / 100}% · {countryName(bill.country)}</small></dt><dd>{money(bill.taxMinor)}</dd></div>
    <div><dt>Total</dt><dd>{money(bill.priceMinor + bill.taxMinor)}</dd></div>
  </dl>;
}
