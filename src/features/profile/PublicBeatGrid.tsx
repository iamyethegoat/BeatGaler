import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { CardMenu, closeCardMenus } from "../../components/CardMenu";
import { getProceduralBeatBackgroundDataUrl, proceduralBeatGradient } from "../../lib/proceduralBeatBackground";
import { Button, Icon, PileCard, Row, shortKey, type MenuItem } from "../../design-system/components";
import { pickCoverIds } from "../../design-system/pileCovers";
import { useContextMenu } from "../../design-system/useContextMenu";
import { whenNear } from "../../lib/nearView";
import { usePhone } from "../../lib/phone";
import { SYSTEM_TAG_COLORS } from "../../lib/systemTags";
import { useTagColors } from "../../lib/tagColors";
import { BeatTagPeekLayer, useBeatTagPeek } from "../design/shared/BeatTagPeek";
import { BeatTagRow } from "../design/shared/BeatTagRow";
import { PENDING_COVER, beatNote } from "../../share/Collection";
import type { PublicBeat, PublicFolder } from "./publicProfileApi";
import { visitorSaveAction, type VisitorActions } from "./VisitorBeatObject";
import { BeatPrice } from "../store/buy/BeatStore";

/** A beat's cover: its picture once loaded; without one, the beat's own generated background (as in the Gallery). */
export function publicCover(beat: PublicBeat, coverOf?: (beatId: string) => string | undefined) {
  return coverOf?.(beat.beatId) ?? (beat.artwork ? undefined : getProceduralBeatBackgroundDataUrl(beat.beatId) ?? undefined);
}

/** Under a cover that is still on its way: the beat's own colours, quiet, never a grey square. */
export const coverBackdrop = (beat: PublicBeat) => (beat.artwork ? { backgroundImage: proceduralBeatGradient(beat.beatId) } : undefined);

/** The colours of a profile's tags, by normalised name. They live in the owner's browser (lib/tagColors) and never reach the server, so only the
 *  owner sees theirs; anyone else sees BeatGaler's own tags in their colour, never the colours they gave to tags of the same name. */
export function usePublicTagColors(isOwner: boolean): Readonly<Record<string, string>> {
  const mine = useTagColors();
  return isOwner ? mine : SYSTEM_TAG_COLORS;
}

export function PublicBeatGrid({ folders, beats, list = false, loadCover, prepare, prepareFirst = prepare, playingId, loadingId, currentId, actions, isOwner, coverOf, onFolder, onOpen, onCopyLink, onAction }: {
  /** One row per beat (a folder's page, share/Collection) instead of the grid of cards. */ list?: boolean;
  folders: PublicFolder[]; beats: PublicBeat[]; actions: VisitorActions; isOwner: boolean;
  prepare?: (beat: PublicBeat) => void;
  /** The first beat, prepared without a gesture: after the covers (useVisitorMedia.prepareLater). */ prepareFirst?: (beat: PublicBeat) => void;
  /** The beat that sounds now: its cover shows Pause, as a Gallery card does. */ playingId?: string; /** The one asked for that does not sound yet: the Gallery's own mark. */ loadingId?: string; /** The one in the playbar, sounding or not: its row is marked. */ currentId?: string;
  loadCover?: (id: string) => void;
  coverOf?: (beatId: string) => string | undefined;
  onFolder: (folder: PublicFolder) => void;
  /** A beat's name and its menu's first entry: Edit on the owner's own page, Details on anyone else's. */ onOpen: (beat: PublicBeat) => void;
  onCopyLink: (beat: PublicBeat) => void;
  onAction: (action: () => Promise<void>) => void;
}) {
  // Preparing asks for an access (the same per-minute limit as the covers): only the first beat by itself, after the covers; the rest when
  // pressed, or after a short rest of the pointer or focus on its cover, never for every card the pointer crosses.
  const resting = useRef<number | undefined>(undefined);
  const cancelRest = () => window.clearTimeout(resting.current);
  const rest = (beat: PublicBeat) => {
    cancelRest();
    if (prepare) resting.current = window.setTimeout(() => prepare(beat), 250);
  };
  useEffect(() => cancelRest, []);
  // Covers as their place comes near the screen; the first beat, once the first ones are asked for.
  const grid = useRef<HTMLDivElement>(null);
  const prepared = useRef<typeof prepareFirst>(undefined);
  useEffect(() => whenNear([...grid.current!.children].slice(0, folders.length + beats.length), near => {
    for (const at of near) {
      const folder = folders[at], beat = beats[at - folders.length];
      if (folder) for (const id of pickCoverIds(folder.coverBeatIds, folder.folderId)) loadCover?.(id);
      else if (beat.artwork) loadCover?.(beat.beatId);
    }
    if (!beats.length || prepared.current === prepareFirst) return;
    prepared.current = prepareFirst;
    prepareFirst?.(beats[0]);
  }, grid.current!.closest("[data-library-scroll]")), [beats, folders, loadCover, prepareFirst]);
  const phone = usePhone();
  const tagColors = usePublicTagColors(isOwner);
  const tagPeek = useBeatTagPeek();
  const contextMenu = useContextMenu();
  const [menu, setMenu] = useState<{ beat: PublicBeat; x: number; y: number; from: HTMLElement; keyboard: boolean; /** Phone: the card was held, so it lifts. */ lift: boolean } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const openMenu = (next: NonNullable<typeof menu>) => { closeCardMenus(); setMenu(next); };

  function itemsOf(beat: PublicBeat): MenuItem[] {
    const items: MenuItem[] = [
      isOwner ? { id: "open", label: "Edit", icon: "edit" } : { id: "open", label: "Details", icon: "grid" },
      { id: "link", label: "Copy link", icon: "link" },
    ];
    if (actions.onDownload) items.push({ id: "download", label: "Download", icon: "download" });
    if (visitorSaveAction(actions, beat, isOwner)) items.push({ id: "save", label: "Save a copy", icon: "plus" });
    if (actions.onReport && !isOwner) items.push({ id: "s", kind: "separator" }, { id: "report", label: "Report" });
    if (!actions.signedIn) items.push({ id: "login", label: "Log in", href: "/login" });
    return items;
  }
  function pick(beat: PublicBeat, id: string) {
    closeMenu();
    const save = visitorSaveAction(actions, beat, isOwner);
    if (id === "open") onOpen(beat);
    if (id === "link") onCopyLink(beat);
    if (id === "save" && save) onAction(save);
    if (id === "download" && actions.onDownload) onAction(() => actions.onDownload!(beat));
    if (id === "report") actions.onReport?.(beat);
  }

  const gestures = (beat: PublicBeat) => contextMenu((x, y, { from, keyboard }) => openMenu({ beat, x, y, from, keyboard, lift: true }));
  /** «···»: the same menu, under it. */
  const more = (beat: PublicBeat) => ({ "aria-haspopup": "menu", "aria-expanded": menu?.beat === beat, onClick(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation(); // the click that opens the menu does not close it
    const box = event.currentTarget.getBoundingClientRect();
    openMenu({ beat, x: box.left, y: box.bottom + 6, from: event.currentTarget, keyboard: event.detail === 0, lift: false });
  } }) as const;

  return <div ref={grid} className={list ? "bg-list" : "lab-gallery-grid"} onPointerOver={tagPeek.onPointerOver} onPointerOut={tagPeek.onPointerOut} onPointerDown={tagPeek.onPointerDown} onFocusCapture={tagPeek.onFocusCapture} onBlurCapture={tagPeek.onBlurCapture}>
    {folders.map(folder => <PileCard key={folder.folderId} title={folder.name} note={`${folder.beatCount} beats`}
      covers={pickCoverIds(folder.coverBeatIds, folder.folderId).reverse().map(id => coverOf?.(id) ?? getProceduralBeatBackgroundDataUrl(id))} onOpen={() => onFolder(folder)} />)}
    {beats.map(beat => {
      const cover = publicCover(beat, coverOf);
      const playing = playingId === beat.beatId;
      if (list) return <div key={beat.beatId} {...gestures(beat)} onPointerEnter={() => rest(beat)}>
        <Row large image={cover ?? PENDING_COVER} title={<button type="button" aria-label={`${playing ? "Pause" : "Play"} ${beat.name}`} disabled={!actions.onPlay} onFocus={() => rest(beat)} onBlur={cancelRest}>{beat.name}</button>}
          note={<><BeatPrice beat={beat} />{beatNote(beat)}</>} current={currentId === beat.beatId} onClick={() => actions.onPlay?.(beat)} end={<div className="sm-row-actions" onClick={event => event.stopPropagation()}>
            {actions.onDownload && <Button variant="bare" size={44} icon="download" label={`Download ${beat.name}`} onClick={() => pick(beat, "download")} />}
            <Button variant="bare" size={44} icon="more" label={`More options for ${beat.name}`} {...more(beat)} />
          </div>} />
      </div>;
      const loading = loadingId === beat.beatId;
      return <article className="bg-card" key={beat.beatId} data-playing={playing ? "" : undefined} data-busy={loading ? "" : undefined}
        {...gestures(beat)}>
        <button type="button" className="bg-card-cover" aria-label={`${playing ? "Pause" : "Play"} ${beat.name}`} disabled={!actions.onPlay}
          aria-busy={loading || undefined} style={coverBackdrop(beat)} onPointerDown={() => { cancelRest(); prepare?.(beat); }} onPointerEnter={() => rest(beat)} onPointerLeave={cancelRest}
          onFocus={() => rest(beat)} onBlur={cancelRest} onClick={() => actions.onPlay?.(beat)}>
          {cover && <img src={cover} alt="" draggable={false} />}
          <Icon name={playing ? "pause" : "play"} />
          {loading && <span className="bg-card-busy"><i className="bg-card-busy-mark" /></span>}
        </button>
        <div className="bg-card-name">
          <button className="bg-card-title" type="button" title={beat.name} onClick={() => onOpen(beat)}>{beat.name}</button>
          <button className="bg-card-more" type="button" aria-label={`More options for ${beat.name}`} {...more(beat)}>···</button>
        </div>
        <div className="bg-card-line">
          {/* No stars: they are personal and never shown on anything public (owner's decision, 2026-12-19). */}
          <BeatPrice beat={beat} />
          <span className="bg-card-meta">{[beat.bpm, beat.key && shortKey(beat.key)].filter(value => value != null).join(" · ")}</span>
        </div>
        <BeatTagRow tags={beat.tags} colors={tagColors} />
      </article>;
    })}
    {menu && <CardMenu x={menu.x} y={menu.y} keyboard={menu.keyboard} label="Beat actions" items={itemsOf(menu.beat)} onPick={id => pick(menu.beat, id)} onClose={closeMenu}
      phone={phone ? { from: menu.from, lift: menu.lift } : undefined} />}
    <BeatTagPeekLayer peek={tagPeek.peek} />
  </div>;
}
