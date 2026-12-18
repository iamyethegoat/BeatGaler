// The two menus at the ends of the Gallery header: Places (left) and the account (right). People and the Inbox work where Galer
// Cloud has friends on (its Inbox summary answers); elsewhere they stay "Coming soon". The Inbox also opens where Galer Cloud has
// moderation notices for the owner (`notices`).
import { Button, MenuButton } from "../../../design-system/components";
import type { MenuItem } from "../../../design-system/components";
import { soonUnless } from "../../comingSoon";
import { useInboxSummary } from "../../social/inboxSummary";
import { socialView, useSocialView } from "../../social/socialView";

/** Places: where the product can take you. */
export function PlacesMenu({ onProfile }: { onProfile?: () => void }) {
  const social = useInboxSummary().status === "on";
  const { place } = useSocialView();
  return (
    <MenuButton label="Places" onPick={(id) => { if (id === "profile") onProfile?.(); else if (id === "gallery" || id === "people") socialView.go(id); }} items={[
      { id: "gallery", label: "Gallery", icon: "grid", current: place === "gallery" },
      soonUnless(social, { id: "people", label: "People", icon: "people", current: place === "people" }),
      ...(onProfile ? [{ id: "profile", label: "Profile", icon: "user" } as const] : []),
    ]}>{(open, toggle) => <Button float icon="menu" label="Places" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}</MenuButton>
  );
}

export type AccountAction = "upgrade" | "settings" | "logout";
export function AccountMenu({ canUpgrade, notices = false, moderationUnread = 0, onProfile, onAction }: {
  /** There is a plan above the current one. */ canUpgrade: boolean;
  /** The Inbox has moderation notices to show even where friends are off. */ notices?: boolean;
  moderationUnread?: number;
  onProfile?: () => void;
  onAction: (action: AccountAction) => void;
}) {
  const summary = useInboxSummary();
  const social = summary.status === "on";
  const unread = (social ? summary.unread : 0) + moderationUnread;
  const items: MenuItem[] = [
    ...(onProfile ? [{ id: "profile", label: "My profile", icon: "user" } as const] : []),
    soonUnless(social || notices, { id: "inbox", label: "Inbox", icon: "inbox", trail: unread || undefined, trailTone: "new" }),
    { id: "s1", kind: "separator" },
    ...(canUpgrade ? [{ id: "upgrade", label: "Upgrade", icon: "card" } as const] : []),
    { id: "settings", label: "Settings", icon: "gear" },
    { id: "s2", kind: "separator" },
    { id: "logout", label: "Log out", icon: "out" },
  ];
  const pick = (id: string) => {
    if (id === "inbox") { socialView.openInbox(); return; }
    if (id === "profile") { onProfile?.(); return; }
    onAction(id as AccountAction);
  };
  return (
    <MenuButton label="Account" align="right" onPick={pick} items={items}>
      {(open, toggle) => <span className="bgs-account">
        <Button float icon="user" label="Account" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />
        {unread > 0 && <i className="bgs-account-dot" aria-label="Unread notices" />}
      </span>}
    </MenuButton>
  );
}
