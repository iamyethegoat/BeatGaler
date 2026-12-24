// The real BeatCard. Markup and classes are the design system's card (`.bg-card*`, src/design-system), so one set of
// rules styles the prototype and the product; here live the real behaviours: playback, selection, file drop targets,
// upload states, warnings and the card menus.
import "../design-system/tokens.css";
import "../design-system/system.css";
import "../features/design/shared/beatCard.css";
import { isBeatCloudUpdateBusy } from "../features/cloud/beatCloudUpdateBusy";
import { cardTags } from "../features/design/shared/beatCardTags";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom";
import type { Beat } from "../types";
import { Artwork } from "./ui";
import { useTagColors } from "../lib/tagColors";
import { beatCardPlaybackBlocked } from "../features/components/componentLogic";
import { playTrace } from "../features/playback/playTrace";
import { soonItem, type SoonFeature } from "../features/comingSoon";
import { OwnerFace } from "../features/social/ownerAvatar";
import { LicensedMark } from "../features/store/orders/Purchased";
import { PhoneHoldMenu } from "../features/phone/PhoneHoldMenu";
import { usePhone } from "../lib/phone";
import { Chip, Dot, Icon, Menu, Stars, shortKey, type IconName, type MenuItem } from "../design-system/components";

interface Props {
  beat: Beat;
  /** Off for the card of an upload in progress: no menu, no selection. */
  interactive?: boolean;
  playbackInteractive?: boolean;
  playing: boolean;
  selected: boolean;
  selectedCount: number;
  selectMode: boolean;
  onPlay: (beat: Beat) => void;
  /** Edit: the menu's first entry and the click on the name (the owner's decision, 2026-12-19: there is no separate detail view here). */
  onEdit: (beat: Beat) => void;
  onDelete: (beat: Beat) => void;
  /** Phone: «Select» in the card's menu (F4). */
  onSelect?: (beat: Beat) => void;
  onAddToQueue: (beat: Beat) => void;
  /** Present only where publishing to YouTube is available: it adds the card menu entry. */
  onUpload?: (beat: Beat) => void;
  onCloudFiles: (beat: Beat) => void;
  onBulkEdit: () => void;
  onBulkUpload?: () => void;
  onBulkDelete: () => void;
  onToggleSelect: (beat: Beat, e: React.MouseEvent) => void;
  /** A link (Quick Pack or the beat's own) opens this beat: the yellow dot beside its name. */
  shared?: boolean;
  showPublic?: boolean;
  onVisibility?: (beat: Beat, privacy: "PRIVATE" | "PUBLIC") => void;
  /** Present where the server shares: Quick Pack opens its object and Copy link (after Download) copies the beat's link.
   *  Absent, Quick Pack is "Coming soon" and Copy link is not in the menu. */
  onSend?: (beat: Beat) => void;
  onBulkSend?: () => void;
  onQuickPack?: (beat: Beat) => void;
  onBulkQuickPack?: () => void;
  onCopyLink?: (beat: Beat) => void;
  /** Present where the server has folders: «Add to folder» opens the picker. */
  onAddToFolder?: (beat: Beat) => void;
  onBulkAddToFolder?: () => void;
  /** Present inside an open folder: the menu can take the beat out of it. */
  onRemoveFromFolder?: (beat: Beat) => void;
  /** Ola 6: a friend's beat shared with me (`beat.sharedBy`): its menu is Play, Download, Save a copy, Edit and Leave. */
  onKeepCopy?: (beat: Beat) => void;
  onLeave?: (beat: Beat) => void;
  /** Ola 6 · the card's stars (owner's decisions, 2026-12-19): on my beat, its rating (the same write as Edit); on a friend's beat, MY own
   *  stars on it (everyone rates for themselves). A click gives that many stars, a click on the current one clears them. Without it, they
   *  only show. */
  onRate?: (beat: Beat, stars: number) => Promise<void> | void;
}

/**
 * An entry of the card menus. `soon` names a feature the approved design shows and the product does not have yet
 * (switches in features/comingSoon.tsx): while it is off the entry appears switched off with the "Coming soon" note.
 * To launch a feature: turn its switch off and give its entries a `run`.
 */
type MenuEntry =
  | { kind: "separator"; id: string }
  | { kind?: undefined; id: string; label: string; icon: IconName; danger?: boolean; soon?: SoonFeature; run?: () => void };

const MENU_WIDTH = 240;
/** Inline style of every card (kept as the product has always drawn it). */
const CARD_STYLE = { visibility: "visible", pointerEvents: "auto" } as const;
const menuHeight = (entries: readonly MenuEntry[]) => 16 + entries.reduce((sum, entry) => sum + (entry.kind === "separator" ? 9 : 44), 0);

/** The system's Menu at a point of the screen. It closes on a choice, a click or right click elsewhere, Escape, any scroll (its card moves away), or when another card opens its menu.
 *  On a phone the same menu is PhoneHoldMenu's: over a veil (a tap on it closes), under the card that was held or its «···». */
function CardMenu({ x, y, keyboard, label, entries, onClose, phone }: { x: number; y: number; /** Opened with the keyboard: the first entry takes the focus. */ keyboard: boolean; label: string; entries: readonly MenuEntry[]; onClose: () => void;
  phone?: { /** The card (held: it lifts at x, y) or its «···». */ from: HTMLElement; lift: boolean } }) {
  const veiled = Boolean(phone);
  useEffect(() => {
    const close = () => onClose();
    const keydown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    // Fired by any card right before it opens ITS menu: only one card menu is ever open.
    window.addEventListener("beatcard:close-menus", close);
    // The click that opened the menu must not close it; a menu closed before that never starts listening.
    const listen = veiled ? undefined : window.setTimeout(() => window.addEventListener("click", close), 10);
    // Capture, so this menu closes before another card opens its own.
    if (!veiled) window.addEventListener("contextmenu", close, true);
    window.addEventListener("keydown", keydown);
    // Scroll events do not bubble: capture hears the gallery's scroller (and any other). Under the veil nothing scrolls but the menu.
    if (!veiled) window.addEventListener("scroll", close, true);
    return () => {
      window.clearTimeout(listen);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("beatcard:close-menus", close);
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close, true);
      window.removeEventListener("keydown", keydown);
    };
  }, [onClose, veiled]);

  const items: MenuItem[] = entries.map((entry) => {
    if (entry.kind === "separator") return entry;
    const item = { id: entry.id, label: entry.label, icon: entry.icon, danger: entry.danger };
    return entry.soon ? soonItem(entry.soon, item) : item;
  });
  const pick = (id: string) => {
    const entry = entries.find((candidate) => candidate.id === id);
    if (!entry || entry.kind === "separator" || !entry.run) return;
    entry.run();
    onClose();
  };
  if (phone) return <PhoneHoldMenu from={phone.from} point={phone.lift ? { x, y } : null} onClose={onClose}><Menu label={label} items={items} onPick={pick} /></PhoneHoldMenu>;
  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - menuHeight(entries) - 8));
  return ReactDOM.createPortal(
    <div className="bg-root bg-card-menu" style={{ left, top }} onClick={e => e.stopPropagation()}>
      <Menu pop autoFocus={keyboard} label={label} items={items} onPick={pick} />
    </div>,
    document.body,
  );
}

/** Memo: the gallery re-renders its rows on scroll and on every store change; a card only re-renders when one of its props changes
 *  (the catalog keeps `beat` and the actions stable). */
export default React.memo(BeatCard);

function BeatCard({
  beat, interactive = true, playbackInteractive = interactive, playing, selected, selectedCount, selectMode,
  onPlay, onEdit, onDelete, onSelect, onAddToQueue, onUpload, onCloudFiles, onBulkEdit, onBulkUpload, onBulkDelete, onToggleSelect,
  shared = false, showPublic = false, onVisibility, onSend, onBulkSend, onQuickPack, onBulkQuickPack, onCopyLink, onAddToFolder, onBulkAddToFolder, onRemoveFromFolder,
  onKeepCopy, onLeave, onRate,
}: Props) {
  const phone = usePhone();
  const [menu, setMenu] = useState<{ x: number; y: number; keyboard?: boolean; /** Phone: the card lifts with its menu. */ lift?: boolean } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [imageDragOver, setImageDragOver] = useState(false);
  const [folderUpdateDragOver, setFolderUpdateDragOver] = useState(false);
  const [uploadErrorOpen, setUploadErrorOpen] = useState(false);
  // Una tarjeta que se monta con el beat ya «ocupado» (p. ej. importación en segundo plano tras «Save and finish») nace con el overlay de carga.
  const [slotUpdating, setSlotUpdating] = useState(() => isBeatCloudUpdateBusy(beat.id));
  const [slotUpdateComplete, setSlotUpdateComplete] = useState(false);
  const slotUpdateCompleteTimerRef = useRef<number | null>(null);
  const dotsRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  // Phone: a finger held this card (useGalleryBeatDrag): it lifts with its menu. Selecting, a hold only carries.
  const holdable = interactive && !selectMode;
  useEffect(() => {
    const card = cardRef.current;
    if (!card || !holdable) return;
    const hold = (event: Event) => {
      event.preventDefault();
      window.dispatchEvent(new Event("beatcard:close-menus"));
      setMenu({ ...(event as CustomEvent<{ x: number; y: number }>).detail, lift: true });
    };
    card.addEventListener("beatcard:hold", hold);
    return () => card.removeEventListener("beatcard:hold", hold);
  }, [holdable]);

  useEffect(() => {
    const onBeatUpdateDrag = (event: Event) => {
      const detail = (event as CustomEvent<{ beatId: string | null; active: boolean }>).detail;
      setFolderUpdateDragOver(Boolean(detail?.active && detail?.beatId === beat.id));
    };
    window.addEventListener("beatgaler:beat-update-drag", onBeatUpdateDrag);
    return () => window.removeEventListener("beatgaler:beat-update-drag", onBeatUpdateDrag);
  }, [beat.id]);

  useEffect(() => {
    const handleNativeArtworkDrag = (event: Event) => {
      const detail = (event as CustomEvent<{ beatId: string | null; active: boolean }>).detail;
      setImageDragOver(Boolean(detail?.active && detail?.beatId === beat.id));
    };
    window.addEventListener("beatgaler:artwork-drag", handleNativeArtworkDrag);
    return () => window.removeEventListener("beatgaler:artwork-drag", handleNativeArtworkDrag);
  }, [beat.id]);

  useEffect(() => {
    const onBusy = (event: Event) => {
      const detail = (event as CustomEvent<{ beatId?: string; active?: boolean; success?: boolean }>).detail;
      if (detail?.beatId !== beat.id) return;

      if (detail.active) {
        if (slotUpdateCompleteTimerRef.current) window.clearTimeout(slotUpdateCompleteTimerRef.current);
        slotUpdateCompleteTimerRef.current = null;
        setSlotUpdateComplete(false);
        setSlotUpdating(true);
        return;
      }

      setSlotUpdating(false);
      if (detail.success) {
        setSlotUpdateComplete(true);
        if (slotUpdateCompleteTimerRef.current) window.clearTimeout(slotUpdateCompleteTimerRef.current);
        slotUpdateCompleteTimerRef.current = window.setTimeout(() => {
          slotUpdateCompleteTimerRef.current = null;
          setSlotUpdateComplete(false);
        }, 1050);
      }
    };
    window.addEventListener("beatgaler:beat-cloud-busy", onBusy);
    return () => {
      window.removeEventListener("beatgaler:beat-cloud-busy", onBusy);
      if (slotUpdateCompleteTimerRef.current) window.clearTimeout(slotUpdateCompleteTimerRef.current);
    };
  }, [beat.id]);

  const tagColors = useTagColors();

  const cloudUploading = beat.cloud_status === "UPLOADING";
  const playbackPreparing = beat.cloud_status === "PLAYBACK_PREPARING";
  const cloudUploadComplete = beat.cloud_status === "UPLOAD_COMPLETE";
  const visualUploadComplete = cloudUploadComplete || slotUpdateComplete;
  const cloudUploadError = beat.cloud_status === "ERROR";
  const playbackBlocked = beatCardPlaybackBlocked(beat, slotUpdating);
  const working = cloudUploading || playbackPreparing || slotUpdating;

  // Tag colours are stored by normalised name; the card shows its tags in a display-only alphabetical order.
  const displayColors = useMemo(() => {
    const colors: Record<string, string> = {};
    for (const tag of beat.tags) { const color = tagColors[tag.trim().toLowerCase()]; if (color) colors[tag] = color; }
    return colors;
  }, [beat.tags, tagColors]);
  const tags = useMemo(() => cardTags(beat.tags, displayColors), [beat.tags, displayColors]);
  const hiddenTagsAttr = useMemo(() => JSON.stringify(tags.hidden), [tags]);
  const hiddenColorsAttr = useMemo(() => JSON.stringify(displayColors), [displayColors]);

  const openMenu = (e: React.MouseEvent) => {
    e.stopPropagation();
    window.dispatchEvent(new Event("beatcard:close-menus"));
    const rect = dotsRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMenu({ x: rect.left, y: rect.bottom + 6, keyboard: e.detail === 0 });
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (!interactive) return;
    if (selectMode) {
      // Only open the bulk menu when right-clicking one of multiple selected cards.
      if (!selected || selectedCount <= 1) return;
    }
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new Event("beatcard:close-menus"));
    setMenu({ x: e.clientX, y: e.clientY, lift: phone });
  };

  const bulkMenu = selectMode && selected && selectedCount > 1;
  const owner = beat.sharedBy;
  // The stars show at once; if saving them fails (or the beat changed elsewhere) they go back to what the Gallery has. Selecting, they only show.
  const [rating, setRating] = useState<{ base: number; value: number } | null>(null);
  const shownRating = rating && rating.base === beat.rating ? rating.value : beat.rating;
  const rate = onRate && interactive && !selectMode ? (stars: number) => {
    setRating({ base: beat.rating, value: stars });
    void Promise.resolve(onRate(beat, stars)).catch(() => setRating(null));
  } : undefined;
  // The order of the menus (owner's decision, 2026-12-19): Edit first, then the beat's link and the other ways to send it, then where it
  // lives (folder, public), then the file and the queue, and removing it last, apart. No «View detail»: Edit is the beat's window.
  /** Phone: the way into selecting, from the menu. */
  const select: MenuEntry[] = onSelect ? [{ id: "select", label: "Select", icon: "select", run: () => onSelect(beat) }] : [];
  const menuEntries: MenuEntry[] = !menu ? [] : owner ? [
    // Ola 6: only the owner shares, moves or removes it; a collaborator edits it, plays it, downloads every file, keeps a copy or leaves (and
    // rates it for themselves, on the card's stars).
    { id: "edit", label: "Edit", icon: "edit", run: () => onEdit(beat) },
    { id: "play", label: "Play", icon: "play", run: () => onPlay(beat) },
    { id: "download", label: "Download", icon: "download", run: () => onCloudFiles(beat) },
    ...(onKeepCopy ? [{ id: "copy", label: "Save a copy", icon: "plus", run: () => onKeepCopy(beat) } as const] : []),
    ...select,
    ...(onLeave ? [{ kind: "separator", id: "s" } as const, { id: "leave", label: "Leave", icon: "out", danger: true, run: () => onLeave(beat) } as const] : []),
  ] : bulkMenu ? [
    { id: "edit", label: "Edit all", icon: "edit", run: onBulkEdit },
    { id: "pack", label: "Quick Pack", icon: "pack", ...(onBulkQuickPack ? { run: onBulkQuickPack } : { soon: "quickPacks" as const }) },
    ...(onBulkSend && !beat.copy ? [{ id: "send", label: "Send to friend", icon: "people", run: onBulkSend } as const] : []),
    ...(onBulkAddToFolder ? [{ id: "folder", label: "Add to folder", icon: "folder", run: onBulkAddToFolder } as const] : []),
    { id: "download", label: "Download", icon: "download", soon: "bulkDownload" },
    ...(onBulkUpload ? [{ id: "youtube", label: "Upload to YouTube", icon: "youtube", run: onBulkUpload } as const] : []),
    { kind: "separator", id: "s" },
    { id: "remove", label: "Remove all", icon: "trash", danger: true, run: onBulkDelete },
  ] : [
    { id: "edit", label: "Edit", icon: "edit", run: () => onEdit(beat) },
    // A saved copy of someone else's beat is never shared: no link, no pack, no public, no YouTube.
    ...(onCopyLink && !beat.copy ? [{ id: "link", label: "Copy link", icon: "link", run: () => onCopyLink(beat) } as const] : []),
    ...(onSend && !beat.copy ? [{ id: "send", label: "Send to friend", icon: "people", run: () => onSend(beat) } as const] : []),
    // One beat starts the pick of a Quick Pack (a pack has two or more): this one is selected and the owner adds the rest.
    ...(beat.copy ? [] : [{ id: "pack", label: "Quick Pack", icon: "pack", ...(onQuickPack ? { run: () => onQuickPack(beat) } : { soon: "quickPacks" as const }) } as const]),
    { kind: "separator", id: "s-share" },
    ...(onAddToFolder ? [{ id: "folder", label: "Add to folder", icon: "folder", run: () => onAddToFolder(beat) } as const] : []),
    ...(onRemoveFromFolder ? [{ id: "unfolder", label: "Remove from folder", icon: "folder", run: () => onRemoveFromFolder(beat) } as const] : []),
    ...(onVisibility && !beat.copy ? [beat.visibility === "PUBLIC"
      ? { id: "private", label: "Make private", icon: "lock", run: () => onVisibility(beat, "PRIVATE") } as const
      : { id: "public", label: "Make public", icon: "globe", run: () => onVisibility(beat, "PUBLIC") } as const] : []),
    { id: "download", label: "Download", icon: "download", run: () => onCloudFiles(beat) },
    { id: "queue", label: "Add to queue", icon: "plus", run: () => onAddToQueue(beat) },
    ...(onUpload && !beat.copy ? [{ id: "youtube", label: "Upload to YouTube", icon: "youtube", run: () => onUpload(beat) } as const] : []),
    ...select,
    { kind: "separator", id: "s" },
    { id: "remove", label: "Remove from library", icon: "trash", danger: true, run: () => onDelete(beat) },
  ];

  return (
    <div
      ref={cardRef}
      className="bg-root bg-card"
      data-beat-slot-id={beat.id}
      data-beat-card-id={beat.id}
      data-playing={playing ? "" : undefined}
      data-selectable={selectMode ? "" : undefined}
      data-selected={selectMode && selected ? "" : undefined}
      data-busy={working || visualUploadComplete ? "" : undefined}
      data-drop={imageDragOver ? "image" : folderUpdateDragOver ? "audio" : undefined}
      // Raise the whole card while the diagnostic is open so neighbouring covers never paint over it.
      data-raised={uploadErrorOpen ? "" : undefined}
      onClick={e => { if (interactive && selectMode) onToggleSelect(beat, e); }}
      onContextMenu={handleContextMenu}
      // The browser never drags a ghost of the cover (or of the card's text) out of the card.
      onDragStart={e => e.preventDefault()}
      style={CARD_STYLE}
    >
      {/* Cover: plays the beat; in select mode it is the selection control (the system draws the circle). */}
      <button
        type="button"
        className="bg-card-cover"
        data-beat-artwork-id={beat.id}
        role={selectMode ? "checkbox" : undefined}
        aria-checked={selectMode ? selected : undefined}
        aria-label={selectMode ? `Select ${beat.name}` : `${playing ? "Pause" : "Play"} ${beat.name}`}
        aria-disabled={selectMode ? !interactive : playbackBlocked || !playbackInteractive}
        onClick={e => {
          if (selectMode) {
            if (!interactive) return;
            e.stopPropagation(); onToggleSelect(beat, e); return;
          }
          e.stopPropagation();
          playTrace("CARD_PLAY_CLICK", {
            beat_id: beat.id,
            playback_interactive: playbackInteractive,
            playback_blocked: playbackBlocked,
            interactive,
            cloud_status: beat.cloud_status || null,
          });
          if (!playbackInteractive || playbackBlocked) {
            playTrace("CARD_PLAY_REJECTED", { beat_id: beat.id });
            return;
          }
          playTrace("CARD_PLAY_ACCEPTED", { beat_id: beat.id });
          onPlay(beat);
        }}
      >
        <Artwork beat={beat} size={150} gallery fill={phone} />
        <Icon name={playing ? "pause" : "play"} />
        {(working || visualUploadComplete) && (
          <span className="bg-card-busy" data-state={working ? "busy" : "done"}
            aria-label={working ? "Updating beat in Galer Cloud" : "Update complete"}>
            {visualUploadComplete && <i className="bg-card-busy-glow" />}
            <i className="bg-card-busy-mark" data-done={visualUploadComplete ? "" : undefined} />
          </span>
        )}
        {imageDragOver && <span className="bg-card-drop">Drop image</span>}
      </button>
      {beat.has_wav && !selectMode && <span className="bg-card-hq">HQ</span>}
      {beat.needs_resolution && !selectMode && (
        <button type="button" className="bg-card-flag" data-tone="conflict" title="Conflict — edit metadata" aria-label={`Resolve conflict in ${beat.name}`}
          onClick={e => { e.stopPropagation(); onEdit(beat); }}>?</button>
      )}
      {cloudUploadError && !selectMode && (
        <span className="bg-card-flag" data-tone="error" aria-label="Background upload failed"
          onMouseEnter={() => setUploadErrorOpen(true)} onMouseLeave={() => setUploadErrorOpen(false)}>
          !
          {uploadErrorOpen && (
            <span className="bg-card-tip">
              {[
                "UPLOAD FAILED",
                "",
                "No detailed diagnostic was recorded for this failure.",
                "Retry the cloud upload from the beat menu. If it fails again, the next error should include the exact stage and raw error.",
              ].join("\n")}
            </span>
          )}
        </span>
      )}

      <div className="bg-card-name">
        {showPublic ? <Dot tone="public" /> : shared && <Dot tone="shared" />}
        <button type="button" className="bg-card-title bg-beat-detail" title={beat.name}
          // While selecting, the whole card selects: the click goes on to the card.
          onClick={e => { if (selectMode) return; e.stopPropagation(); if (interactive) onEdit(beat); }}>{beat.name}</button>
        <button type="button" ref={node => { dotsRef.current = node; }} className="bg-card-more" aria-label={`More options for ${beat.name}`} disabled={!interactive} onClick={openMenu}>···</button>
      </div>
      <div className="bg-card-line">
        <Stars value={shownRating} onRate={rate} />
        <LicensedMark beat={beat} />
        {owner && <OwnerFace className="bg-card-owner" owner={owner} />}
        {beat.has_flp && <img className="bg-card-project" src="/beatgaler-icons/box.png" alt="" title="Project file" aria-label="Includes project file" />}
        <span className="bg-card-meta" title={`${beat.bpm} BPM · ${beat.key}`}>{beat.bpm || "—"} · {shortKey(beat.key) || "—"}</span>
      </div>
      <div className="bg-card-tags" data-beat-tag-trigger data-hidden-tags={hiddenTagsAttr}
        data-hidden-colors={hiddenColorsAttr} tabIndex={tags.hidden.length ? 0 : undefined}
        aria-label={tags.hidden.length ? `Additional tags: ${tags.hidden.join(", ")}` : undefined}>
        {tags.names.map(tag => <Chip small key={tag} color={displayColors[tag]}>{tag.toLowerCase()}</Chip>)}
        {tags.dots.map(color => <i className="bg-tagdot" key={color} style={{ background: color }} />)}
      </div>

      {menu && <CardMenu x={menu.x} y={menu.y} keyboard={Boolean(menu.keyboard)} label={bulkMenu ? "Selected beats actions" : "Beat actions"} entries={menuEntries} onClose={closeMenu}
        phone={phone && cardRef.current && dotsRef.current ? { from: menu.lift ? cardRef.current : dotsRef.current, lift: Boolean(menu.lift) } : undefined} />}
    </div>
  );
}
