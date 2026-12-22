// The owner's page of a Quick Pack, ported from Studio (Visual.tsx `.vx-pack`, approved p22 «quickpack-dueno»): the pile on
// the left with the title (one click edits it; Enter saves), the link's line, Play, Copy link and «···» (turn the link off
// or on, delete the pack); on the right the beats, without lines, under an «Add beats» row, each with its X.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import { Button, Dot, Icon, List, MenuButton, Row, shortKey, type MenuItem } from "../../design-system/components";
import { GalleryHeader } from "../design/GALLERY/GalleryChrome";
import { CatalogApiError } from "../library/catalog/catalogHttp";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { appConfirm } from "../../lib/dialog";
import { errorNotice, infoNotice, successNotice, type Notice } from "../../lib/notice";
import { packActivityLine, packStatusLine, pileOf, packCoverIds } from "./PacksRow";
import { PACK_BEATS_MIN, type Pack, type PackSummary, type SharesApi } from "./sharesApi";
import "./packs.css";

/** «120 BPM · Dm»: only the parts the beat has; nothing when it has neither. */
const noteOf = (beat: { bpm?: string | number | null; key?: string | null }) => [beat.bpm ? `${beat.bpm} BPM` : "", beat.key ? shortKey(beat.key) : ""].filter(Boolean).join(" · ");
/** A row's place while its cover is still on its way, so the rows do not move when it arrives. */
const NO_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
/** The pack page's pile is 340 px (packs.css): big enough to keep the originals. */
const PAGE_PILE_PX = 340;
const codeOf = (error: unknown) => (error instanceof CatalogApiError ? error.code : null);

/** The pack the page shows and the owner's changes to it. `packId` null: no page. */
export function usePack(api: SharesApi | null, packId: string | null, { notify, onChanged, onGone }: {
  notify: (notice: Notice) => void; /** The shares changed (row, yellow dots). */ onChanged: () => void;
  /** The pack is not there any more (deleted here, expired, unknown): back to the Gallery with this notice. */ onGone: (notice: Notice) => void;
}) {
  const [pack, setPack] = useState<Pack | null>(null);
  const [reads, setReads] = useState(0);
  const ports = useRef({ notify, onChanged, onGone }); ports.current = { notify, onChanged, onGone };
  useEffect(() => {
    setPack(null);
    if (!api || !packId) return;
    const abort = new AbortController();
    api.getPack(packId, abort.signal).then(
      // D5: an expired pack is gone; it cannot be turned on again.
      (read) => { if (read.state === "EXPIRED") ports.current.onGone(infoNotice("This Quick Pack has expired.")); else setPack(read); },
      (error) => { if (!abort.signal.aborted) ports.current.onGone(errorNotice(codeOf(error) === "NOT_FOUND" ? "This Quick Pack no longer exists." : "Couldn't open the Quick Pack.")); });
    return () => abort.abort();
  }, [api, packId, reads]);

  /** One change to the pack, with its version; a refusal is said, and a pack that changed meanwhile is read again. */
  const change = useCallback(async (run: (api: SharesApi, pack: PackSummary, change: { idempotencyKey: string; expectedVersion: string }) => Promise<unknown>, refusal: (code: string | null) => string, target: PackSummary | null = pack && pack.state !== "EXPIRED" ? { ...pack, state: pack.state } : null) => {
    if (!api || !target) return;
    try {
      await run(api, target, { idempotencyKey: defaultIdempotencyKey(), expectedVersion: target.version });
      ports.current.onChanged();
    } catch (error) {
      const code = codeOf(error);
      if (code === "PACK_EXPIRED" && pack?.packId === target.packId) { ports.current.onGone(infoNotice("This Quick Pack has expired.")); return; }
      ports.current.notify(errorNotice(code === "VERSION_CONFLICT" ? "This Quick Pack changed. Try again." : refusal(code)));
      if (code === "VERSION_CONFLICT") setReads((n) => n + 1);
    }
  }, [api, pack]);
  const update = (next: { pack: Pack }) => { if (next.pack.packId === packId) setPack(next.pack); };
  return {
    pack,
    rename: (title: string) => change((a, p, c) => a.updatePack(p.packId, { title }, c).then(update), () => "Couldn't rename the Quick Pack."),
    setLinkOn: (linkOn: boolean, target: PackSummary) => change((a, p, c) => a.updatePack(p.packId, { linkOn }, c).then(update), () => "Couldn't change the link. Try again.", target),
    removeBeat: (beatId: string) => change((a, p, c) => a.removePackBeats(p.packId, [beatId], c).then(update),
      (code) => (code === "PACK_TOO_SMALL" ? "A Quick Pack keeps at least two beats. Delete the pack instead." : "Couldn't remove the beat. Try again.")),
    remove: async (target: PackSummary) => {
      if (!await appConfirm({ title: `Delete ${target.title}?`, message: "Its link stops working for everyone. This can't be undone.", confirmLabel: "Delete pack", danger: true })) return;
      await change((a, p, c) => a.deletePack(p.packId, c).then(() => (packId === p.packId ? ports.current.onGone : ports.current.notify)(successNotice("Quick Pack deleted"))), () => "Couldn't delete the Quick Pack. Try again.", target);
    },
  };
}
type PackView = ReturnType<typeof usePack>;

export function PackHeader({ onBack, account }: { onBack: () => void; account: ReactNode }) {
  return (
    <GalleryHeader>
      <Button float icon="back" label="Back" onClick={onBack} />
      <span className="bgs-pack-gap" />
      {account}
    </GalleryHeader>
  );
}

function PackTitle({ title, onRename, editing }: { title: string; onRename: (title: string) => void; editing: boolean }) {
  const [draft, setDraft] = useState<string | null>(editing ? title : null);
  if (draft === null) return <h1><button type="button" className="bgs-pack-title" title="Rename" onClick={() => setDraft(title)}>{title}</button></h1>;
  const save = () => { const next = draft.trim(); setDraft(null); if (next && next !== title) onRename(next); };
  return <h1><input className="bgs-pack-title" aria-label="Pack name" autoFocus maxLength={80} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={save}
    onKeyDown={(event) => { if (event.key === "Enter") save(); else if (event.key === "Escape") { event.stopPropagation(); setDraft(null); } }} /></h1>;
}

export const packMenu = (on: boolean): MenuItem[] => [
  { id: "copy", label: "Copy link", icon: "link" },
  { id: "edit", label: "Edit", icon: "edit" },
  on ? { id: "link", label: "Turn off link", icon: "lock" } : { id: "link", label: "Turn on link", icon: "globe" },
  { id: "s", kind: "separator" },
  { id: "delete", label: "Delete pack", icon: "trash", danger: true },
];

export function PackPage({ view, editRequest, onMenu, coverOf, playingId, onPlay, onCopy, onAddBeats }: {
  view: PackView; editRequest: number; onMenu: (pack: PackSummary, id: string) => void; coverOf: (beatId: string) => string | null; playingId: string | null;
  onPlay: (beatId: string) => void; onCopy: (path: string) => void; onAddBeats: (pack: Pack) => void;
}) {
  const { pack } = view;
  const host = useRef<HTMLDivElement>(null);
  // The page opens at its top; back in the Gallery, the Gallery is where it was (once its rows are drawn again).
  useLayoutEffect(() => {
    const scroller = host.current?.closest<HTMLElement>("[data-library-scroll]");
    if (!scroller) return;
    const galleryTop = scroller.scrollTop;
    scroller.scrollTop = 0;
    return () => { requestAnimationFrame(() => { scroller.scrollTop = galleryTop; }); };
  }, []);
  if (!pack) return <div ref={host} className="bgs-pack" aria-busy="true" />;
  const on = pack.state === "ON";
  return (
    <div ref={host} className="bgs-pack" data-pack={pack.packId}>
      <aside>
        <div className="bg-pile">{pileOf(packCoverIds(pack), coverOf, PAGE_PILE_PX)}</div>
        <PackTitle key={pack.packId + editRequest} title={pack.title} editing={editRequest > 0} onRename={(title) => { void view.rename(title); }} />
        <p className="bgs-pack-activity">{packActivityLine(pack)}</p>
        <p>{pack.beatCount} beat{pack.beatCount === 1 ? "" : "s"}</p>
        <p><Dot tone={on ? "shared" : "private"} />{packStatusLine(pack)}</p>
        <div className="bgs-pack-acts">
          <Button variant="primary" size={48} icon="play" disabled={!pack.beats.length} onClick={() => onPlay(pack.beats[0].beatId)}>Play</Button>
          <Button float size={48} icon="link" label="Copy link" onClick={() => onCopy(pack.path)} />
          <MenuButton label="Pack options" onPick={id => { if (pack.state !== "EXPIRED") onMenu({ ...pack, state: pack.state }, id); }} items={packMenu(on)}>{(open, toggle) => <Button float size={48} icon="more" label="More options" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}</MenuButton>
        </div>
      </aside>
      <List>
        <button type="button" className="bg-row bgs-pack-add" data-size="large" data-hover="" onClick={() => onAddBeats(pack)}>
          <span className="bgs-pack-addbox"><Icon name="plus" /></span><span className="bg-row-text"><b>Add beats</b></span>
        </button>
        {pack.beats.map((beat) => (
          <Row key={beat.beatId} large image={coverOf(beat.beatId) ?? getProceduralBeatBackgroundDataUrl(beat.beatId) ?? NO_COVER} title={beat.name} note={noteOf(beat) || undefined}
            current={playingId === beat.beatId} onClick={() => onPlay(beat.beatId)} onRemove={pack.beats.length > PACK_BEATS_MIN ? () => { void view.removeBeat(beat.beatId); } : undefined} />
        ))}
      </List>
    </div>
  );
}

/** «Add beats»: the Gallery in Select with one action in the dock, «Add to <title>», and Done. */
export function PackAddDock({ title, count, ready, onAdd, onDone }: { title: string; count: number; ready: boolean; onAdd: () => void; onDone: () => void }) {
  return (
    <div className="bgs-dock" role="toolbar" aria-label="Selection">
      <b data-selection-count={count}>{count} selected</b>
      <Button variant="bare" size={36} icon="plus" disabled={!ready || count === 0} onClick={onAdd}>Add to {title}</Button>
      <hr />
      <Button variant="bare" size={36} onClick={onDone}>Done</Button>
    </div>
  );
}
