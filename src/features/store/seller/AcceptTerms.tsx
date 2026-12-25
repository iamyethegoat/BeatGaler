// Accepting new Store Terms, for a producer who already sells: what is new, one box and one button, in Settings → Selling and in the window
// the Gallery opens by itself (useSelling). Nothing to do in Stripe or PayPal unless it is missing.
import { useState } from "react";
import { FormStatus } from "../../../components/settingsParts";
import { Button } from "../../../design-system/components";
import { usePageReturn } from "../../../lib/pageReturn";
import { paidBy, sellerErrorText, type Seller, type SellerApi, type SellerStatus } from "./sellerApi";
import "./selling.css";

export function TermsBox({ accepted, onChange, name }: { accepted: boolean; onChange: (accepted: boolean) => void; /** Absent while it is still being written over the box. */ name?: string }) {
  return <label className="bgst-check bgsl-accept"><input type="checkbox" checked={accepted} onChange={(event) => onChange(event.target.checked)} />
    <span>I am at least 18 and I agree to the <a href="/store-terms" target="_blank" rel="noreferrer">Store Terms</a>. I sign every license sold from my store with {name ? `my legal name, ${name}` : "the legal name above"}.</span></label>;
}

export function AcceptTerms({ api, status, seller, onStatus, go }: { api: Pick<SellerApi, "connect" | "status">; status: SellerStatus; seller: Seller; onStatus: (status: SellerStatus) => void; /** Leaves for Stripe or PayPal. */ go: (url: string) => void }) {
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  usePageReturn(() => setBusy(false));
  const accept = async () => {
    setBusy(true); setError(null);
    try {
      const { url } = await api.connect({ country: seller.country, legalName: seller.legalName, termsVersion: status.sellerTerms.version });
      if (url) go(url); else onStatus(await api.status());
    } catch (cause) { setError(sellerErrorText(cause, paidBy(seller))); setBusy(false); }
  };
  return (
    <form className="bgsl-setup" onSubmit={(event) => { event.preventDefault(); if (!busy) void accept(); }}>
      <p className="bgsl-lead">Accept the new Store Terms to sell again. They now cover sales with PayPal, and the VAT that BeatGaler adds and pays for buyers in the European Union and the United Kingdom.</p>
      <TermsBox accepted={accepted} onChange={setAccepted} name={seller.legalName} />
      <Button type="submit" variant="primary" size={48} disabled={busy || !accepted}>{busy ? "Opening your store…" : "Accept"}</Button>
      <FormStatus error={error} />
    </form>
  );
}
