// The owner's page of a Quick Pack, ported from Studio (Visual.tsx `.vx-pack`, approved p22 «quickpack-dueno»): the pile on
// the left with the title (one click edits it; Enter saves), the link's line, Play, Copy link and «···» (turn the link off
// or on, delete the pack); on the right the beats, without lines, under an «Add beats» row, each with its X. «View as
// visitor» sits in the header and opens the page the link opens. Every change carries If-Match with the pack's version.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import { Button, Dot, Icon, List, MenuButton, Row, shortKey } from "../../design-system/components";
import { GalleryHeader } from "../design/GALLERY/GalleryChrome";
import { CatalogApiError } from "../library/catalog/catalogHttp";
import { defaultIdempotencyKey } from "../library/catalog/catalogIdempotencyKey";
import { appConfirm } from "../../lib/dialog";
import { errorNotice, infoNotice, successNotice, type Notice } from "../../lib/notice";
import { packActivityLine, packStatusLine, pileOf } from "./PacksRow";
import { shareUrl, type Pack, type SharesApi } from "./sharesApi";
import "./packs.css";

/** «120 BPM · Dm»: only the parts the beat has; nothing when it has neither. */
const noteOf = (beat: { bpm?: string | number | null; key?: string | null }) => [beat.bpm ? `${beat.bpm} BPM` : "", beat.key ? shortKey(beat.key) : ""].filter(Boolean).join(" · ");
/** A row's place while its cover is still on its way, so the rows do not move when it arrives. */
const NO_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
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
  const change = useCallback(async (run: (api: SharesApi, pack: Pack, change: { idempotencyKey: string; expectedVersion: string }) => Promise<unknown>, refusal: (code: string | null) => string) => {
    if (!api || !pack) return;
    try {
      await run(api, pack, { idempotencyKey: defaultIdempotencyKey(), expectedVersion: pack.version });
      ports.current.onChanged();
    } catch (error) {
      const code = codeOf(error);
      if (code === "PACK_EXPIRED") { ports.current.onGone(infoNotice("This Quick Pack has expired.")); return; }
      ports.current.notify(errorNotice(code === "VERSION_CONFLICT" ? "This Quick Pack changed. Try again." : refusal(code)));
      if (code === "VERSION_CONFLICT") setReads((n) => n + 1);
    }
  }, [api, pack]);
  const update = (next: { pack: Pack }) => setPack(next.pack);
  return {
    pack,
    rename: (title: string) => change((a, p, c) => a.updatePack(p.packId, { title }, c).then(update), () => "Couldn't rename the Quick Pack."),
    setLinkOn: (linkOn: boolean) => change((a, p, c) => a.updatePack(p.packId, { linkOn }, c).then(update), () => "Couldn't change the link. Try again."),
    removeBeat: (beatId: string) => change((a, p, c) => a.removePackBeats(p.packId, [beatId], c).then(update),
      (code) => (code === "PACK_EMPTY" ? "A Quick Pack keeps at least one beat. Delete the pack instead." : "Couldn't remove the beat. Try again.")),
    remove: async () => {
      if (!pack || !await appConfirm({ title: `Delete ${pack.title}?`, message: "Its link stops working for everyone. This can't be undone.", confirmLabel: "Delete pack", danger: true })) return;
      await change((a, p, c) => a.deletePack(p.packId, c).then(() => ports.current.onGone(successNotice("Quick Pack deleted"))), () => "Couldn't delete the Quick Pack. Try again.");
    },
  };
}
type PackView = ReturnType<typeof usePack>;

/** The page's header: back to the Gallery, «View as visitor» (the page the link opens) and the account. */
export function PackHeader({ pack, onBack, account }: { pack: Pack | null; onBack: () => void; account: ReactNode }) {
  return (
    <GalleryHeader>
      <Button float icon="back" label="Back" onClick={onBack} />
      <span className="bgs-pack-gap" />
      {pack && <Button float onClick={() => window.open(shareUrl(pack.path), "_blank", "noopener")}>View as visitor</Button>}
      {account}
    </GalleryHeader>
  );
}

function PackTitle({ title, onRename }: { title: string; onRename: (title: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) return <h1><button type="button" className="bgs-pack-title" title="Rename" onClick={() => setDraft(title)}>{title}</button></h1>;
  const save = () => { const next = draft.trim(); setDraft(null); if (next && next !== title) onRename(next); };
  return <h1><input className="bgs-pack-title" aria-label="Pack name" autoFocus maxLength={80} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={save}
    onKeyDown={(event) => { if (event.key === "Enter") save(); else if (event.key === "Escape") { event.stopPropagation(); setDraft(null); } }} /></h1>;
}

export function PackPage({ view, coverOf, playingId, onPlay, onCopy, onAddBeats }: {
  view: PackView; coverOf: (beatId: string) => string | null; playingId: string | null;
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
        <div className="bg-pile">{pileOf(pack.coverBeatIds, coverOf)}</div>
        <PackTitle key={pack.title} title={pack.title} onRename={(title) => { void view.rename(title); }} />
        <p className="bgs-pack-activity">{packActivityLine(pack)}</p>
        <p>{pack.beatCount} beat{pack.beatCount === 1 ? "" : "s"}</p>
        <p><Dot tone={on ? "shared" : "private"} />{packStatusLine(pack)}</p>
        <div className="bgs-pack-acts">
          <Button variant="primary" size={48} icon="play" disabled={!pack.beats.length} onClick={() => onPlay(pack.beats[0].beatId)}>Play</Button>
          <Button float size={48} icon="link" label="Copy link" onClick={() => onCopy(pack.path)} />
          <MenuButton label="Pack options" onPick={(id) => { if (id === "link") void view.setLinkOn(!on); else void view.remove(); }} items={[
            { id: "link", label: on ? "Turn off link" : "Turn on link", icon: "link" },
            { id: "s", kind: "separator" },
            { id: "delete", label: "Delete pack", icon: "trash", danger: true },
          ]}>{(open, toggle) => <Button float size={48} icon="more" label="More options" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}</MenuButton>
        </div>
      </aside>
      <List>
        <button type="button" className="bg-row bgs-pack-add" data-size="large" data-hover="" onClick={() => onAddBeats(pack)}>
          <span className="bgs-pack-addbox"><Icon name="plus" /></span><span className="bg-row-text"><b>Add beats</b></span>
        </button>
        {pack.beats.map((beat) => (
          <Row key={beat.beatId} large image={coverOf(beat.beatId) ?? getProceduralBeatBackgroundDataUrl(beat.beatId) ?? NO_COVER} title={beat.name} note={noteOf(beat) || undefined}
            current={playingId === beat.beatId} onClick={() => onPlay(beat.beatId)} onRemove={() => { void view.removeBeat(beat.beatId); }} />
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
