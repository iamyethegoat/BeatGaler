// Inviting, inside «My profile», in little room: what was earned so far in one line, what inviting gives, and the link with the one
// way to send it. The friend gets a free month for joining; one free month for you for each friend who subscribes (0115).
import { Button, Icon } from "../../design-system/components";
import { inviteAddress, inviteUrl } from "./inviteLink";
import type { InviteState } from "./looksApi";
import "./invitePanel.css";

/** `onCopy`: the link is copied and said («Link copied»), where the device has no share sheet of its own. */
export function InvitePanel({ invite, handle, onCopy }: { invite: InviteState; handle: string; onCopy: () => void }) {
  // The device's own share sheet where there is one (a phone); anywhere else the link is copied. Closing the sheet is not an error.
  const share = () => { if (typeof navigator.share === "function") void navigator.share({ url: inviteUrl(handle) }).catch(() => undefined); else onCopy(); };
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
        <span className="bg-field bgl-inv-link">{inviteAddress(handle)}</span>
        <Button variant="primary" onClick={share}>Share invite</Button>
      </div>
    </section>
  );
}
