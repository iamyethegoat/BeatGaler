import { later } from "../../../components/later";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { inboxSummary, useInboxSummary } from "../inboxSummary";
import { socialView, useSocialView } from "../socialView";
import type { InboxPorts } from "./InboxObject";

export const InboxObject = later(() => import("./InboxObject").then((module) => module.InboxObject));

/** The Inbox over whatever page is open, while the social view says it is open. */
export function InboxLayer(props: InboxPorts) {
  const { inbox } = useSocialView();
  const social = useInboxSummary().status === "on";
  if (!inbox) return null;
  return (
    <ObjectLayer kind="social" onClose={socialView.closeInbox}>
      <InboxObject {...props} social={social} onClose={socialView.closeInbox} onChanged={() => inboxSummary().refresh()} />
    </ObjectLayer>
  );
}
