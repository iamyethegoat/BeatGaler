// Pantalla de planes (plan de lanzamiento comercial, O1-5 a O1-7): la única de la aplicación. Vive en la sección «Plan» de Settings y a ella llegan
// el botón Upgrade junto a la foto, el límite de beats, el bloqueo de PROJECT y la vuelta del pago.
import React, { useEffect, useState } from "react";
import { Button, Icon, List, Row, Segmented } from "../../design-system/components";
import { Pane } from "../../components/settingsParts";
import type { BeatGalerBillingInterval, BeatGalerPlanDefinition, BeatGalerPlanId } from "../auth/accountTypes";
import { track } from "../analytics/analytics";
import { planFeatures, planIsBest, planLine, planDiscount, planOffer, planPrice, planPriceParts, planStatus, yearlyAvailable } from "./billingPresentation";
import type { PlansEntry } from "./checkout";
import type { Plans } from "./usePlans";

interface Props {
  plans: Plans;
  entry: PlansEntry;
  /** Why the plans were opened without asking for them (beat limit, PROJECT locked…): shown above the plans. */
  reason?: React.ReactNode;
}

const CurrentTag = () => <em className="bgst-tag">Current plan</em>;
const INTERVALS = [{ value: "month", label: "Monthly" }, { value: "year", label: "Yearly" }] as const;

export default function PlansView({ plans, entry, reason }: Props) {
  const { current, currentLoading, currentError, catalog, catalogLoading, catalogError, portalAvailable, portalBusy, buying, payment, error } = plans;
  // The lower plan whose card is saying what changing to it means, before leaving for the subscriber portal.
  const [confirming, setConfirming] = useState<BeatGalerPlanId | null>(null);
  // Monthly / Yearly shows where Galer Cloud sells a yearly price. A yearly subscriber opens on Yearly, and so does whoever has a
  // discount with a last day on a yearly price (a beta tester); everyone else on Monthly.
  const yearly = yearlyAvailable(catalog);
  const [chosen, setChosen] = useState<BeatGalerBillingInterval | null>(null);
  const interval: BeatGalerBillingInterval = !yearly ? "month" : chosen ?? (current?.access?.billing.interval === "year" || catalog.some(plan => planOffer(plan, "year")?.discount_until) ? "year" : "month");
  useEffect(() => { track("plans_viewed", { source: entry.source }); }, []);
  const notice = (text: string, action?: React.ReactNode, alert = false) => <div role={alert ? "alert" : "status"} className="bgst-notice"><span>{text}</span>{action}</div>;
  // A subscriber changes or cancels in the provider's portal: checkout is only for a first purchase.
  const subscriber = current?.initial_checkout_allowed === false;
  const manage = subscriber && portalAvailable && !currentError;
  const paidPlans = catalog.filter(plan => plan.id !== "free");
  const free = catalog.find(plan => plan.id === "free");
  const currentIsFree = current?.effective_plan_id === "free";
  // The current plan is marked once: on its card, or on its own row when no card shows it (Free, or the catalog did not load).
  const currentOnCard = !!current && paidPlans.some(plan => plan.id === current.effective_plan_id);
  const status = current && !currentError ? planStatus(current, catalog) : [];
  const holdsLess = (plan: BeatGalerPlanDefinition) => !!current && plan.quotas.max_beats !== null && (current.quotas.max_beats === null || plan.quotas.max_beats < current.quotas.max_beats);
  const portal = (label: string, best = false) =>
    <Button size={48} variant={best ? "primary" : "normal"} disabled={portalBusy} onClick={() => void plans.openPortal()}>{portalBusy ? "Opening…" : label}</Button>;

  return (
    <Pane title="Make more room for your music"
      action={yearly && <Segmented size={36} label="Billing" options={INTERVALS} value={interval} onChange={setChosen} />}>
      {payment === "confirming" && notice("Payment received. Confirming your plan…")}
      {payment === "active" && current && notice(`${current.label} is active.`)}
      {payment === "delayed" && notice("Your payment is still being confirmed. Your plan updates as soon as it is.",
        <Button size={36} onClick={() => void plans.confirmPayment()}>Refresh status</Button>)}
      {entry.billingReturn === "portal" && notice("Subscriber management returned. Changes can take a moment to show here.",
        <Button size={36} onClick={() => { void plans.refreshCurrent(); void plans.refreshPortal(); }}>Refresh status</Button>)}
      {currentError && notice("Plan unavailable. Retry to check your access.", <Button size={36} onClick={() => void plans.refreshCurrent()}>Retry</Button>, true)}
      {subscriber && !currentError && portalAvailable === false && notice("Subscriber management is currently unavailable.")}
      {reason}

      {paidPlans.length > 0 && <div className="bgst-plans">
        {paidPlans.map(plan => {
          const isCurrent = current?.effective_plan_id === plan.id;
          const best = planIsBest(plan);
          const line = planLine(plan);
          const price = planPriceParts(plan, interval);
          // A Polar discount on this price: its full price struck through and the saving, as Polar's payment page shows them.
          const discount = planDiscount(plan, interval);
          // A plan held as a gift (a beta place, a free month) is not sold while it lasts, nor is a smaller one: it would add nothing.
          // Unless its price has a discount that ends first.
          const held = !subscriber && !discount?.ends && (isCurrent || holdsLess(plan));
          const canCheckout = !currentError && current?.initial_checkout_allowed === true && plan.checkout_available === true && !!planOffer(plan, interval)?.offer_id;
          return (
            <div key={plan.id} className="bgst-plan bg-dark" data-plan={plan.id} data-best={best ? "" : undefined}>
              {best && <div className="bgst-plan-light" aria-hidden="true"><i /><i /><i /></div>}
              <b>{isCurrent ? <><span data-testid="settings-current-plan">{plan.label}</span><CurrentTag /></> : plan.label}</b>{line && <span>{line}</span>}
              {price && <div className="bgst-price"><b>{price.currency && <small>{price.currency} </small>}{price.amount}</b>{price.per && <small>{" "}{price.per}</small>}</div>}
              {price?.billed && <span className="bgst-plan-billed">{price.billed}</span>}
              {discount && <span className="bgst-plan-saving"><s aria-label={`Full price ${discount.before}`}>{discount.before}</s><b>Save {discount.saving}</b>{interval === "year" ? (discount.firstYear ? " the first year" : " a year") : " a month"}{discount.ends && ` — ends ${discount.ends}`}</span>}
              <ul>{planFeatures(plan).map(feature => <li key={feature}><Icon name="check" />{feature}</li>)}</ul>
              {isCurrent && status.length > 0 && <p className="bgst-plan-note">{status.join(" · ")}</p>}
              {isCurrent && subscriber ? manage && portal("Manage subscription", best)
              : held ? null
              : subscriber ? manage && (confirming === plan.id ? <>
                <p className="bgst-plan-note">Your beats and PROJECT files stay. Over the new beat limit, adding beats pauses until you are below it.</p>
                <div className="bgst-plan-actions">{portal("Continue", best)}<Button size={48} onClick={() => setConfirming(null)}>Cancel</Button></div>
              </> : holdsLess(plan) ? <Button size={48} onClick={() => setConfirming(plan.id)}>Change plan</Button> : portal("Change plan", best))
              // First purchase. Without the current plan nothing can be bought: while it loads the choice waits, after an error only Retry is offered.
              : (current || currentLoading) && <Button size={48} variant={best ? "primary" : "normal"} disabled={!canCheckout || buying !== null || payment === "confirming"} onClick={() => void plans.buy(plan, interval)}>
                {buying === plan.id ? "Opening…" : current && !canCheckout ? "Checkout unavailable" : `Get ${plan.label}`}
              </Button>}
            </div>
          );
        })}
      </div>}

      {catalog.length === 0 && <div role={catalogError ? "alert" : undefined} className="bgst-notice">
        <span>{catalogLoading ? "Loading plans…" : "Plan catalog unavailable. Prices and checkout cannot be shown."}</span>
        {catalogError && <Button size={36} onClick={() => void plans.refreshCatalog()}>Retry</Button>}
      </div>}

      {((current && !currentOnCard) || (free && !currentIsFree)) && <List>
        {current && !currentOnCard && <Row hover={false}
          title={<><span data-testid="settings-current-plan">{current.label}</span><CurrentTag /></>}
          note={[...status, ...(free && currentIsFree ? planFeatures(free) : [])].join(" · ") || undefined}
          meta={(free && currentIsFree && planPrice(free)) || undefined}
          end={manage ? <Button size={36} disabled={portalBusy} onClick={() => void plans.openPortal()}>{portalBusy ? "Opening…" : "Manage subscription"}</Button> : undefined} />}
        {free && !currentIsFree && <Row hover={false} title={free.label} note={planFeatures(free).join(" · ")} meta={planPrice(free) ?? undefined} />}
      </List>}

      {error && <div role="alert" className="bgst-notice" data-tone="error">{error}</div>}
    </Pane>
  );
}
