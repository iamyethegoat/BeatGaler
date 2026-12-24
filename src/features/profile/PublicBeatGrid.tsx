import { useEffect, useRef } from "react";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import { Chip, Icon, MenuButton, packTags, PileCard, shortKey, type MenuItem } from "../../design-system/components";
import { pickCoverIds } from "../../design-system/pileCovers";
import type { PublicBeat, PublicFolder } from "./publicProfileApi";
import { visitorSaveAction, type VisitorActions } from "./VisitorBeatObject";
import { BeatPrice } from "../store/buy/BeatStore";

/** A beat's cover: its picture once loaded; without one, the beat's own generated background (as in the Gallery). */
export function publicCover(beat: PublicBeat, coverOf?: (beatId: string) => string | undefined) {
  return coverOf?.(beat.beatId) ?? (beat.artwork ? undefined : getProceduralBeatBackgroundDataUrl(beat.beatId) ?? undefined);
}

export function PublicBeatGrid({ folders, beats, loadCover, prepare, prepareFirst = prepare, playingId, actions, isOwner, coverOf, onFolder, onDetails, onCopyLink, onAction }: {
  folders: PublicFolder[]; beats: PublicBeat[]; actions: VisitorActions; isOwner: boolean;
  prepare?: (beat: PublicBeat) => void;
  /** The first beat, prepared without a gesture: after the covers (useVisitorMedia.prepareLater). */ prepareFirst?: (beat: PublicBeat) => void;
  /** The beat that sounds now: its cover shows Pause, as a Gallery card does. */ playingId?: string;
  loadCover?: (id: string) => void;
  coverOf?: (beatId: string) => string | undefined;
  onFolder: (folder: PublicFolder) => void;
  onDetails: (beat: PublicBeat) => void;
  onCopyLink: (beat: PublicBeat) => void;
  onAction: (action: () => Promise<void>) => void;
}) {
  const first = beats[0];
  useEffect(() => { if (first) prepareFirst?.(first); }, [first, prepareFirst]);
  // Preparing asks for an access (the same per-minute limit as the covers): only the first beat by itself, after the covers; the rest when
  // pressed, or after a short rest of the pointer or focus on its cover, never for every card the pointer crosses.
  const resting = useRef<number | undefined>(undefined);
  const cancelRest = () => window.clearTimeout(resting.current);
  const rest = (beat: PublicBeat) => {
    cancelRest();
    if (prepare) resting.current = window.setTimeout(() => prepare(beat), 250);
  };
  useEffect(() => cancelRest, []);
  useEffect(() => {
    if (!loadCover) return;
    for (const folder of folders) pickCoverIds(folder.coverBeatIds, folder.folderId).forEach(loadCover);
    for (const beat of beats) if (beat.artwork) loadCover(beat.beatId);
  }, [beats, folders, loadCover]);
  return <div className="lab-gallery-grid">
    {folders.map(folder => <PileCard key={folder.folderId} title={folder.name} note={`${folder.beatCount} beats`}
      covers={pickCoverIds(folder.coverBeatIds, folder.folderId).reverse().map(id => coverOf?.(id) ?? getProceduralBeatBackgroundDataUrl(id))} onOpen={() => onFolder(folder)} />)}
    {beats.map(beat => {
      const cover = publicCover(beat, coverOf);
      const playing = playingId === beat.beatId;
      const { names, dots } = packTags(beat.tags, {});
      const items: MenuItem[] = [
        { id: "details", label: "Details", icon: "grid" },
        { id: "link", label: "Copy link", icon: "link" },
      ];
      if (actions.onDownload) items.push({ id: "download", label: "Download", icon: "download" });
      const save = visitorSaveAction(actions, beat, isOwner);
      if (save) {
        items.push({ id: "save", label: "Save a copy", icon: "plus" });
      }
      if (actions.onReport && !isOwner) items.push({ id: "s", kind: "separator" }, { id: "report", label: "Report" });
      if (!actions.signedIn) items.push({ id: "login", label: "Log in", href: "/login" });

      function pick(id: string) {
        if (id === "details") onDetails(beat);
        if (id === "link") onCopyLink(beat);
        if (id === "save" && save) onAction(save);
        if (id === "download" && actions.onDownload) onAction(() => actions.onDownload!(beat));
        if (id === "report") actions.onReport?.(beat);
      }
      return <article className="bg-card" key={beat.beatId} data-playing={playing ? "" : undefined}>
        <button type="button" className="bg-card-cover" aria-label={`${playing ? "Pause" : "Play"} ${beat.name}`} disabled={!actions.onPlay}
          style={{ backgroundColor: beat.color ?? undefined }} onPointerDown={() => { cancelRest(); prepare?.(beat); }} onPointerEnter={() => rest(beat)} onPointerLeave={cancelRest}
          onFocus={() => rest(beat)} onBlur={cancelRest} onClick={() => actions.onPlay?.(beat)}>
          {cover && <img src={cover} alt="" draggable={false} />}
          <Icon name={playing ? "pause" : "play"} />
        </button>
        <div className="bg-card-name">
          <button className="public-beat-title" type="button" onClick={() => onDetails(beat)}>{beat.name}</button>
          <MenuButton items={items} label="Beat actions" align="right" onPick={pick}>
            {(open, toggle) => <button className="bg-card-more" type="button" aria-haspopup="menu" aria-expanded={open}
              aria-label={`More options for ${beat.name}`} onClick={toggle}>···</button>}
          </MenuButton>
        </div>
        <div className="bg-card-line">
          {/* No stars: they are personal and never shown on anything public (owner's decision, 2026-12-19). */}
          <BeatPrice beat={beat} />
          <span className="bg-card-meta">{[beat.bpm, beat.key && shortKey(beat.key)].filter(value => value != null).join(" · ")}</span>
        </div>
        <div className="bg-card-tags" aria-label={beat.tags.join(", ")}>
          {names.map(tag => <Chip small key={tag}>{tag.toLowerCase()}</Chip>)}
          {dots.map(color => <i className="bg-tagdot" key={color} style={{ background: color }} />)}
        </div>
      </article>;
    })}
  </div>;
}
