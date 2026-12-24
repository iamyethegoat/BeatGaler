// Accepting new Store Terms, for a producer who already sells: what is new, one box and one button, in Settings → Selling and in the window
// the Gallery opens by itself (useSelling). Nothing to do in Stripe unless Stripe itself is missing.
import { useState } from "react";
import { FormStatus } from "../../../components/settingsParts";
import { Button } from "../../../design-system/components";
import { sellerErrorText, type Seller, type SellerApi, type SellerStatus } from "./sellerApi";
import "./selling.css";

export function TermsBox({ accepted, onChange, name }: { accepted: boolean; onChange: (accepted: boolean) => void; /** Absent while it is still being written over the box. */ name?: string }) {
  return <label className="bgst-check bgsl-accept"><input type="checkbox" checked={accepted} onChange={(event) => onChange(event.target.checked)} />
    <span>I am at least 18 and I agree to the <a href="/store-terms" target="_blank" rel="noreferrer">Store Terms</a>. I sign every license sold from my store with {name ? `my legal name, ${name}` : "the legal name above"}.</span></label>;
}

export function AcceptTerms({ api, status, seller, onStatus, go }: { api: Pick<SellerApi, "connect" | "status">; status: SellerStatus; seller: Seller; onStatus: (status: SellerStatus) => void; /** Leaves for Stripe. */ go: (url: string) => void }) {
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept = async () => {
    setBusy(true); setError(null);
    try {
      const { url } = await api.connect({ country: seller.country, legalName: seller.legalName, termsVersion: status.sellerTerms.version });
      if (url) go(url); else onStatus(await api.status());
    } catch (cause) { setError(sellerErrorText(cause)); setBusy(false); }
  };
  return (
    <form className="bgsl-setup" onSubmit={(event) => { event.preventDefault(); if (!busy) void accept(); }}>
      <p className="bgsl-lead">The Store Terms changed. Nobody can buy your beats until you accept them.</p>
      <p className="bgsl-lead"><b>New: you can sell beats with samples you haven't cleared, if you say so.</b> Beats already on sale count as having none. If one does, open its prices and turn on “Contains samples”.</p>
      <TermsBox accepted={accepted} onChange={setAccepted} name={seller.legalName} />
      <Button type="submit" variant="primary" size={48} disabled={busy || !accepted}>{busy ? "Opening your store…" : "Accept"}</Button>
      <FormStatus error={error} />
    </form>
  );
}
