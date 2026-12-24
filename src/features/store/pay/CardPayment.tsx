// Paying where the buyer owes a tax: the price in three lines, one card and one button. Behind it there are two charges (the license, in the
// producer's account, and the tax, in the platform's): the server makes them and says how it goes; here we only write the card, open the bank's
// confirmation when it asks for one, and ask again. Coming back to this page picks the payment up where it was.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "../../../design-system/components";
import { countries } from "../countries";
import { money } from "../licenses";
import { storeRefusal } from "../storeClient";
import { loadStripe, type StripeElements, type Stripe } from "./stripeJs";
import "./cardPayment.css";

/** `country`: the one the buyer declared. */
export interface TaxedBill { priceMinor: number; taxName: string; rateBps: number; taxMinor: number; country: string }
/** The server's answer (`view`, cloud-server/store/tax-payment.js). `account`: the producer's, or null for a payment of the platform. */
export interface CardPaymentState { status: "CARD" | "ACTION" | "WAITING" | "PAID" | "CLOSED"; problem: string | null; action: { clientSecret: string; account: string | null } | null }
export interface CardPaymentApi { pay(cardId: string): Promise<CardPaymentState>; resume(): Promise<CardPaymentState> }

const nameOf = (country: string) => countries([country])[0].name;

/** What the license costs, its tax and the total. */
export function PriceBreakdown({ bill }: { bill: TaxedBill }) {
  return <dl className="bgb-bill">
    <div><dt>License</dt><dd>{money(bill.priceMinor)}</dd></div>
    <div><dt>{bill.taxName} <small>{bill.rateBps / 100}% · {nameOf(bill.country)}</small></dt><dd>{money(bill.taxMinor)}</dd></div>
    <div><dt>Total</dt><dd>{money(bill.priceMinor + bill.taxMinor)}</dd></div>
  </dl>;
}

function problemText(problem: string | null, country: string): string {
  switch (problem) {
    case null: return "";
    case "CARD_COUNTRY": return `Use a card issued in ${nameOf(country)}. You weren't charged. If you live in another country, start again and choose it.`;
    case "CARD_DECLINED": return "Your bank declined the payment. You weren't charged. Try again or use another card.";
    case "CARD_INVALID": return "This card can't be used here. You weren't charged. Try another one.";
    case "CAPTURE_FAILED": case "LICENSE_RELEASED": return "The payment couldn't be completed. If you see a charge, it's on its way back to your card.";
    case "LICENSE_REFUNDED": return "The payment was returned to your card.";
    default: return "The payment didn't go through. You weren't charged. Try again.";
  }
}

const ASK_AGAIN_MS = 2_000, SLOW_MS = 40_000, LOST_MAX = 5;
type Phase = "opening" | "card" | "paying" | "bank" | "lost" | "noform" | "paid" | "closed";

export function CardPayment({ bill, seller, publishableKey, api, onPaid }: {
  bill: TaxedBill; /** Who the license is paid to. */ seller: string; publishableKey: string; api: CardPaymentApi; onPaid: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("opening");
  const [notice, setNotice] = useState("");
  const [slow, setSlow] = useState(false);
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0); // of loading the form
  const host = useRef<HTMLDivElement>(null);
  const card = useRef<{ stripe: Stripe; elements: StripeElements } | null>(null);
  const turn = useRef(0); // whoever is following the payment: only the last one speaks
  const sending = useRef(false);
  const given = useRef({ api, onPaid }); // a new object from the page does not start over
  useEffect(() => { given.current = { api, onPaid }; });
  const { country, priceMinor, taxMinor } = bill;

  /** Follows the payment until it needs the buyer or it is over. */
  const follow = useCallback(async (first: Promise<CardPaymentState>) => {
    const mine = ++turn.current, live = () => mine === turn.current;
    const since = Date.now();
    let next = first, lost = 0, confirmed = "";
    const again = async () => { await new Promise(done => window.setTimeout(done, ASK_AGAIN_MS)); setSlow(Date.now() - since > SLOW_MS); next = given.current.api.resume(); };
    const stop = (to: Phase, text = "") => { setPhase(to); setNotice(text); };
    setNotice("");
    setSlow(false);
    for (;;) {
      let state: CardPaymentState;
      try { state = await next; } catch (error) {
        if (!live()) return;
        const { status } = storeRefusal(error);
        if (status === 404) return stop("closed", "This payment isn't open any more.");
        if (status === 429) return stop("card", "Too many tries. Wait a minute and try again.");
        // The answer got lost, not the payment: it is asked about, never sent again.
        if (++lost >= LOST_MAX) return stop("lost");
        await again();
        if (!live()) return;
        continue;
      }
      if (!live()) return;
      lost = 0;
      if (state.status === "PAID") { stop("paid"); return given.current.onPaid(); }
      if (state.status === "CLOSED") return stop("closed", problemText(state.problem, country));
      if (state.status === "CARD") return stop("card", problemText(state.problem, country));
      if (state.action) {
        const { clientSecret, account } = state.action;
        if (clientSecret === confirmed) return stop("bank"); // it was opened and nothing changed: the buyer decides when to try again
        confirmed = clientSecret;
        try {
          const open = await loadStripe();
          await open(publishableKey, account ? { stripeAccount: account } : undefined).handleNextAction({ clientSecret });
        } catch { return live() ? stop("bank") : undefined; }
        next = given.current.api.resume();
      } else await again();
      if (!live()) return;
    }
  }, [country, publishableKey]);

  useEffect(() => {
    void follow(given.current.api.resume());
    return () => { turn.current += 1; };
  }, [follow]);

  // The form loads the first time a card is needed, and stays while paying: after a declined card it is still there, as it was.
  const form = phase === "card" || phase === "paying";
  useEffect(() => {
    if (!form) return;
    let element: ReturnType<StripeElements["create"]> | null = null, open = true;
    const failed = () => { if (open) setPhase("noform"); };
    loadStripe().then(openStripe => {
      if (!open || !host.current) return;
      const stripe = openStripe(publishableKey);
      const elements = stripe.elements({ mode: "payment", amount: priceMinor + taxMinor, currency: "usd", paymentMethodCreation: "manual", allowedPaymentMethodTypes: ["card"], locale: "en", appearance: appearance() });
      element = elements.create("payment", { layout: "tabs", wallets: { applePay: "never", googlePay: "never", link: "never" }, terms: { card: "never" }, defaultValues: { billingDetails: { address: { country } } } });
      element.on("ready", () => { if (open) setReady(true); });
      element.on("loaderror", failed);
      element.mount(host.current);
      card.current = { stripe, elements };
    }).catch(failed);
    return () => { open = false; setReady(false); card.current = null; element?.destroy(); };
  }, [form, attempt, publishableKey, priceMinor, taxMinor, country]);

  async function pay(event: FormEvent) {
    event.preventDefault();
    if (phase !== "card" || !ready || !card.current || sending.current) return;
    const { stripe, elements } = card.current, mine = turn.current;
    sending.current = true;
    setPhase("paying");
    setNotice("");
    // What is missing in the card, the form itself says it, next to the field.
    const refused = (error?: { type?: string; message?: string }) => { if (mine === turn.current) { setPhase("card"); setNotice(error?.type === "validation_error" ? "" : error?.message ?? "Check your card and try again."); } };
    try {
      const { error } = await elements.submit();
      if (error) return refused(error);
      const { paymentMethod, error: unusable } = await stripe.createPaymentMethod({ elements });
      if (!paymentMethod) return refused(unusable);
      if (mine === turn.current) await follow(api.pay(paymentMethod.id));
    } catch { refused(); } finally { sending.current = false; }
  }

  const total = money(priceMinor + taxMinor);
  if (phase === "paid") return null; // the order's page takes it from here
  if (phase === "closed") return <p className="bgb-bill-say" role="status">{notice || problemText("", country)}</p>;
  return <form className="bgb-card" noValidate aria-label="Payment" onSubmit={pay}>
    <PriceBreakdown bill={bill} />
    {phase === "opening" && <p className="bgb-bill-say" role="status">Opening your payment…</p>}
    {form && <div className="bgb-card-form" aria-busy={!ready || phase === "paying"}><div ref={host} /></div>}
    {notice && <p className="bgb-bill-say" role="alert">{notice}</p>}
    {form && <Button type="submit" variant="primary" size={48} disabled={!ready || phase === "paying"}>{phase === "paying" ? "Paying…" : `Pay ${total}`}</Button>}
    {phase === "paying" && slow && <p className="bgb-bill-say" role="status">It's taking longer than usual. You can close this page: we'll email you when it's done.</p>}
    {phase === "bank" && <>
      <p className="bgb-bill-say" role="alert">Your bank wants to confirm it's you. You haven't been charged yet.</p>
      <Button variant="primary" size={48} onClick={() => { setPhase("paying"); void follow(api.resume()); }}>Confirm with your bank</Button>
    </>}
    {phase === "lost" && <>
      <p className="bgb-bill-say" role="alert">We lost the connection. Your payment may have gone through: check before paying again.</p>
      <Button variant="primary" size={48} onClick={() => { setPhase("opening"); void follow(api.resume()); }}>Check my payment</Button>
    </>}
    {phase === "noform" && <>
      <p className="bgb-bill-say" role="alert">The card form didn't load. Check your connection or your ad blocker.</p>
      <Button variant="primary" size={48} onClick={() => { setAttempt(count => count + 1); setPhase("card"); }}>Try again</Button>
    </>}
    <p className="bgb-bill-fine">You'll see two charges: {money(priceMinor)} to {seller} for the license and {money(taxMinor)} to BeatGaler for the {bill.taxName}. Card details go straight to Stripe.</p>
  </form>;
}

/** The form lives in a frame of Stripe's, which cannot read our tokens and takes only solid colours: these are the ones of tokens.css over the page. */
function appearance(): Record<string, unknown> {
  const light = document.documentElement.dataset.theme === "light";
  const [text, soft, fill, danger, ring] = light ? ["#16161a", "#55565c", "#dfe1e5", "#cf3529", "#9c9da1"] : ["#f5f5f5", "#b6b6b6", "#1f1f20", "#ff6b61", "#5e5e5f"];
  return {
    theme: light ? "stripe" : "night", labels: "above",
    variables: { colorPrimary: text, colorBackground: fill, colorText: text, colorTextSecondary: soft, colorTextPlaceholder: soft, colorDanger: danger, borderRadius: "16px", spacingUnit: "4px", fontSizeBase: "16px",
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--bg-font").trim() || "system-ui, sans-serif" },
    rules: { ".Input": { border: "0", boxShadow: "none", padding: "14px 16px" }, ".Input:focus": { border: "0", boxShadow: `0 0 0 2px ${ring}` }, ".Input--invalid": { boxShadow: `0 0 0 2px ${danger}` }, ".Label": { fontSize: "13px", color: soft } },
  };
}
