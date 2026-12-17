// The two menus at the ends of the Gallery header: Places (left) and the account (right). People and the Inbox work where Galer
// Cloud has friends on (its Inbox summary answers); elsewhere they stay "Coming soon". The Inbox also opens where Galer Cloud has
// moderation notices for the owner (`notices`).
import { Button, MenuButton } from "../../../design-system/components";
import type { MenuItem } from "../../../design-system/components";
import { soonItem, soonUnless } from "../../comingSoon";
import { useInboxSummary } from "../../social/inboxSummary";
import { socialView, useSocialView } from "../../social/socialView";

/** Places: where the product can take you. */
export function PlacesMenu() {
  const social = useInboxSummary().status === "on";
  const { place } = useSocialView();
  return (
    <MenuButton label="Places" onPick={(id) => { if (id === "gallery" || id === "people") socialView.go(id); }} items={[
      { id: "gallery", label: "Gallery", icon: "grid", current: place === "gallery" },
      soonUnless(social, { id: "people", label: "People", icon: "people", current: place === "people" }),
      soonItem("profile", { id: "profile", label: "Profile", icon: "user" }),
    ]}>{(open, toggle) => <Button float icon="menu" label="Places" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}</MenuButton>
  );
}

export type AccountAction = "upgrade" | "settings" | "logout";
export function AccountMenu({ canUpgrade, notices = false, onAction }: {
  /** There is a plan above the current one. */ canUpgrade: boolean;
  /** The Inbox has moderation notices to show even where friends are off. */ notices?: boolean;
  onAction: (action: AccountAction) => void;
}) {
  const summary = useInboxSummary();
  const social = summary.status === "on";
  const items: MenuItem[] = [
    soonItem("profile", { id: "profile", label: "My profile", icon: "user" }),
    soonUnless(social || notices, { id: "inbox", label: "Inbox", icon: "inbox", trail: summary.unread || undefined, trailTone: "new" }),
    { id: "s1", kind: "separator" },
    ...(canUpgrade ? [{ id: "upgrade", label: "Upgrade", icon: "card" } as const] : []),
    { id: "settings", label: "Settings", icon: "gear" },
    { id: "s2", kind: "separator" },
    { id: "logout", label: "Log out", icon: "out" },
  ];
  const pick = (id: string) => {
    if (id === "inbox") { socialView.openInbox(); return; }
    // "profile" is not wired yet (COMING_SOON).
    if (id === "profile") return;
    onAction(id as AccountAction);
  };
  return (
    <MenuButton label="Account" align="right" onPick={pick} items={items}>
      {(open, toggle) => <span className="bgs-account">
        <Button float icon="user" label="Account" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />
        {social && summary.unread > 0 && <i className="bgs-account-dot" aria-label="Unread notices" />}
      </span>}
    </MenuButton>
  );
}
