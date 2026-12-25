// What was sold, newest first. A plain list: the balance, the payouts and the refunds are in Stripe or PayPal, one press away.
import { useEffect, useState } from "react";
import { Button, List, Row } from "../../../design-system/components";
import { licenseName, money } from "../licenses";
import type { Provider, Sale, SellerApi } from "../seller/sellerApi";

const ACCOUNT: Record<Provider, string> = { Stripe: "https://dashboard.stripe.com/", PayPal: "https://www.paypal.com/" };
/** Anything that is not a plain paid sale is said. */
const STATE: Record<string, string> = { DISPUTED: "Disputed", REFUNDED: "Refunded", REVOKED: "Canceled" };
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });

export function SalesList({ api, provider }: { api: Pick<SellerApi, "sales">; provider: Provider }) {
  const [sales, setSales] = useState<Sale[] | "failed" | null>(null);
  const [reads, setReads] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSales(null);
    api.sales(controller.signal).then(setSales, () => { if (!controller.signal.aborted) setSales("failed"); });
    return () => controller.abort();
  }, [api, reads]);
  return <>
    <div className="bgsl-money"><span>Balance, payouts and refunds</span><Button size={36} icon="out" onClick={() => { window.open(ACCOUNT[provider], "_blank", "noreferrer"); }}>Open {provider}</Button></div>
    <List>
      {sales === null ? <Row hover={false} title="Loading…" />
        : sales === "failed" ? <Row hover={false} title="Couldn't read your sales" end={<Button size={36} onClick={() => setReads((n) => n + 1)}>Try again</Button>} />
        : !sales.length ? <Row hover={false} title="No sales yet" note="They show here and in your Inbox as they happen." />
        : sales.map((sale) => <div key={sale.orderId} data-sale={sale.orderId} data-status={sale.status}>
          <Row hover={false} title={sale.beatName} note={[licenseName(sale.tier), sale.buyerName, day(sale.paidAt)].join(" · ")}
            meta={<>{(sale.refundDue || STATE[sale.status]) && <em>{sale.refundDue ? "Refund it in PayPal" : STATE[sale.status]}</em>}{money(sale.amountMinor)}</>} metaTone={sale.status === "PAID" ? "money" : undefined} />
        </div>)}
    </List>
  </>;
}
