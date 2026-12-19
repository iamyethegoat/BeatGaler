// The Gallery header (approved desktop design): Places · tags · search · sort · Select · account, floating over the
// gallery, with the veil that comes in when the gallery scrolls under it.
import { memo, useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import TagNavigation, { type FixedTag } from "./TagNavigation";
import { Button } from "../../../design-system/components";
import { GalleryTools } from "../../library/shell/GalleryTools";
import { AccountMenu, PlacesMenu } from "../../library/shell/HeaderMenus";
import { InboxLayer } from "../../social/inbox/InboxObject";
import { PeoplePlace } from "../../social/people/PeoplePlace";
import { useSocialView } from "../../social/socialView";
import type { SortKey } from "../../library/librarySelectors";
import type { CatalogOrder } from "../../library/catalog/catalogApi";
import type { Beat } from "../../../types";
import "../shared/tokens.css";
import "./gallery.css";
import "./product-gallery.css";
import "../../../design-system/tokens.css";
import "../../../design-system/system.css";
import "../../library/shell/shell.css";

export interface GalleryChromeScope {
  acquireInbox?: import("../../social/inbox/useInboxPlayer").AcquireInbox;
  inboxFile?: import("../../social/inbox/useInboxPlayer").InboxFile;
  onSaveCopy?: (target: import("../../library/catalog/catalogCommandsApi").CatalogCopyTarget) => Promise<import("../../library/catalog/catalogCopies").SaveCopyResult>;
  pauseGallery?: () => void;
  /** Ola 6: answers Cowork invitations in the Inbox; null without the server's cowork capability. */
  cowork?: import("../../library/catalog/catalogCoworkApi").CatalogCoworkApi | null;
  /** Asks the Gallery again for its beats and tags (an invitation accepted in the Inbox). */
  refreshShared?: () => void;
  includedTags: ReadonlySet<string>;
  excludedTags: ReadonlySet<string>;
  allTags: readonly string[];
  tagColors: Record<string, string>;
  handleTagClick: (tag: string, event: { altKey: boolean }) => void;
  clearTagFilters: () => void;
  openTagRename: (tag: string) => void;
  search: string;
  setSearch: (search: string) => void;
  sortBy: SortKey;
  sortOrder: CatalogOrder;
  setSortBy: (sort: SortKey, order: CatalogOrder) => void;
  selectMode: boolean;
  finishSelection: () => void;
  toggleSelection: (beat: Beat | null, shiftKey: boolean, displayedBeats: Beat[]) => void;
  displayedBeats: Beat[];
  setShowSettings: (show: boolean) => void;
  handleDisconnectTelegramAccount: () => void;
  /** Abre la pantalla de planes. Ausente cuando no hay un plan superior al actual. */
  openUpgrade?: () => void;
  /** Ola 4: the owner's moderation notices, rows of the Inbox. Absent where Galer Cloud has no reports. */
  inboxNotices?: ReactNode[];
  moderationUnread?: number;
  onProfile?: () => void;
  /** Ola 8: the account's picture in the account button and its menu items. */
  accountLook?: import("../../library/shell/HeaderMenus").AccountLook | null;
  /** Ola 4: an open folder. Back to the Gallery takes the place of the Places menu. */
  onBack?: () => void;
  /** Ola 6: the fixed «Shared» tag of the mixed Gallery; absent without shared beats (or without Cowork). */
  sharedTag?: FixedTag | null;
}

/** The veil is fully in after this much scroll, so at rest nothing is covered. */
const VEIL_SCROLL = 46;

/** The floating header of a gallery page and its veil. It is fixed over the page's scroller (`[data-library-scroll]`): it
 *  leaves out the scroller's own scrollbar (so header and grid stay in line; a CSS variable on the page, read by shell.css, that only
 *  changes with the window) and the veil follows the scroller's position. The veil's opacity is written on the veil itself, not as
 *  a variable on the page: a variable is inherited, so every scroll step would restyle the whole Gallery under it. */
export function GalleryHeader({ children }: { children: ReactNode }) {
  const chromeRef = useRef<HTMLDivElement>(null);
  const veilRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const page = chromeRef.current?.parentElement;
    const scroller = page?.querySelector<HTMLElement>("[data-library-scroll]");
    const veilNode = veilRef.current;
    if (!page || !scroller || !veilNode) return;
    const bar = () => page.style.setProperty("--bgs-scrollbar", `${Math.max(0, scroller.offsetWidth - scroller.clientWidth)}px`);
    const veil = () => { veilNode.style.opacity = String(Math.min(1, scroller.scrollTop / VEIL_SCROLL)); };
    bar(); veil();
    window.addEventListener("resize", bar);
    scroller.addEventListener("scroll", veil, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(bar) : null;
    observer?.observe(scroller);
    return () => {
      window.removeEventListener("resize", bar); scroller.removeEventListener("scroll", veil); observer?.disconnect();
      page.style.removeProperty("--bgs-scrollbar"); veilNode.style.removeProperty("opacity");
    };
  }, []);
  return <div ref={chromeRef} className="bg-gallery-chrome">
    <div ref={veilRef} className="bgs-veil" aria-hidden="true" />
    <header className="bgs-header"><div className="bgs-header-row">{children}</div></header>
  </div>;
}

/** Memo: the page re-renders often (store, selection, playback); the header and its Tag Bar only when their scope changes. */
export default memo(GalleryChrome);

function GalleryChrome({scope}: {scope: GalleryChromeScope}) {
  const { includedTags, excludedTags, allTags, tagColors, handleTagClick, clearTagFilters, openTagRename } = scope;
  const filters = useMemo(() => Object.fromEntries([
    ...Array.from(includedTags as Set<string>, name => [name, "include"]),
    ...Array.from(excludedTags as Set<string>, name => [name, "exclude"]),
  ]) as Record<string, "include" | "exclude">, [includedTags, excludedTags]);
  const { place } = useSocialView();
  const account = <AccountMenu canUpgrade={Boolean(scope.openUpgrade)} notices={Boolean(scope.inboxNotices)} moderationUnread={scope.moderationUnread} onProfile={scope.onProfile} look={scope.accountLook} onAction={action => {
    if (action === "upgrade") scope.openUpgrade?.();
    else if (action === "settings") scope.setShowSettings(true);
    else void scope.handleDisconnectTelegramAccount();
  }} />;
  return <>
    <GalleryHeader>
      {scope.onBack ? <Button float icon="back" label="Back" onClick={scope.onBack} /> : <PlacesMenu onProfile={scope.onProfile} />}
      <TagNavigation tags={allTags} filters={filters} onCycleTag={(tag, altKey) => handleTagClick(tag, {altKey})}
        onClear={clearTagFilters} tagColors={tagColors} onRename={openTagRename} fixed={scope.sharedTag} />
      <GalleryTools search={scope.search} onSearchChange={scope.setSearch} sort={scope.sortBy} order={scope.sortOrder} onSortChange={scope.setSortBy} selecting={scope.selectMode}
        onToggleSelect={() => scope.selectMode ? scope.finishSelection() : scope.toggleSelection(null, false, scope.displayedBeats)} />
      {account}
    </GalleryHeader>
    {/* People covers the Gallery with its own header (Places and the account); the Inbox opens over either. */}
    {place === "people" && <PeoplePlace header={<GalleryHeader><PlacesMenu onProfile={scope.onProfile} />{account}</GalleryHeader>} />}
    <InboxLayer acquire={scope.acquireInbox} file={scope.inboxFile} pauseGallery={scope.pauseGallery} onSaveCopy={scope.onSaveCopy} notices={scope.inboxNotices} cowork={scope.cowork} onCoworkAccepted={scope.refreshShared} />
  </>;
}
