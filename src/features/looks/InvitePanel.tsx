// Inviting, inside «My profile»: the free months earned so far and the profile pieces inviting unlocks, with how far along they are;
// beside them what inviting gives and the link to copy or share.
// The friend gets a free month for joining; one free month for you for each friend who subscribes (0115); a friend counts once they verify their email and upload 5 beats (0112).
import { useEffect, useState } from "react";
import { Button, Icon } from "../../design-system/components";
import { inviteAddress, inviteUrl } from "./inviteLink";
import { Goal } from "./LookEditor";
import type { InviteState, LockedGoal } from "./looksApi";
import "./looks.css";

/** The goals a friend moves forward (INVITES_*): the pieces inviting unlocks. */
export const isInviteGoal = (goal: LockedGoal) => goal.metric.startsWith("INVITES_");
export const inviteGoals = (locked: readonly LockedGoal[]) => locked.filter(isInviteGoal);

export function InvitePanel({ invite, handle, goals = [] }: { invite: InviteState; handle: string; goals?: readonly LockedGoal[] }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const timer = window.setTimeout(() => setCopied(false), 1800); return () => window.clearTimeout(timer); }, [copied]);
  const url = inviteUrl(handle);
  const copy = () => { void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => setCopied(false)); };
  // The device's own share sheet where there is one (a phone); anywhere else the link is copied. Closing the sheet is not an error.
  const share = () => { if (typeof navigator.share === "function") void navigator.share({ url }).catch(() => undefined); else copy(); };
  const beats = invite.qualify?.beats ?? 5;
  const months = String(Math.min(invite.monthsEarned ?? 0, 99)).padStart(2, "0");
  return (
    <section className="bgl-inv" aria-labelledby="bgl-inv-title">
      <div className="bgl-inv-earned">
        <span className="bgl-inv-label">Months earned</span>
        <div className="bgl-inv-count" role="img" aria-label={`${Number(months)} free ${Number(months) === 1 ? "month" : "months"} earned`}>
          {[...months].map((digit, at) => <b key={at}>{digit}</b>)}
        </div>
        <small className="bgl-inv-numbers">{invite.joined} invited · {invite.paid ?? 0} subscribed</small>
        {goals.length > 0 && <div className="bgl-inv-goals">
          <span className="bgo-label bgl-label">Unlock by inviting</span>
          {goals.map((goal) => <Goal key={goal.milestoneId} goal={goal} row />)}
        </div>}
      </div>
      <div className="bgl-inv-give">
        <h3 id="bgl-inv-title">Refer friends and earn free months</h3>
        <div className="bgl-inv-how">
          <span><Icon name="heart" /></span>
          <div><b>Give a friend a free month</b><small>When they join with your link</small></div>
        </div>
        <div className="bgl-inv-how">
          <span><Icon name="gift" /></span>
          <div><b>You get a free month</b><small>When a friend subscribes</small>
            <small className="bgl-inv-rule">They count once they verify their email and upload {beats} {beats === 1 ? "beat" : "beats"}</small></div>
        </div>
        <div className="bgl-inv-link"><span>{inviteAddress(handle)}</span><Button size={36} onClick={copy}>{copied ? "Copied" : "Copy"}</Button></div>
        <Button variant="primary" size={48} onClick={share}>Share invite</Button>
      </div>
    </section>
  );
}
