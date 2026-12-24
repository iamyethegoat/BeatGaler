// Inviting, inside «My profile», in little room: what was earned so far in one line, what inviting gives, the link to copy or share,
// and the profile pieces inviting unlocks with how far along they are.
// The friend gets a free month for joining; one free month for you for each friend who subscribes (0115).
import { useEffect, useState } from "react";
import { Button, Icon } from "../../design-system/components";
import { inviteAddress, inviteUrl } from "./inviteLink";
import { Goal } from "./LookEditor";
import type { InviteState, LockedGoal } from "./looksApi";
import { SlideRow } from "./SlideRow";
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
  const months = invite.monthsEarned ?? 0;
  return (
    <section className="bgl-inv" aria-labelledby="bgl-inv-title">
      <div className="bgl-inv-head">
        <h3 id="bgl-inv-title">Refer friends and earn free months</h3>
        <small className="bgl-inv-numbers">{months} free {months === 1 ? "month" : "months"} earned · {invite.joined} invited · {invite.paid ?? 0} subscribed</small>
      </div>
      <div className="bgl-inv-hows">
        <div className="bgl-inv-how"><span><Icon name="heart" /></span><div><b>Give a friend a free month</b><small>When they join with your link</small></div></div>
        <div className="bgl-inv-how"><span><Icon name="gift" /></span><div><b>You get a free month</b><small>When a friend subscribes</small></div></div>
      </div>
      <div className="bgl-inv-send">
        <div className="bgl-inv-link"><span>{inviteAddress(handle)}</span><Button size={36} onClick={copy}>{copied ? "Copied" : "Copy"}</Button></div>
        <Button variant="primary" onClick={share}>Share invite</Button>
      </div>
      {goals.length > 0 && <SlideRow label="Unlock by inviting" rowKey="invite-goals" className="bgl-inv-goals">
        {goals.map((goal) => <Goal key={goal.milestoneId} goal={goal} row />)}
      </SlideRow>}
    </section>
  );
}
