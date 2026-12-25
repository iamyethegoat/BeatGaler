import { useEffect, useRef } from "react";

/** The page is shown again as it was left (the browser's own Back from Stripe, PayPal or Polar): whatever was busy leaving is free again. */
export function usePageReturn(onReturn: () => void): void {
  const latest = useRef(onReturn);
  latest.current = onReturn;
  useEffect(() => {
    const shown = (event: PageTransitionEvent) => { if (event.persisted) latest.current(); };
    window.addEventListener("pageshow", shown);
    return () => window.removeEventListener("pageshow", shown);
  }, []);
}
