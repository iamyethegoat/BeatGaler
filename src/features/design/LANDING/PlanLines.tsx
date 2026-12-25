import { useEffect, useRef, useState } from "react";
import { getBeatGalerPlanCatalog } from "../../auth/accountApi";
import type { BeatGalerPlanDefinition } from "../../auth/accountTypes";
import { planPrice } from "../../billing/billingPresentation";

/** One line per plan, with the prices the app sells at. They are asked for when the visitor gets near; without an answer nothing is shown. */
export function PlanLines() {
  const [plans, setPlans] = useState<BeatGalerPlanDefinition[]>([]);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!list.current || typeof IntersectionObserver !== "function") return;
    let gone = false;
    const near = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      near.disconnect();
      getBeatGalerPlanCatalog().then(answer => { if (!gone) setPlans(answer); }, () => {});
    }, { rootMargin: "600px" });
    near.observe(list.current);
    return () => { gone = true; near.disconnect(); };
  }, []);
  return <ul ref={list} className="lab-plan-lines" aria-label="Plans">
    {plans.map(plan => {
      const price = planPrice(plan);
      return price && <li key={plan.id}>
        <b>{plan.label}</b>
        <span>{plan.quotas.max_beats === null ? "Unlimited beats" : `${plan.quotas.max_beats} beats`}{plan.entitlements.upload_project && ", with their projects"}</span>
        <span>{price}</span>
      </li>;
    })}
  </ul>;
}
