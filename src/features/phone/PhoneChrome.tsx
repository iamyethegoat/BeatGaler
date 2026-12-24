// The Gallery's header on a phone (approved sketch): ☰ · sort (the computer's own) · search · the account's picture; while selecting, «Done»; while searching,
// Back and the field, with the tags fixed under it and the results as a list. Tags, folders and Quick Packs are rows above the
// grid, part of the page: they leave with the first scroll and are back only at the very top. Looks: phone-gallery.css.
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, Field } from "../../design-system/components";
import { GalleryHeader, GalleryLayers, GalleryTags, type GalleryChromeScope } from "../design/GALLERY/GalleryChrome";
import { SortMenu } from "../library/shell/GalleryTools";
import { soonUnless } from "../comingSoon";
import { useInboxSummary } from "../social/inboxSummary";
import { socialView, useSocialView } from "../social/socialView";
import { PhoneMenuSheet } from "./PhoneMenuSheet";
import "./phone-gallery.css";

/** The rows are gone after this much scroll (the sketch's 150 px). */
const FADE_SCROLL = 150;

// The tags are the header's (they need its scope) but live in the page, in the place the rows keep for them.
let tagsPlace: HTMLElement | null = null;
const placeWatchers = new Set<() => void>();
const setTagsPlace = (node: HTMLElement | null) => { tagsPlace = node; for (const changed of [...placeWatchers]) changed(); };
const watchTagsPlace = (changed: () => void) => { placeWatchers.add(changed); return () => { placeWatchers.delete(changed); }; };

/** The rows above the grid on a phone (tags, folders, Quick Packs), only at the very top of the Gallery. */
export function PhoneTopRows({ folders, packs }: { /** My folders and the ones shared with me: the same cards the desktop grid leads with. */ folders: readonly { id: string; node: ReactNode }[]; packs: ReactNode }) {
  const rows = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = rows.current, scroller = node?.closest<HTMLElement>("[data-library-scroll]");
    if (!node || !scroller) return;
    const fade = () => {
      const left = Math.max(0, 1 - scroller.scrollTop / FADE_SCROLL);
      node.style.opacity = String(left); node.style.transform = `scale(${.95 + .05 * left})`;
    };
    fade();
    scroller.addEventListener("scroll", fade, { passive: true });
    return () => scroller.removeEventListener("scroll", fade);
  }, []);
  return <div ref={rows} className="bgp-rows">
    <div ref={setTagsPlace} className="bgp-tags" />
    {folders.length > 0 && <div className="bgp-folders">{folders.map(({ id, node }) => <article key={id} data-folder-card={id}>{node}</article>)}</div>}
    {packs}
  </div>;
}

export const PhoneChrome = memo(function PhoneChrome({ scope }: { scope: GalleryChromeScope }) {
  const [sections, setSections] = useState(false);
  const [searching, setSearching] = useState(scope.search.trim() !== "");
  const social = useInboxSummary().status === "on";
  const { place } = useSocialView();
  const tags = useSyncExternalStore(watchTagsPlace, () => tagsPlace);
  // A search that arrives from outside (restored with the page) opens the field.
  useEffect(() => { if (scope.search.trim()) setSearching(true); }, [scope.search]);
  // The results are a list while the search is open (phone-gallery.css), from the top.
  useLayoutEffect(() => {
    if (!searching) return;
    document.documentElement.toggleAttribute("data-phone-search", true);
    const scroller = document.querySelector("[data-library-scroll]");
    if (scroller) scroller.scrollTop = 0;
    return () => { document.documentElement.removeAttribute("data-phone-search"); };
  }, [searching]);
  const menu = <><Button float icon="menu" label="Sections" aria-haspopup="menu" onClick={() => setSections(true)} /><span className="bgp-gap" /></>;
  return <>
    <GalleryHeader>
      {scope.selectMode ? <><span className="bgp-gap" /><Button float onClick={scope.finishSelection}>Done</Button></>
        : searching ? <>
          <Button float icon="back" label="Back" onClick={() => { scope.setSearch(""); setSearching(false); }} />
          <span className="bgp-search"><Field label="Search beats" icon="search" pill float clearable autoFocus placeholder="Search your library" enterKeyHint="search" autoCapitalize="off" autoComplete="off" spellCheck={false}
            value={scope.search} onChange={scope.setSearch} /></span>
        </> : <>
          {scope.onBack ? <><Button float icon="back" label="Back" onClick={scope.onBack} /><span className="bgp-gap" /></> : menu}
          <SortMenu sort={scope.sortBy} order={scope.sortOrder} onSortChange={scope.setSortBy} />
          <Button float icon="search" label="Search beats" onClick={() => setSearching(true)} />
          {scope.account}
        </>}
    </GalleryHeader>
    {tags && createPortal(<GalleryTags scope={scope} />, tags)}
    {sections && <PhoneMenuSheet title="BeatGaler" onClose={() => setSections(false)} onPick={(id) => { if (id === "public") scope.onPublicGallery?.(); else socialView.go(id as "gallery" | "people"); }} items={[
      { id: "gallery", label: "Library", icon: "grid", current: place === "gallery" },
      soonUnless(social, { id: "people", label: "People", icon: "people", current: place === "people" }),
      ...(scope.onPublicGallery ? [{ id: "public", label: "Public gallery", icon: "user" } as const] : []),
      soonUnless(false, { id: "store", label: "Store", icon: "card" }),
    ]} />}
    <GalleryLayers scope={scope} places={menu} />
  </>;
});
