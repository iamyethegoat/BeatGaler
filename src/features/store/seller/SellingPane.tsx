// Settings → Selling: getting paid (Stripe), the producer's prices and what was sold. From nothing to «Ready to sell» there is one short
// form here and Stripe's own; the prices come filled in and nothing has to be confirmed.
import { useState, type ReactNode } from "react";
import { FormStatus, Pane, SettingsField } from "../../../components/settingsParts";
import { Button, Icon, Segmented } from "../../../design-system/components";
import { SalesList } from "../sales/SalesList";
import { LicenseRows } from "./LicenseRows";
import { keepMyPrices, readMyPrices } from "./licenses";
import { sellerErrorText, type Seller, type SellerApi, type SellerStatus } from "./sellerApi";
import "./selling.css";

export type SellingView = "setup" | "sales";
const STRIPE_DASHBOARD = "https://dashboard.stripe.com/";
export const openStripe = () => { window.open(STRIPE_DASHBOARD, "_blank", "noreferrer"); };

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
          ? <StripeCard done title="Ready to sell" note={`Paid straight to your Stripe. BeatGaler takes ${status.feeBps / 100}%.`}><Button size={36} variant="primary" onClick={onChooseBeats}>Choose beats</Button></StripeCard>
          : <StripeSetup key={seller?.state ?? "none"} {...props} seller={seller} />}
        <section className="bgsl-prices">
          <header><b>Your prices</b><small>Filled in every time you put beats on sale. Each beat can have its own.</small></header>
          <LicenseRows prices={prices} onChange={(next) => { setPrices(next); keepMyPrices(accountId, next); }} />
        </section>
      </>}
    </Pane>
  );
}

/** How the producer's Stripe is, in one card with what can be done about it. */
const StripeCard = ({ title, note, done, children }: { title: string; note: string; done?: boolean; children: ReactNode }) => (
  <div className="bgsl-stripe">{done && <i><Icon name="check" /></i>}<div><b>{title}</b><small>{note}</small></div><span>{children}</span></div>
);

const OTHER = "OTHER";
const NOT_HERE = "The store isn't available in your country yet.";
const countryNames = new Intl.DisplayNames(["en"], { type: "region" });
/** The browser's region, when the store is open there: one field less to fill. */
function guessCountry(open: readonly string[]): string {
  for (const language of navigator.languages ?? []) {
    try { const region = new Intl.Locale(language).region; if (region && open.includes(region)) return region; } catch { /* not a locale */ }
  }
  return "";
}

/** What Stripe still needs, in a line. The states that go on in Stripe with the signature already given. */
const PENDING: Partial<Record<Seller["state"], { title: string; note: string; action: string }>> = {
  ONBOARDING: { title: "Finish on Stripe", note: "Stripe still needs a few details from you.", action: "Continue" },
  RESTRICTED: { title: "Stripe is checking your account", note: "It can take a few minutes. If Stripe asks for something, continue there.", action: "Continue" },
  DISCONNECTED: { title: "Stripe is disconnected", note: "Your beats are off sale until you connect it again.", action: "Connect again" },
};

function StripeSetup({ api, status, seller, onStatus, requireProfile, go = (url) => window.location.assign(url) }: SellingPaneProps & { seller: Seller | null }) {
  const [country, setCountry] = useState(() => seller?.country ?? guessCountry(status.sellerCountries));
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
      // Only the new terms were missing: the account was already good, so there is nothing to do in Stripe.
      if (seller?.state === "SIGNATURE_REQUIRED") { const next = await api.refresh(); onStatus(next); if (next.seller?.state === "READY") return; }
      go(url);
    });
  };
  const again = () => void run(async () => { onStatus(await api.refresh()); setBusy(false); });

  if (seller?.state === "CLOSED") return <p className="bgsl-lead">Selling is off for this account.</p>;
  if (seller?.state === "COUNTRY_NOT_AVAILABLE" || !status.sellerCountries.length) return <p className="bgsl-lead">{NOT_HERE}</p>;
  if (!status.paymentsConfigured) return <p className="bgsl-lead">Selling isn't open yet. You can leave your prices ready.</p>;

  // With the current terms already signed, what is left is only in Stripe.
  const pending = seller && seller.signedTermsVersion === status.sellerTerms.version ? PENDING[seller.state] : undefined;
  if (pending) return <div className="bgsl-setup">
    <StripeCard title={pending.title} note={pending.note}>
      {seller!.state === "RESTRICTED" && <Button size={36} disabled={busy} onClick={again}>Check again</Button>}
      <Button size={36} variant="primary" disabled={busy} onClick={connect}>{pending.action}</Button>
    </StripeCard>
    <FormStatus error={error} />
  </div>;

  const signing = seller !== null;
  return (
    <form className="bgsl-setup" onSubmit={(event) => { event.preventDefault(); if (!busy) connect(); }}>
      <p className="bgsl-lead">{signing ? "The Store Terms changed. Accept them to keep selling." : <>Sell your beats. Buyers pay you straight to your Stripe, and BeatGaler takes {status.feeBps / 100}%.</>}</p>
      {!signing && <div className="bgsl-fields">
        <label className="bg-field bgsl-country">
          <select aria-label="Country" value={country} required onChange={(event) => setCountry(event.target.value)}>
            <option value="" disabled>Your country</option>
            {status.sellerCountries.map((code) => ({ code, name: countryNames.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name)).map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
            <option value={OTHER}>Another country</option>
          </select>
          <span aria-hidden="true">›</span>
        </label>
        <SettingsField placeholder="Legal name" value={legalName} onChange={setLegalName} autoComplete="name" maxLength={120} required />
      </div>}
      {country === OTHER ? <p className="bgsl-lead" role="status">{NOT_HERE}</p> : <>
        <label className="bgst-check bgsl-accept"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
          <span>I am at least 18 and I agree to the <a href="/store-terms" target="_blank" rel="noreferrer">Store Terms</a>. I sign every license sold from my store with the legal name above.</span></label>
        {!signing && <p className="bgsl-lead">Already on Stripe? Sign in with the same user: BeatGaler gets its own account under it.</p>}
        <Button type="submit" variant="primary" size={48} disabled={busy || !accepted || !country || legalName.trim().length < 2}>{busy ? "Opening Stripe…" : signing ? "Accept" : "Connect Stripe"}</Button>
      </>}
      <FormStatus error={error} />
    </form>
  );
}
