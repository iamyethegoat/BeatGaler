// What was sold, newest first. A plain list: the balance, the payouts and the refunds are Stripe's, one press away.
import { useEffect, useState } from "react";
import { Button, List, Row } from "../../../design-system/components";
import { licenseName, money } from "../seller/licenses";
import type { Sale, SellerApi } from "../seller/sellerApi";

/** Anything that is not a plain paid sale is said. */
const STATE: Record<string, string> = { DISPUTED: "Disputed", REFUNDED: "Refunded", REVOKED: "Canceled" };
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });

export function SalesList({ api, onOpenStripe }: { api: Pick<SellerApi, "sales">; onOpenStripe: () => void }) {
  const [sales, setSales] = useState<Sale[] | "failed" | null>(null);
  const [reads, setReads] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSales(null);
    api.sales(controller.signal).then(setSales, () => { if (!controller.signal.aborted) setSales("failed"); });
    return () => controller.abort();
  }, [api, reads]);
  return <>
    <div className="bgsl-money"><span>Balance, payouts and refunds are in your Stripe.</span><Button size={36} icon="out" onClick={onOpenStripe}>Open Stripe</Button></div>
    <List>
      {sales === null ? <Row hover={false} title="Loading…" />
        : sales === "failed" ? <Row hover={false} title="Couldn't read your sales" end={<Button size={36} onClick={() => setReads((n) => n + 1)}>Try again</Button>} />
        : !sales.length ? <Row hover={false} title="No sales yet" note="They show here and in your Inbox as they happen." />
        : sales.map((sale) => <div key={sale.orderId} data-sale={sale.orderId} data-status={sale.status}>
          <Row hover={false} title={sale.beatName} note={[licenseName(sale.tier), sale.buyerName, day(sale.paidAt)].join(" · ")}
            meta={<>{STATE[sale.status] && <em>{STATE[sale.status]}</em>}{money(sale.amountMinor)}</>} metaTone={sale.status === "PAID" ? "money" : undefined} />
        </div>)}
    </List>
  </>;
}
