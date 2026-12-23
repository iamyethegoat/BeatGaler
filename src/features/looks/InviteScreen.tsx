// «Invite friends» (the account menu): the free months earned so far, what inviting gives, the profile pieces inviting unlocks and how far
// along they are (the same cards as in the editor), and the link to copy or share.
// The friend gets a free month for joining; one free month for you for each friend who subscribes (0115); a friend counts once they verify their email and upload 5 beats (0112).
import { useEffect, useState } from "react";
import { Button, Icon } from "../../design-system/components";
import { inviteAddress } from "./inviteLink";
import { Goal } from "./LookEditor";
import type { InviteState, LockedGoal } from "./looksApi";
import { SlideRow } from "./SlideRow";
import "./looks.css";

/** The goals a friend moves forward (INVITES_*): the pieces inviting unlocks. */
export const inviteGoals = (locked: readonly LockedGoal[]) => locked.filter((goal) => goal.metric.startsWith("INVITES_"));

export function InviteScreen({ invite, handle, goals = [] }: { invite: InviteState; handle: string; goals?: readonly LockedGoal[] }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const timer = window.setTimeout(() => setCopied(false), 1800); return () => window.clearTimeout(timer); }, [copied]);
  const address = inviteAddress(handle);
  const url = `https://${address}`;
  const copy = () => { void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => setCopied(false)); };
  // The device's own share sheet where there is one (a phone); anywhere else the link is copied. Closing the sheet is not an error.
  const share = () => { if (typeof navigator.share === "function") void navigator.share({ url }).catch(() => undefined); else copy(); };
  const beats = invite.qualify?.beats ?? 5;
  const months = String(Math.min(invite.monthsEarned ?? 0, 99)).padStart(2, "0");
  return (
    <div className="bgl-inv">
      <span className="bgl-inv-label">Months earned</span>
      <div className="bgl-inv-count" role="img" aria-label={`${Number(months)} free ${Number(months) === 1 ? "month" : "months"} earned`}>
        {[...months].map((digit, at) => <b key={at}>{digit}</b>)}
      </div>
      <h2 id="bgl-inv-title">Refer friends and earn free months</h2>
      <div className="bgl-inv-how">
        <span><Icon name="heart" /></span>
        <div><b>Give a friend a free month</b><small>When they join with your link</small></div>
      </div>
      <div className="bgl-inv-how">
        <span><Icon name="gift" /></span>
        <div><b>You get a free month</b><small>When a friend subscribes</small>
          <small className="bgl-inv-rule">They count once they verify their email and upload {beats} {beats === 1 ? "beat" : "beats"}</small></div>
      </div>
      <small className="bgl-inv-numbers">{invite.joined} invited · {invite.paid ?? 0} subscribed</small>
      {goals.length > 0 && <div className="bgl-inv-goals">
        <span className="bgo-label bgl-label">Unlock by inviting</span>
        <SlideRow label="Unlock by inviting" rowKey="invite-unlock">{goals.map((goal) => <Goal key={goal.milestoneId} goal={goal} />)}</SlideRow>
      </div>}
      <div className="bgl-inv-link"><span>{address}</span><Button size={36} onClick={copy}>{copied ? "Copied" : "Copy"}</Button></div>
      <Button variant="primary" size={48} onClick={share}>Share invite</Button>
    </div>
  );
}
