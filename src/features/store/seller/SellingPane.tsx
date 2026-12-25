// Settings → Selling: getting paid (Stripe or PayPal, by country), the producer's prices and what was sold. From nothing to «Ready to sell» there is one short
// form here and their own; the prices show once there is someone to pay, already filled in.
import { useState, type ReactNode } from "react";
import { FormStatus, Pane, SettingsField } from "../../../components/settingsParts";
import { Button, Icon, Segmented } from "../../../design-system/components";
import { usePageReturn } from "../../../lib/pageReturn";
import { CountryField } from "../CountryField";
import { COUNTRY_CLOSED } from "../countries";
import { SalesList } from "../sales/SalesList";
import { AcceptTerms, TermsBox } from "./AcceptTerms";
import { LicenseRows } from "./LicenseRows";
import { keepMyPrices, readMyPrices } from "./prices";
import { countryOf, paidBy, providerOf, sellerErrorText, type Seller, type SellerApi, type SellerStatus } from "./sellerApi";
import "./selling.css";

export type SellingView = "setup" | "sales";

export interface SellingPaneProps {
  accountId: string; api: SellerApi; status: SellerStatus; onStatus: (status: SellerStatus) => void; view: SellingView; onView: (view: SellingView) => void;
  /** Opens «Create profile» when there is none yet, and says so. */ requireProfile?: () => boolean;
  /** Closes Settings and starts choosing beats. */ onChooseBeats: () => void; /** Leaves for Stripe or PayPal. */ go?: (url: string) => void;
  /** Why coming back from PayPal didn't work. */ failed?: string;
}

export function SellingPane(props: SellingPaneProps) {
  const { accountId, api, status, view, onView, onChooseBeats } = props;
  const [prices, setPrices] = useState(() => readMyPrices(accountId));
  const { seller } = status;
  return (
    <Pane title="Selling" action={seller && <Segmented size={36} label="Selling" options={[{ value: "setup", label: "Store" }, { value: "sales", label: "Sales" }]} value={view} onChange={onView} />}>
      {view === "sales" && seller ? <SalesList api={api} provider={paidBy(seller)} /> : <>
        {seller?.state === "READY"
          ? <PayCard done title="Ready to sell" note={`Straight to your ${paidBy(seller)}. BeatGaler takes ${status.feeBps / 100}%.`}><Button size={36} variant="primary" onClick={onChooseBeats}>Choose beats</Button></PayCard>
          : <PaySetup key={seller?.state ?? "none"} {...props} seller={seller} />}
        {seller?.state === "READY" && <section className="bgsl-prices">
          <header><b>Your prices</b><small>For new beats. Each one can have its own.</small></header>
          <LicenseRows prices={prices} onChange={(next) => { setPrices(next); keepMyPrices(accountId, next); }} />
        </section>}
      </>}
    </Pane>
  );
}

/** How the producer's payments are, in one card with what can be done about it. */
const PayCard = ({ title, note, done, children }: { title: string; note: string; done?: boolean; children: ReactNode }) => (
  <div className="bgsl-pay">{done && <i><Icon name="check" /></i>}<div><b>{title}</b><small>{note}</small></div><span>{children}</span></div>
);

const OTHER = "OTHER";

/** What Stripe still needs, in a line: the states that go on there with the signature already given. PayPal has none: it is connected or it is not. */
const PENDING: Partial<Record<Seller["state"], { title: string; note: string; action: string }>> = {
  ONBOARDING: { title: "Finish on Stripe", note: "It still needs a few details from you.", action: "Continue" },
  RESTRICTED: { title: "Stripe is checking your account", note: "It can take a few minutes.", action: "Continue" },
  DISCONNECTED: { title: "Stripe is disconnected", note: "Your beats are off sale.", action: "Connect again" },
};

function PaySetup({ api, status, seller, onStatus, requireProfile, failed, go = (url) => window.location.assign(url) }: SellingPaneProps & { seller: Seller | null }) {
  const [country, setCountry] = useState(() => countryOf(status));
  const [legalName, setLegalName] = useState(seller?.legalName ?? "");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(failed ?? null);
  usePageReturn(() => setBusy(false));
  const provider = providerOf(status, country);

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (cause) { setError(sellerErrorText(cause, provider)); setBusy(false); }
  };
  const connect = () => {
    if (requireProfile?.()) return;
    void run(async () => {
      const { url } = await api.connect({ country, legalName: legalName.trim(), termsVersion: status.sellerTerms.version });
      if (url) go(url); else onStatus(await api.status()); // Stripe had already said yes
    });
  };
  const again = () => void run(async () => { onStatus(await api.refresh()); setBusy(false); });

  if (seller?.state === "CLOSED") return <p className="bgsl-lead">Selling is off for this account.</p>;
  if (seller?.state === "COUNTRY_NOT_AVAILABLE" || !status.sellerCountries.length) return <p className="bgsl-lead">{COUNTRY_CLOSED}</p>;
  if (!status.paymentsConfigured) return <p className="bgsl-lead">Selling isn't open yet.</p>;

  // With the current terms already signed, what is left is only in Stripe.
  const pending = seller && seller.signedTermsVersion === status.sellerTerms.version ? PENDING[seller.state] : undefined;
  if (pending) return <div className="bgsl-setup">
    <PayCard title={pending.title} note={pending.note}>
      {seller!.state === "RESTRICTED" && <Button size={36} disabled={busy} onClick={again}>Check again</Button>}
      <Button size={36} variant="primary" disabled={busy} onClick={connect}>{pending.action}</Button>
    </PayCard>
    <FormStatus error={error} />
  </div>;

  if (seller) return <AcceptTerms {...{ api, status, seller, onStatus, go }} />;
  return (
    <form className="bgsl-setup" onSubmit={(event) => { event.preventDefault(); if (!busy) connect(); }}>
      <p className="bgsl-lead">Buyers pay you {provider ? `straight to your ${provider}` : "directly"}. BeatGaler takes {status.feeBps / 100}%.</p>
      <div className="bgsl-fields">
        <CountryField value={country} onChange={setCountry} codes={status.sellerCountries} other={{ value: OTHER, label: "Another country" }} placeholder="Your country" />
        <SettingsField placeholder="Legal name" value={legalName} onChange={setLegalName} autoComplete="name" maxLength={120} required />
      </div>
      {country === OTHER ? <p className="bgsl-lead" role="status">{COUNTRY_CLOSED}</p> : <>
        <TermsBox accepted={accepted} onChange={setAccepted} />
        {provider === "PayPal" && <p className="bgsl-lead">PayPal will ask you to approve $1. We never charge it.</p>}
        <Button type="submit" variant="primary" size={48} disabled={busy || !accepted || !country || legalName.trim().length < 2}>{provider ? `${busy ? "Opening" : "Connect"} ${provider}${busy ? "…" : ""}` : "Connect"}</Button>
      </>}
      <FormStatus error={error} />
    </form>
  );
}
