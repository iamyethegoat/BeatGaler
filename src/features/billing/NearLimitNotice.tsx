// Ola 8 (owner, 19-dic): a quiet notice when the library is close to its plan's limit of beats, with «Upgrade». It uses the
// Gallery's notice pill (floatingNotice.css) and shows once per session; closing it keeps it closed until the next session.
// The same pill tells a beta tester that the beta is ending, and then that the beta discount is running (owner, 23-dic).
import { useState } from "react";
import { Button, Close } from "../../design-system/components";
import { betaDate } from "./betaLink";
import { betaPhase, type CurrentPlan } from "./billingPresentation";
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

/** What a beta tester is told near the end of the beta and while the beta discount can be used; null the rest of the time. */
export function betaNotice(plan: Pick<CurrentPlan, "beta" | "base_plan_id"> | null, now: number): { id: string; text: string } | null {
  const phase = betaPhase(plan, now);
  if (phase === "ending") return { id: "beta-ending", text: `Your beta ends ${betaDate(plan!.beta!.ends_at, false)} — then 70% off your first year, billed yearly` };
  if (phase === "discount") return { id: "beta-discount", text: `70% off your first year, billed yearly — ends ${betaDate(plan!.beta!.discount_until - 1, false)}` };
  return null;
}

const dismissed = (key: string) => { try { return sessionStorage.getItem(key) === "1"; } catch { return false; } };

/** `now`: the instant the beta's calendar is read at (tests set it). */
export function NearLimitNotice({ plan, beats, onUpgrade, lifted, now = Date.now() }: { plan: CurrentPlan | null; beats: number | null; onUpgrade: () => void; lifted?: boolean; now?: number }) {
  const [closed, setClosed] = useState<readonly string[]>([]);
  const beta = betaNotice(plan, now);
  const near = nearLimit(plan, beats);
  // One pill at a time: the beta's, which has a date, before the limit's; a dismissed one leaves its place to the other.
  const notice = [
    beta && { key: `${KEY}.${beta.id}`, text: beta.text, action: "See plans" },
    near && { key: KEY, text: near.used >= near.max ? `Your library is full: ${near.max} beats.` : `${near.used} of ${near.max} beats used.`, action: "Upgrade" },
  ].find((item) => item && !closed.includes(item.key) && !dismissed(item.key));
  if (!notice) return null;
  const close = () => { try { sessionStorage.setItem(notice.key, "1"); } catch { /* the notice comes back next time, nothing else */ } setClosed((keys) => [...keys, notice.key]); };
  return (
    <div className={"bg-root bg-floating-notices bgl-near-limit" + (lifted ? " is-lifted" : "")}>
      <p className="bg-floating-notice is-info" role="status">
        <span className="bg-floating-notice-dot" aria-hidden="true" />
        <span className="bg-floating-notice-text">{notice.text}</span>
        <Button size={36} variant="primary" onClick={() => { close(); onUpgrade(); }}>{notice.action}</Button>
        <Close className="bg-floating-notice-close" variant="bare" size={36} label="Dismiss" onClick={close} />
      </p>
    </div>
  );
}
