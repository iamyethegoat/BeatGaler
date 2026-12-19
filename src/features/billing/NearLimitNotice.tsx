// Ola 8 (owner, 19-dic): a quiet notice when the library is close to its plan's limit of beats, with «Upgrade». It uses the
// Gallery's notice pill (floatingNotice.css) and shows once per session; closing it keeps it closed until the next session.
import { useState } from "react";
import { Button, Close } from "../../design-system/components";
import type { CurrentPlan } from "./billingPresentation";
import "../../components/floatingNotice.css";
import "./nearLimit.css";

const KEY = "beatgaler.near-limit-dismissed";
/** From this share of the limit on, the notice shows. */
export const NEAR_LIMIT = 0.8;

export function nearLimit(plan: Pick<CurrentPlan, "quotas"> | null, beats: number | null): { used: number; max: number } | null {
  const max = plan?.quotas.max_beats ?? null;
  if (!max || beats === null || beats < Math.ceil(max * NEAR_LIMIT)) return null;
  return { used: Math.min(beats, max), max };
}

const dismissed = () => { try { return sessionStorage.getItem(KEY) === "1"; } catch { return false; } };

export function NearLimitNotice({ plan, beats, onUpgrade, lifted }: { plan: CurrentPlan | null; beats: number | null; onUpgrade: () => void; lifted?: boolean }) {
  const [closed, setClosed] = useState(dismissed);
  const near = nearLimit(plan, beats);
  if (!near || closed) return null;
  const close = () => { try { sessionStorage.setItem(KEY, "1"); } catch { /* the notice comes back next time, nothing else */ } setClosed(true); };
  const full = near.used >= near.max;
  return (
    <div className={"bg-root bg-floating-notices bgl-near-limit" + (lifted ? " is-lifted" : "")}>
      <p className="bg-floating-notice is-info" role="status">
        <span className="bg-floating-notice-dot" aria-hidden="true" />
        <span className="bg-floating-notice-text">{full ? `Your library is full: ${near.max} beats.` : `${near.used} of ${near.max} beats used.`}</span>
        <Button size={36} variant="primary" onClick={() => { close(); onUpgrade(); }}>Upgrade</Button>
        <Close className="bg-floating-notice-close" variant="bare" size={36} label="Dismiss" onClick={close} />
      </p>
    </div>
  );
}
