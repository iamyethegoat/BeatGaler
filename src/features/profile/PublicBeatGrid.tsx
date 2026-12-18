import { useEffect } from "react";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import { Chip, Icon, MenuButton, packTags, PileCard, shortKey, Stars, type MenuItem } from "../../design-system/components";
import type { PublicBeat, PublicFolder } from "./publicProfileApi";
import { visitorSaveAction, type VisitorActions } from "./VisitorBeatObject";

export function PublicBeatGrid({ folders, beats, loadCover, prepare, actions, isOwner, coverOf, onFolder, onDetails, onCopyLink, onAction }: {
  folders: PublicFolder[]; beats: PublicBeat[]; actions: VisitorActions; isOwner: boolean;
  prepare?: (beat: PublicBeat) => void;
  loadCover?: (id: string) => void;
  coverOf?: (beatId: string) => string | undefined;
  onFolder: (folder: PublicFolder) => void;
  onDetails: (beat: PublicBeat) => void;
  onCopyLink: (beat: PublicBeat) => void;
  onAction: (action: () => Promise<void>) => void;
}) {
  const first = beats[0];
  useEffect(() => { if (first) prepare?.(first); }, [first, prepare]);
  useEffect(() => {
    if (!loadCover) return;
    for (const folder of folders) folder.coverBeatIds.forEach(loadCover);
    for (const beat of beats) if (beat.artwork) loadCover(beat.beatId);
  }, [beats, folders, loadCover]);
  return <div className="o45-m-grid">
    {folders.map(folder => <PileCard key={folder.folderId} title={folder.name} note={`${folder.beatCount} beats`}
      covers={[...folder.coverBeatIds].reverse().map(id => coverOf?.(id) ?? getProceduralBeatBackgroundDataUrl(id))} onOpen={() => onFolder(folder)} />)}
    {beats.map(beat => {
      const cover = coverOf?.(beat.beatId);
      const { names, dots } = packTags(beat.tags, {});
      const items: MenuItem[] = [
        { id: "details", label: "Details", icon: "grid" },
        { id: "link", label: "Copy link", icon: "link" },
      ];
      if (actions.canDownload?.(beat) && actions.onDownload) items.push({ id: "download", label: "Download", icon: "download" });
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
      return <article className="bg-card" key={beat.beatId}>
        <button type="button" className="bg-card-cover" aria-label={`Play ${beat.name}`} disabled={!actions.onPlay}
          style={{ backgroundColor: beat.color ?? undefined }} onPointerEnter={() => prepare?.(beat)} onFocus={() => prepare?.(beat)} onClick={() => actions.onPlay?.(beat)}>
          {cover && <img src={cover} alt="" draggable={false} />}
          <Icon name="play" />
        </button>
        <div className="bg-card-name">
          <button className="public-beat-title" type="button" onClick={() => onDetails(beat)}>{beat.name}</button>
          <MenuButton items={items} label="Beat actions" align="right" onPick={pick}>
            {(open, toggle) => <button className="bg-card-more" type="button" aria-haspopup="menu" aria-expanded={open}
              aria-label={`More options for ${beat.name}`} onClick={toggle}>···</button>}
          </MenuButton>
        </div>
        <div className="bg-card-line">
          {typeof beat.rating === "number" && Number.isFinite(beat.rating) ? <Stars value={beat.rating} /> :
            <span className="bg-card-meta">{[beat.bpm, beat.key && shortKey(beat.key)].filter(value => value != null).join(" · ")}</span>}
        </div>
        <div className="bg-card-tags" aria-label={beat.tags.join(", ")}>
          {names.map(tag => <Chip small key={tag}>{tag.toLowerCase()}</Chip>)}
          {dots.map(color => <i className="bg-tagdot" key={color} style={{ background: color }} />)}
        </div>
      </article>;
    })}
  </div>;
}
