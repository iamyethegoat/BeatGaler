// Settings → Selling: getting paid (Stripe), the producer's prices and what was sold. From nothing to «Ready to sell» there is one short
// form here and Stripe's own; the prices show once there is someone to pay, already filled in. Europe is a second, optional card (Whop).
import { useState, type ReactNode } from "react";
import { FormStatus, Pane, SettingsField } from "../../../components/settingsParts";
import { Button, Icon, Segmented } from "../../../design-system/components";
import { CountryField } from "../CountryField";
import { COUNTRY_CLOSED, guessCountry } from "../countries";
import { SalesList } from "../sales/SalesList";
import { AcceptTerms, TermsBox } from "./AcceptTerms";
import { LicenseRows } from "./LicenseRows";
import { keepMyPrices, readMyPrices } from "./prices";
import { sellerErrorText, type EuropeState, type Seller, type SellerApi, type SellerStatus } from "./sellerApi";
import "./selling.css";

export type SellingView = "setup" | "sales";
const STRIPE_DASHBOARD = "https://dashboard.stripe.com/";
const openStripe = () => { window.open(STRIPE_DASHBOARD, "_blank", "noreferrer"); };

export interface SellingPaneProps {
  accountId: string; api: SellerApi; status: SellerStatus; onStatus: (status: SellerStatus) => void; view: SellingView; onView: (view: SellingView) => void;
  /** Opens «Create profile» when there is none yet, and says so. */ requireProfile?: () => boolean;
  /** Closes Settings and starts choosing beats. */ onChooseBeats: () => void; /** Leaves for Stripe. */ go?: (url: string) => void;
}

export function SellingPane(props: SellingPaneProps) {
  const { accountId, api, status, view, onView, onChooseBeats } = props;
  const [prices, setPrices] = useState(() => readMyPrices(accountId));
  const { seller } = status;
  return (
    <Pane title="Selling" action={seller && <Segmented size={36} label="Selling" options={[{ value: "setup", label: "Store" }, { value: "sales", label: "Sales" }]} value={view} onChange={onView} />}>
      {view === "sales" && seller ? <SalesList api={api} onOpenStripe={openStripe} /> : <>
        {seller?.state === "READY"
          ? <PayCard done title="Ready to sell" note={`Straight to your Stripe. BeatGaler takes ${status.feeBps / 100}%.`}><Button size={36} variant="primary" onClick={onChooseBeats}>Choose beats</Button></PayCard>
          : <StripeSetup key={seller?.state ?? "none"} {...props} seller={seller} />}
        {seller?.europe && <EuropeCard key={seller.europe} {...props} europe={seller.europe} />}
        {seller?.state === "READY" && <section className="bgsl-prices">
          <header><b>Your prices</b><small>For new beats. Each one can have its own.</small></header>
          <LicenseRows prices={prices} onChange={(next) => { setPrices(next); keepMyPrices(accountId, next); }} />
        </section>}
      </>}
    </Pane>
  );
}

/** How getting paid is, in one card with what can be done about it. */
const PayCard = ({ title, note, done, children }: { title: string; note: string; done?: boolean; children: ReactNode }) => (
  <div className="bgsl-card">{done && <i><Icon name="check" /></i>}<div><b>{title}</b><small>{note}</small></div><span>{children}</span></div>
);

const EUROPE: Record<EuropeState, { title: string; note: string; action: string }> = {
  NONE: { title: "Sell in Europe", note: "Whop handles payment and VAT there. We'll share your name and email with Whop.", action: "Turn on Europe" },
  ACTION: { title: "Finish on Whop", note: "It still needs a few details from you.", action: "Continue" },
  CHECKING: { title: "Whop is checking your details", note: "Europe opens by itself when it's done.", action: "Open Whop" },
  READY: { title: "Ready to sell in Europe", note: "Except Exclusive and beats with uncleared samples.", action: "Open Whop" },
};

/** Buyers in the European Union and the United Kingdom: they pay through Whop, once the producer is verified there. */
function EuropeCard({ api, europe, onStatus, go = (url) => window.location.assign(url) }: SellingPaneProps & { europe: EuropeState }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { title, note, action } = EUROPE[europe];
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (cause) { setError(sellerErrorText(cause)); setBusy(false); }
  };
  return <div className="bgsl-setup">
    <PayCard done={europe === "READY"} title={title} note={note}>
      {europe === "CHECKING" && <Button size={36} disabled={busy} onClick={() => void run(async () => { onStatus(await api.refresh()); setBusy(false); })}>Check again</Button>}
      <Button size={36} variant={europe === "ACTION" ? "primary" : undefined} disabled={busy} onClick={() => void run(async () => go((await api.europe()).url))}>{action}</Button>
    </PayCard>
    <FormStatus error={error} />
  </div>;
}

const OTHER = "OTHER";

/** What Stripe still needs, in a line. The states that go on in Stripe with the signature already given. */
const PENDING: Partial<Record<Seller["state"], { title: string; note: string; action: string }>> = {
  ONBOARDING: { title: "Finish on Stripe", note: "It still needs a few details from you.", action: "Continue" },
  RESTRICTED: { title: "Stripe is checking your account", note: "It can take a few minutes.", action: "Continue" },
  DISCONNECTED: { title: "Stripe is disconnected", note: "Your beats are off sale.", action: "Connect again" },
};

function StripeSetup({ api, status, seller, onStatus, requireProfile, go = (url) => window.location.assign(url) }: SellingPaneProps & { seller: Seller | null }) {
  const [country, setCountry] = useState(() => {
    const country = seller?.country ?? guessCountry(status.sellerCountries);
    return seller || status.sellerCountries.includes(country) ? country : ""; // a guess that is closed is not said for them
  });
  const [legalName, setLegalName] = useState(seller?.legalName ?? "");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (cause) { setError(sellerErrorText(cause)); setBusy(false); }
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
      <p className="bgsl-lead">Buyers pay you straight to your Stripe. BeatGaler takes {status.feeBps / 100}%.</p>
      <div className="bgsl-fields">
        <CountryField value={country} onChange={setCountry} codes={status.sellerCountries} other={{ value: OTHER, label: "Another country" }} placeholder="Your country" />
        <SettingsField placeholder="Legal name" value={legalName} onChange={setLegalName} autoComplete="name" maxLength={120} required />
      </div>
      {country === OTHER ? <p className="bgsl-lead" role="status">{COUNTRY_CLOSED}</p> : <>
        <TermsBox accepted={accepted} onChange={setAccepted} />
        <Button type="submit" variant="primary" size={48} disabled={busy || !accepted || !country || legalName.trim().length < 2}>{busy ? "Opening Stripe…" : "Connect Stripe"}</Button>
      </>}
      <FormStatus error={error} />
    </form>
  );
}
