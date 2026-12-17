// The two menus at the ends of the Gallery header: Places (left) and the account (right).
import { Button, MenuButton } from "../../../design-system/components";
import type { MenuItem } from "../../../design-system/components";
import { soonItem } from "../../comingSoon";

/** Places: where the product can take you. Only the Gallery exists today. */
export function PlacesMenu() {
  return (
    <MenuButton label="Places" items={[
      { id: "gallery", label: "Gallery", icon: "grid", current: true },
      soonItem("people", { id: "people", label: "People", icon: "people" }),
      soonItem("profile", { id: "profile", label: "Profile", icon: "user" }),
    ]}>{(open, toggle) => <Button float icon="menu" label="Places" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}</MenuButton>
  );
}

export type AccountAction = "upgrade" | "settings" | "logout";
export function AccountMenu({ canUpgrade, onAction, onInbox }: {
  /** There is a plan above the current one. */ canUpgrade: boolean;
  onAction: (action: AccountAction) => void;
  onInbox?: () => void;
}) {
  const inbox: MenuItem = { id: "inbox", label: "Inbox", icon: "inbox" };
  const items: MenuItem[] = [
    soonItem("profile", { id: "profile", label: "My profile", icon: "user" }),
    onInbox ? inbox : soonItem("inbox", inbox),
    { id: "s1", kind: "separator" },
    ...(canUpgrade ? [{ id: "upgrade", label: "Upgrade", icon: "card" } as const] : []),
    { id: "settings", label: "Settings", icon: "gear" },
    { id: "s2", kind: "separator" },
    { id: "logout", label: "Log out", icon: "out" },
  ];
  const pick = (id: string) => {
    if (id === "inbox") { onInbox?.(); return; }
    if (id === "profile") return;
    onAction(id as AccountAction);
  };
  return (
    <MenuButton label="Account" align="right" onPick={pick} items={items}>
      {(open, toggle) => <Button float icon="user" label="Account" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
    </MenuButton>
  );
}
