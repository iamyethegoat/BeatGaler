// The two menus at the ends of the Gallery header: Places (left) and the account (right), with «Upgrade» beside the account
// while a higher plan exists. People and the Inbox work where Galer Cloud has friends on (its Inbox summary answers); elsewhere
// they stay "Coming soon". The Inbox also opens where Galer Cloud has moderation notices for the owner (`notices`).
import { Button, MenuButton } from "../../../design-system/components";
import type { MenuItem } from "../../../design-system/components";
import { soonUnless } from "../../comingSoon";
import { useInboxSummary } from "../../social/inboxSummary";
import { socialView, useSocialView } from "../../social/socialView";
import { ProfileLook } from "../../looks/ProfileLook";
import type { LookLayer } from "../../looks/looksApi";

/** The account's BeatGaler picture in the account button and what the menu offers about it. */
export interface AccountLook {
  layers: readonly LookLayer[];
  /** No profile yet (or left halfway): the dot on the button and «Create profile» in the menu. */ needsProfile: boolean;
  /** New pieces not seen yet: the dot too. */ fresh: boolean;
  onCreate: () => void;
  /** «Invite friends»: copies the invite link and says so. `trail`: how far this month (1/3). */ onInvite?: () => void; inviteTrail?: string | null;
}

/** Places: where the product can take you. */
export function PlacesMenu({ onPublicGallery }: { /** Your gallery as others see it. */ onPublicGallery?: () => void }) {
  const social = useInboxSummary().status === "on";
  const { place } = useSocialView();
  return (
    <MenuButton label="Places" onPick={(id) => { if (id === "public") onPublicGallery?.(); else if (id === "gallery" || id === "people") socialView.go(id); }} items={[
      { id: "gallery", label: "Gallery", icon: "grid", current: place === "gallery" },
      soonUnless(social, { id: "people", label: "People", icon: "people", current: place === "people" }),
      ...(onPublicGallery ? [{ id: "public", label: "Public gallery", icon: "user" } as const] : []),
    ]}>{(open, toggle) => <Button float icon="menu" label="Places" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}</MenuButton>
  );
}

export type AccountAction = "settings" | "logout";
/** The account's corner of a header: «Upgrade» (only with `onUpgrade`, that is while a plan above the current one exists) and
 *  the account button with its menu. One element, so every header that shows the account shows the same corner. */
export function AccountMenu({ onUpgrade, notices = false, moderationUnread = 0, onProfile, onOpen, onAction, look }: {
  /** Opens the plans; absent at the top plan or while the plan is not known. */ onUpgrade?: () => void;
  /** The Inbox has moderation notices to show even where friends are off. */ notices?: boolean;
  moderationUnread?: number;
  /** «My profile»: the window with the picture, the name, the line and the invites. */ onProfile?: () => void;
  /** Phone: the picture opens the profile page; no menu and no «Upgrade» here (both are on that page). */ onOpen?: () => void;
  onAction: (action: AccountAction) => void;
  /** The account's picture, where the server has pictures. */ look?: AccountLook | null;
}) {
  const summary = useInboxSummary();
  const social = summary.status === "on";
  const unread = (social ? summary.unread : 0) + moderationUnread;
  const items: MenuItem[] = [
    ...(look?.needsProfile ? [{ id: "create", label: "Create profile", icon: "user" } as const]
      : onProfile ? [{ id: "profile", label: "My profile", icon: "user" } as const] : []),
    ...(look?.onInvite ? [{ id: "invite", label: "Invite friends", icon: "gift", trail: look.inviteTrail ?? undefined } as const] : []),
    soonUnless(social || notices, { id: "inbox", label: "Inbox", icon: "inbox", trail: unread || undefined, trailTone: "new" }),
    { id: "s1", kind: "separator" },
    { id: "settings", label: "Settings", icon: "gear" },
    { id: "s2", kind: "separator" },
    { id: "logout", label: "Log out", icon: "out" },
  ];
  const pick = (id: string) => {
    if (id === "inbox") { socialView.openInbox(); return; }
    if (id === "profile") { onProfile?.(); return; }
    if (id === "create") { look?.onCreate(); return; }
    if (id === "invite") { look?.onInvite?.(); return; }
    onAction(id as AccountAction);
  };
  /** The account's button: the picture (or the symbol) with its dot. */
  const face = (onClick: () => void, menu?: { "aria-haspopup": "menu"; "aria-expanded": boolean }) => <span className="bgs-account">
    {look && look.layers.length
      ? <button type="button" className="bgl-look-button" aria-label="Account" {...menu} onClick={onClick}><ProfileLook layers={look.layers} size={44} /></button>
      : <Button float icon="user" label="Account" {...menu} onClick={onClick} />}
    {(unread > 0 || look?.needsProfile || look?.fresh) && <i className="bgs-account-dot" aria-label={unread > 0 ? "Unread notices" : look?.needsProfile ? "Create your profile" : "New pieces"} />}
  </span>;
  if (onOpen) return face(onOpen);
  return (<>
    {onUpgrade && <Button float icon="card" onClick={onUpgrade}>Upgrade</Button>}
    <MenuButton label="Account" align="right" onPick={pick} items={items}>
      {(open, toggle) => face(toggle, { "aria-haspopup": "menu", "aria-expanded": open })}
    </MenuButton>
  </>);
}
