// Buying a beat: one window over the profile. The five licenses to compare on one side, the chosen one and its few fields on the other; on a phone they
// are two steps (choose, pay). «Pay» leaves for the producer's payment page, which comes back to the order (`/o/<token>`).
// The server sets the amount, the files and the contract: here we only send what the buyer saw, and if it no longer holds the server says so.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { OverLayer } from "../../../components/ObjectLayer";
import { Button, Field, GlassObject } from "../../../design-system/components";
import { LicenseText } from "../orders/LicenseText";
import type { BuyerApi } from "../buyerApi";
import { countryName, PriceBreakdown } from "../pay/PriceBreakdown";
import { CountryField } from "../CountryField";
import { COUNTRY_CLOSED, guessCountry } from "../countries";
import { filesText, money, type FileClass, type LicenseTier } from "../licenses";
import { isStoreNotFound, storeRefusal, type License, type Offer, type StoreClient } from "../storeClient";
import { buyerDraft, buyPath, isPaymentUrl, keepBuyerDraft, rememberPurchase, startedPurchase, type BuyerDraft } from "./startedPurchase";
import type { PublicBeat } from "../../profile/publicProfileApi";

const short = (count: number) => new Intl.NumberFormat("en-US", { notation: "compact" }).format(count);

/** What sets a license apart, in one line; everything else is in the license itself. */
function limitsLine({ limits }: License): string {
  if (limits.exclusive) return "No limits, and nobody else can buy it";
  if (limits.audioStreams === null || limits.sales === null) return "Unlimited streams, sales and videos";
  const videos = limits.musicVideos === null ? "unlimited videos" : `${limits.musicVideos} ${limits.musicVideos === 1 ? "video" : "videos"}`;
  return `${short(limits.audioStreams)} streams · ${short(limits.sales)} sales · ${videos}`;
}

type Problem = { text: string; /** The field to go back to. */ field?: "legalName" | "email" | "country" | "accept" | "deliverNow" };
/** What the buyer sent does not hold, before sending it; null when it does. */
function missing({ legalName, email, country }: BuyerDraft, accept: boolean, withAccount: boolean, deliverNow: boolean): Problem | null {
  if (legalName.trim().length < 2) return { field: "legalName", text: "Write your full legal name. It goes on your license." };
  if (!withAccount && !/^\S+@\S+\.\S+$/.test(email.trim())) return { field: "email", text: "Write the email where you want your files." };
  if (!country) return { field: "country", text: "Choose your country." };
  if (!accept) return { field: "accept", text: "Tick the box to accept the license." };
  if (!deliverNow) return { field: "deliverNow", text: "Tick the box to get your files now." };
  return null;
}

export default function LicenseSheet({ client, buyer, handle, beat, tier, signedIn, cover, onClose, leave = url => window.location.assign(url) }: {
  client: StoreClient; /** Pays with the account of the session. */ buyer: Pick<BuyerApi, "checkout">; handle: string; beat: PublicBeat; /** Already chosen (coming back from the payment page). */ tier?: LicenseTier; signedIn: boolean; cover?: string;
  onClose: () => void; leave?: (url: string) => void;
}) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [closed, setClosed] = useState<"gone" | "failed" | null>(null);
  const [chosen, setChosen] = useState<LicenseTier | undefined>(tier);
  const [notice, setNotice] = useState("");
  const load = useCallback(async () => {
    try { setOffer(await client.offer(handle, beat.beatId)); setClosed(null); }
    catch (error) { setClosed(isStoreNotFound(error) ? "gone" : "failed"); }
  }, [client, handle, beat.beatId]);
  useEffect(() => { void load(); }, [load]);

  const license = offer?.licenses.find(item => item.tier === chosen) ?? offer?.licenses[0];
  const choose = (next: LicenseTier | undefined) => { setNotice(""); setChosen(next); };

  let body: ReactNode;
  if (closed === "failed") body = <Message text="Couldn't load the licenses."><Button variant="primary" onClick={() => { setClosed(null); void load(); }}>Try again</Button></Message>;
  else if (closed === "gone") body = <Message text="This beat isn't for sale any more."><Button onClick={onClose}>Close</Button></Message>;
  else if (offer?.soldExclusive) body = <Message text="Sold exclusive. This beat isn't for sale any more."><Button onClick={onClose}>Close</Button></Message>;
  else if (offer && !license) body = <Message text="This beat isn't for sale right now."><Button onClick={onClose}>Close</Button></Message>;
  else body = <div className="bgb" data-step={chosen && offer ? "pay" : "choose"}>
    <div className="bgb-choose">
      <div className="bgb-beat">{cover ? <img src={cover} alt="" /> : <i />}<div><h2 id="bgb-heading">{offer?.name ?? beat.name}</h2><small>@{handle}</small>{offer?.samples && <small>Contains uncleared samples</small>}</div></div>
      <ul className="bgb-tiers" aria-label="Licenses" aria-busy={!offer}>
        {offer?.licenses.map(item => <li key={item.tier}>
          <button type="button" className="bgb-tier" aria-current={item.tier === license?.tier ? "true" : undefined} onClick={() => choose(item.tier)}>
            <b>{item.name}</b><strong>{money(item.priceMinor)}</strong>
            <small>{filesText(item.files)}</small><small>{limitsLine(item)}</small>
          </button>
        </li>) ?? [0, 1, 2].map(index => <li key={index}><i className="bgb-tier bgb-wait" /></li>)}
      </ul>
      {notice && !chosen && <p className="bgb-notice bgb-narrow" role="status">{notice}</p>}
      <p className="bgb-fine">Prices in US dollars. Paid once.</p>
    </div>
    {offer && license ? <Pay key={license.tier} {...{ client, buyer, handle, offer, license, signedIn, notice, setNotice, leave }} back={() => choose(undefined)}
      refresh={async another => { if (another) setChosen(undefined); await load(); }} /> : <div className="bgb-pay" />}
  </div>;

  return <OverLayer onClose={onClose}>
    <GlassObject size="large" labelledBy="bgb-heading" tint={cover} onClose={onClose}>{body}</GlassObject>
  </OverLayer>;
}

const Message = ({ text, children }: { text: string; children: ReactNode }) => <div className="bgb-message"><p id="bgb-heading" role="status">{text}</p>{children}</div>;

function Pay({ client, buyer, handle, offer, license, signedIn, notice, setNotice, leave, back, refresh }: {
  client: StoreClient; buyer: Pick<BuyerApi, "checkout">; handle: string; offer: Offer; license: License; signedIn: boolean; /** Outlives this panel: a change of price or license brings a new one. */ notice: string;
  setNotice: (text: string) => void; leave: (url: string) => void; back: () => void; refresh: (chooseAnother: boolean) => Promise<void>;
}) {
  const [draft, setDraft] = useState<BuyerDraft>(() => buyerDraft() ?? { legalName: "", email: "", country: guessCountry(offer.buyerCountries) });
  const [accept, setAccept] = useState(false);
  const [deliverNow, setDeliverNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState<{ text?: string; failed?: true } | null>(null);
  const [withAccount, setWithAccount] = useState(signedIn);
  const form = useRef<HTMLFormElement>(null);
  const change = (part: Partial<BuyerDraft>) => { setNotice(""); setDraft(known => ({ ...known, ...part })); };
  const countryClosed = draft.country !== "" && !offer.buyerCountries.includes(draft.country);
  const tax = offer.taxes?.find(({ country }) => country === draft.country), taxMinor = tax && license.taxMinor?.[tax.country];
  const tooLow = tax !== undefined && taxMinor === undefined;
  const payment = { handle, beatId: offer.beatId, tier: license.tier, files: license.files, samples: offer.samples };

  useEffect(() => { setWithAccount(signedIn); }, [signedIn]);
  // Coming back with the browser's own Back, the page is the same one that left: it can pay again.
  useEffect(() => {
    const shown = (event: PageTransitionEvent) => { if (event.persisted) setBusy(false); };
    window.addEventListener("pageshow", shown);
    return () => window.removeEventListener("pageshow", shown);
  }, []);

  function readLicense() {
    setReading({});
    client.terms(handle, offer.beatId, license.tier).then(({ text }) => setReading(open => open && { text }), () => setReading(open => open && { failed: true }));
  }
  function show({ text, field }: Problem) {
    setNotice(text);
    if (field) form.current?.querySelector<HTMLElement>(`[name="${field}"]`)?.focus();
  }

  async function refused(error: unknown, again: ReturnType<typeof startedPurchase>): Promise<void> {
    const { code, detail } = storeRefusal(error);
    switch (code) {
      case "PRICE_CHANGED": await refresh(false); setAccept(false); return show({ text: typeof detail.priceMinor === "number" ? `The price is now ${money(detail.priceMinor)}.` : "The price changed." });
      case "FILES_CHANGED": await refresh(false); setAccept(false); return show({ text: Array.isArray(detail.files) ? `${license.name} now brings: ${filesText(detail.files as FileClass[])}. Accept it again to pay.` : "The files changed. Check them and accept again." });
      case "SAMPLES_CHANGED": await refresh(false); setAccept(false); return show({ text: detail.samples ? "This beat contains uncleared samples. Accept again to pay." : "The license changed. Check it and accept it again." });
      case "TERMS_CHANGED": await refresh(false); setAccept(false); return show({ text: "The license changed. Check it and accept it again." });
      case "NOT_FOR_SALE": await refresh(true); return show({ text: `${license.name} isn't for sale any more. Choose another license.` });
      case "SOLD_EXCLUSIVE": case "NOT_FOUND": return refresh(false);
      // It may be this same buyer, back from the payment page: their own payment is still open.
      case "EXCLUSIVE_UNAVAILABLE": if (again?.same) { setBusy(true); return leave(again.checkoutUrl); }
        return show({ text: again ? "The payment you started before is still holding this exclusive. Try again in half an hour." : "Someone else is buying the exclusive right now. Try again in half an hour, or choose another license." });
      case "COUNTRY_NOT_AVAILABLE": return show(detail.role === "SELLER" ? { text: "This producer can't sell right now." } : { field: "country", text: COUNTRY_CLOSED });
      case "PRICE_TOO_LOW": return refresh(false);
      case "OWN_BEAT": return show({ text: "This is your own beat." });
      case "UNAUTHENTICATED": setWithAccount(false); return show({ field: "email", text: "Your session ended. Add your email to pay without an account." });
      case "INPUT_INVALID": return show(detail.reason === "LEGAL_NAME" ? { field: "legalName", text: "Check your legal name." } : detail.reason === "EMAIL" ? { field: "email", text: "Check your email." }
        : detail.reason === "COUNTRY" ? { field: "country", text: "Check your country." } : { text: "Something is not right. Check your details." });
      case "RATE_LIMITED": return show({ text: "Too many tries. Wait a minute and try again." });
      default: return show({ text: "The payment page didn't open. You weren't charged. Try again." });
    }
  }
  async function pay(event: FormEvent) {
    event.preventDefault();
    if (busy || countryClosed || tooLow) return;
    const problem = missing(draft, accept, withAccount, !tax || deliverNow);
    if (problem) return show(problem);
    setNotice("");
    setBusy(true);
    const again = startedPurchase(payment, draft);
    keepBuyerDraft(draft);
    try {
      const input = { ...payment, priceMinor: license.priceMinor, termsVersion: offer.termsVersion, legalName: draft.legalName.trim(), country: draft.country, ...(tax && { deliverNow }) };
      const order = await (withAccount ? buyer.checkout(input) : client.checkout({ ...input, email: draft.email.trim() }));
      if (!isPaymentUrl(order.checkoutUrl)) throw new Error("payment address");
      rememberPurchase({ ...payment, orderPath: order.orderPath, checkoutUrl: order.checkoutUrl, account: withAccount });
      // The browser's Back from the payment page finds this license open, not the top of the profile.
      if (window.location.pathname + window.location.search !== buyPath(payment)) window.history.pushState(null, "", buyPath(payment));
      leave(order.checkoutUrl); // stays busy until the page is gone
    } catch (error) {
      setBusy(false);
      await refused(error, again);
    }
  }

  if (reading) return <section className="bgb-pay" data-reading="">
    <div className="bgb-pay-head"><Button variant="bare" size={36} icon="back" label="Back to payment" onClick={() => setReading(null)} /><h3>{license.name} license</h3></div>
    {reading.text ? <LicenseText text={reading.text} /> : reading.failed ? <div className="bgb-message"><p role="alert">Couldn't load the license.</p><Button onClick={readLicense}>Try again</Button></div>
      : <p className="bgb-message" role="status">Loading the license…</p>}
  </section>;

  const termsLink = <a href="/store-terms" target="_blank" rel="noopener">Store Terms</a>;
  return <section className="bgb-pay" aria-label={`${license.name} license`}>
    <div className="bgb-pay-head"><Button className="bgb-back" variant="bare" size={36} icon="back" label="All licenses" onClick={back} /><h3>{license.name}</h3><strong>{money(license.priceMinor)}</strong></div>
    <p className="bgb-gist">{filesText(license.files)}<br />{limitsLine(license)}{license.limits.videoStreams === 0 && ", not monetized"}<br />{license.term}{offer.samples && <span className="bgb-narrow">Contains uncleared samples</span>}</p>
    <button type="button" className="bgb-link" onClick={readLicense}>Read the full license</button>
    <form ref={form} noValidate onSubmit={pay}>
      <Field label="Full legal name" placeholder="Full legal name" name="legalName" autoComplete="name" maxLength={120} value={draft.legalName} onChange={legalName => change({ legalName })} />
      {!withAccount && <Field label="Email for your files" placeholder="Email for your files" name="email" type="email" inputMode="email" autoComplete="email" maxLength={254} value={draft.email} onChange={email => change({ email })} />}
      <CountryField value={draft.country} onChange={country => change({ country })} />
      {countryClosed && <p className="bgb-notice" role="status">{COUNTRY_CLOSED}</p>}
      {tooLow && <p className="bgb-notice" role="status">This license costs too little to be sold in {countryName(draft.country)}. Choose another one.</p>}
      {tax && taxMinor !== undefined && <PriceBreakdown bill={{ priceMinor: license.priceMinor, taxName: tax.name, rateBps: tax.rateBps, taxMinor, country: tax.country }} />}
      {license.tier === "EXCLUSIVE" && offer.priorLicenses > 0 && <p className="bgb-fine">{offer.priorLicenses === 1 ? "1 earlier license of this beat stays valid until it ends." : `${offer.priorLicenses} earlier licenses of this beat stay valid until they end.`}</p>}
      <label className="bgb-accept">
        <input type="checkbox" name="accept" checked={accept} onChange={event => { setNotice(""); setAccept(event.target.checked); }} />
        <span>I am at least 18 and I agree to the {license.name} license with @{handle} and the {termsLink}.</span>
      </label>
      {tax && !tooLow && <label className="bgb-accept">
        <input type="checkbox" name="deliverNow" checked={deliverNow} onChange={event => { setNotice(""); setDeliverNow(event.target.checked); }} />
        <span>Give me my files now. I understand I lose my 14-day right to cancel.</span>
      </label>}
      {notice && <p className="bgb-notice" role="alert">{notice}</p>}
      <Button type="submit" variant="primary" size={48} disabled={busy || countryClosed || tooLow}>{busy ? "Opening payment…" : `Pay ${money(license.priceMinor + (taxMinor ?? 0))}`}</Button>
      <p className="bgb-fine">Sold by {offer.seller.name}. Your files are delivered right away, so the sale is final except as the license or the law says.</p>
    </form>
  </section>;
}
