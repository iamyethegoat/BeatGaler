// Plan de la cuenta, catálogo de planes, compra y portal del suscriptor. Una sola copia por galería: la crea el shell y Settings la recibe.
// La compra vive aquí y no en la pantalla de planes para que cerrarla no interrumpa la confirmación de un pago.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { claimBeatGalerBeta, getBeatGalerCurrentPlan, getBeatGalerPlanCatalog } from "../auth/accountApi";
import type { BeatGalerBillingInterval, BeatGalerPlanDefinition, BeatGalerPlanId } from "../auth/accountTypes";
import { failureReason, track } from "../analytics/analytics";
import { usePageReturn } from "../../lib/pageReturn";
import { codeOf } from "../../lib/errorCode";
import { claimPendingBeta, type BetaClaim } from "./betaLink";
import { beatGalerPortalAvailable, openBeatGalerPortal } from "./billingPortal";
import { betaCatalog, planOffer, type CurrentPlan } from "./billingPresentation";
import { awaitPaidPlan, openCheckout, plansEntryOnReturn } from "./checkout";

/** Why a checkout did not open and what to do, by the server's code. */
const CHECKOUT_PROBLEMS: Record<string, string> = {
  BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED: "Use Subscriber management to change your plan.",
  BILLING_OFFER_PRICE_CHANGED: "The price just changed. Check the new price and try again.",
  BILLING_CHECKOUT_UNVERIFIED: "We couldn't check your earlier checkout. Please try again in a minute.",
  BILLING_CHECKOUT_RATE_LIMITED: "Checkout is busy right now. Please try again in a minute.",
  BILLING_CHECKOUT_EMAIL_REJECTED: "Your account email can't be used for payments. Change it in Settings and try again.",
  // Its link never reached anyone, so it cannot have been paid; the server lets go of it after a day.
  BILLING_CHECKOUT_AMBIGUOUS: "Your last checkout didn't open, and you weren't charged. Please try again tomorrow.",
};

export function usePlans(accountId: string) {
  const [current, setCurrent] = useState<CurrentPlan | null>(null);
  const [currentLoading, setCurrentLoading] = useState(true);
  const [currentError, setCurrentError] = useState(false);
  const [catalog, setCatalog] = useState<BeatGalerPlanDefinition[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState(false);
  const [portalAvailable, setPortalAvailable] = useState<boolean | null>(null);
  const [portalBusy, setPortalBusy] = useState(false);
  const [buying, setBuying] = useState<BeatGalerPlanId | null>(null);
  // «confirming»: Polar cobró y se espera al servidor. «active»: el servidor confirmó el plan. «delayed»: sigue sin confirmarlo tras la espera.
  const [payment, setPayment] = useState<"confirming" | "active" | "delayed" | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The answer to the beta link this device kept (a place, full, ended), once it was claimed. */
  const [betaClaim, setBetaClaim] = useState<BetaClaim | null>(null);
  // Vuelta de Polar por redirección: se resuelve una vez, al crear la galería.
  const [returnEntry] = useState(plansEntryOnReturn);
  const paid = useRef<(plan: CurrentPlan) => boolean>((plan) => plan.effective_plan_id !== "free");
  const mounted = useRef(true);

  /** `quiet`: consulta repetida mientras se confirma un pago; no devuelve la pantalla al estado de carga. */
  const refreshCurrent = useCallback(async ({ quiet = false } = {}): Promise<CurrentPlan | null> => {
    if (!quiet) setCurrentLoading(true);
    try {
      const plan = await getBeatGalerCurrentPlan();
      setCurrent(plan); setCurrentError(false);
      return plan;
    } catch {
      if (!quiet) { setCurrent(null); setCurrentError(true); }
      return null;
    } finally { setCurrentLoading(false); }
  }, []);

  const refreshCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try { setCatalog(await getBeatGalerPlanCatalog()); setCatalogError(false); }
    catch { setCatalog([]); setCatalogError(true); }
    finally { setCatalogLoading(false); }
  }, []);

  const refreshPortal = useCallback(async () => {
    try { setPortalAvailable(await beatGalerPortalAvailable()); }
    catch { setPortalAvailable(false); }
  }, []);

  const confirmPayment = useCallback(async () => {
    setPayment("confirming");
    const plan = await awaitPaidPlan(() => refreshCurrent({ quiet: true }), paid.current, () => !mounted.current);
    if (!mounted.current) return;
    setPayment(plan ? "active" : "delayed");
    if (plan) void refreshPortal();
  }, [refreshCurrent, refreshPortal]);

  const buy = useCallback(async (plan: BeatGalerPlanDefinition, interval: BeatGalerBillingInterval = "month") => {
    const price = planOffer(plan, interval);
    if (!price?.offer_id) return;
    setBuying(plan.id); setError(null);
    track("checkout_started", { plan: plan.id, interval });
    try {
      const ended = await openCheckout(accountId, { id: price.offer_id, amountMinor: price.amount_minor });
      track("checkout_ended", { plan: plan.id, interval, outcome: ended });
      if (ended !== "paid") return;
      paid.current = (next) => next.effective_plan_id === plan.id;
      await confirmPayment();
    } catch (e) {
      const code = codeOf(e);
      track("checkout_ended", { plan: plan.id, interval, outcome: "failed", reason: failureReason(e) });
      // The yearly price changed in Polar since the screen loaded: nothing was charged; show the new one.
      if (code === "BILLING_OFFER_PRICE_CHANGED") void refreshCatalog();
      // An earlier checkout was already paid (maybe for another plan): nothing else is sold, its plan is awaited.
      if (code === "BILLING_CHECKOUT_PAYMENT_PROCESSING") {
        paid.current = (next) => next.initial_checkout_allowed === false;
        await confirmPayment();
      } else setError(CHECKOUT_PROBLEMS[String(code)] ?? "Checkout could not be opened. Please try again later.");
    } finally { setBuying(null); }
  }, [accountId, confirmPayment, refreshCatalog]);

  usePageReturn(() => setPortalBusy(false));
  const openPortal = useCallback(async () => {
    setPortalBusy(true); setError(null);
    try { window.location.assign(await openBeatGalerPortal()); }
    catch { setError("Subscriber management could not be opened. Please try again later."); setPortalBusy(false); }
  }, []);

  useEffect(() => {
    mounted.current = true;
    // A beta link kept on this device is claimed first, so the plan read next already has the place.
    void claimPendingBeta((code) => claimBeatGalerBeta(code)).then((claim) => {
      if (!mounted.current) return;
      if (claim) setBetaClaim(claim);
      void (returnEntry?.billingReturn === "checkout" ? confirmPayment() : refreshCurrent());
    });
    return () => { mounted.current = false; };
  }, []);

  // Inside the beta discount window a beta tester sees, and buys at, the beta prices.
  const shownCatalog = useMemo(() => betaCatalog(catalog, current, Date.now()), [catalog, current]);

  return {
    current, currentLoading, currentError, catalog: shownCatalog, catalogLoading, catalogError, portalAvailable, portalBusy, buying, payment, error, returnEntry, betaClaim,
    refreshCurrent, refreshCatalog, refreshPortal, confirmPayment, buy, openPortal,
  };
}

export type Plans = ReturnType<typeof usePlans>;
