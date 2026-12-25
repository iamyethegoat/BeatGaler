// Ola 6 · version history inside Edit (owner's decision, 2026-12-19: option 1, under the cover): one compact row in Edit's left column,
// «Version history · last change · N versions ›», where Galer Cloud announces `capabilities.history`; Edit's height doesn't grow with
// the versions. On the owner's own beats, and (owner's decisions, 2026-12-19) on a collaborator's shared beat, through the grant: the
// same row and window, listen, details, files, downloads and «Restore this version» (`shared`: the confirmation says the owner's rating
// stays; without `api.restore` nothing offers to restore). The row opens the history in its own window over Edit: the
// current version on top, then each earlier state: when, who made it and what changed. ▶ listens to that state apart from the Playbar (the queue and the beat stay as they are); a row opens its details
// and files, each with its download, and «Restore this version», which asks first (and, with unsaved changes in Edit, warns before that).
// What a row says changed: the server keeps on each earlier state what the NEXT edit changed (cloud-server/catalog/history.js), so a
// row reads its older neighbour's `changed`, and the current version reads the newest one's.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Beat } from "../../../types";
import { Button, Chip, GlassObject, List, Row } from "../../../design-system/components";
import { OverLayer } from "../../../components/ObjectLayer";
import { appConfirm } from "../../../lib/dialog";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { saveBlobWithBrowser } from "../../../lib/saveBlob";
import { userAvatar } from "../../social/userAvatar";
import { CatalogApiError } from "./catalogHttp";
import type { CatalogHistoryApi, HistoryChanged, HistoryDetail, HistoryPage, HistoryRestoreResult } from "./catalogHistoryApi";
import type { CatalogMediaClient, MediaGrant, MediaLease } from "./catalogMediaClient";
import "./beatHistory.css";

export interface BeatHistoryPorts {
  /** Without `restore` nothing offers to restore. */
  api: Pick<CatalogHistoryApi, "list" | "get" | "fileAccess"> & Partial<Pick<CatalogHistoryApi, "restore">>;
  media: Pick<CatalogMediaClient, "acquireGranted" | "grantedFile">;
  /** The signed-in account: its own states read «You». */
  viewerId: string;
  /** The signed-in account's own name (its @), for its own face on its rows; without it, «You». */
  viewerName?: string | null;
  /** Another account's public name (a collaborator), when it can be found. */
  nameOf?: (userId: string) => Promise<string | null>;
  /** Pauses the Playbar before an earlier version plays. */
  pauseGallery?: () => void;
  /** The beat now holds the restored state (a new version): refresh what shows it. */
  onRestored?: (beatId: string, result: HistoryRestoreResult) => void;
  newKey?: () => string;
  /** A friend's beat, through a grant: a restore keeps the owner's rating, and says so. */
  shared?: boolean;
}

type Entry = HistoryPage["items"][number];
const PAGE = 20;
const FIELD_LABELS: Record<string, string> = { name: "name", bpm: "BPM", key: "key", tags: "tags", rating: "rating", color: "color", color2: "color", crop: "cover crop" };
const SLOT_LABELS: Record<string, string> = { MASTER: "MP3", WAV: "WAV", PROJECT: "project", STEMS: "stems", ARTWORK: "cover" }; // in this order
const FILE_TITLES: Record<string, string> = { MASTER: "MP3", WAV: "WAV", PROJECT: "Project", ARTWORK: "Cover", STEMS: "Stems", SAMPLES: "Samples", LOOP: "Loop" };
const and = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const unique = (words: string[]) => [...new Set(words)];

/** «New MP3 and cover · BPM and tags changed» */
function describeChange(changed: HistoryChanged): string {
  const order = Object.keys(SLOT_LABELS);
  const rank = (slot: string) => (order.includes(slot) ? order.indexOf(slot) : order.length);
  const files = unique([...changed.slots].sort((a, b) => rank(a) - rank(b)).map((slot) => SLOT_LABELS[slot] ?? "files"));
  const fields = unique(changed.fields.map((field) => FIELD_LABELS[field] ?? field));
  return [files.length ? `New ${and(files)}` : "", fields.length ? `${and(fields).replace(/^./, (c) => c.toUpperCase())} changed` : ""].filter(Boolean).join(" · ");
}

/** «Today, 2:02 PM», «Yesterday, 9:40 PM», «Dec 14, 6:15 PM» (the year only when it isn't this one). */
function whenLabel(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  return `${at.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(at.getFullYear() !== now.getFullYear() && { year: "numeric" }) })}, ${time}`;
}

const mmss = (seconds: number) => (Number.isFinite(seconds) ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}` : "0:00");
const metaText = (m: HistoryDetail["metadata"]) => [m.bpm ? `${m.bpm} BPM` : "", m.key ?? "", (m.tags ?? []).join(", ")].filter(Boolean).join(" · ");

/** One earlier state playing apart from the Playbar: its own audio element and lease, released when it stops. */
function useVersionPlayer(media: BeatHistoryPorts["media"], pauseGallery: (() => void) | undefined, failed: () => void) {
  const [playing, setPlaying] = useState<{ id: string; at: number; length: number } | null>(null);
  const stop = useRef(() => {});
  useEffect(() => () => stop.current(), []);
  const toggle = useCallback(async (id: string, grant: MediaGrant) => {
    stop.current();
    stop.current = () => {};
    if (playing?.id === id) { setPlaying(null); return; }
    pauseGallery?.();
    setPlaying({ id, at: 0, length: 0 });
    const controller = new AbortController();
    const audio = new Audio();
    let lease: MediaLease | undefined;
    stop.current = () => { controller.abort(); audio.ontimeupdate = audio.onended = audio.onerror = null; audio.pause(); audio.removeAttribute("src"); lease?.release(); };
    const finish = () => { stop.current(); stop.current = () => {}; setPlaying((now) => (now?.id === id ? null : now)); };
    try {
      lease = await media.acquireGranted(grant, controller.signal);
      if (controller.signal.aborted) { lease.release(); return; }
      audio.ontimeupdate = () => setPlaying((now) => (now?.id === id ? { id, at: audio.currentTime, length: audio.duration } : now));
      audio.onended = finish;
      audio.onerror = () => { finish(); failed(); };
      audio.src = lease.url;
      await audio.play();
    } catch {
      if (controller.signal.aborted) return;
      finish();
      failed();
    }
  }, [media, pauseGallery, playing, failed]);
  return { playing, toggle, stop: () => { stop.current(); stop.current = () => {}; setPlaying(null); } };
}

export function BeatHistory({ beat, dirty, api, media, viewerId, viewerName, nameOf, pauseGallery, onRestored, newKey = defaultIdempotencyKey, shared = false }: BeatHistoryPorts & { beat: Beat; dirty: boolean }) {
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [reads, setReads] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, HistoryDetail | "failed">>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<HistoryDetail | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [windowOpen, setWindowOpen] = useState(false);
  const keys = useRef(new Map<string, string>());
  const player = useVersionPlayer(media, pauseGallery, useCallback(() => setNotice("Couldn't play that version. Try again."), []));

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    api.list(beat.id, { limit: PAGE }, controller.signal).then(setPage, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [api, beat.id, reads]);

  // Who made each state: «You», or a collaborator's name once it's found (each account asked once).
  const asked = useRef(new Set<string>());
  const alive = useRef(new AbortController());
  useEffect(() => { const controller = new AbortController(); alive.current = controller; return () => controller.abort(); }, []);
  useEffect(() => {
    if (!page || !nameOf) return;
    for (const actor of [page.currentActor ?? null, ...page.items.map((item) => item.actor)]) {
      if (actor === null || actor === viewerId || asked.current.has(actor)) continue;
      asked.current.add(actor);
      void nameOf(actor).then((name) => { if (name && !alive.current.signal.aborted) setNames((all) => ({ ...all, [actor]: name })); }, () => {});
    }
  }, [page, nameOf, viewerId]);
  const who = (actor: string | null) => (actor === null ? null : actor === viewerId ? "You" : names[actor] ?? null);

  const more = async () => {
    if (!page?.next) return;
    try {
      const next = await api.list(beat.id, { cursor: page.next, limit: PAGE });
      setPage({ ...next, items: [...page.items, ...next.items] });
    } catch { setNotice("Couldn't load more versions. Try again."); }
  };
  const choose = (entry: Entry) => {
    const id = entry.historyId;
    setOpen(open === id ? null : id);
    if (details[id] && details[id] !== "failed") return;
    api.get(beat.id, id).then((detail) => setDetails((all) => ({ ...all, [id]: detail })), () => setDetails((all) => ({ ...all, [id]: "failed" })));
  };
  const grant = (historyId: string, slotKey: string): MediaGrant => (signal) => api.fileAccess(beat.id, historyId, slotKey, signal);
  const download = async (detail: HistoryDetail, file: HistoryDetail["files"][number]) => {
    const id = `${detail.historyId}|${file.slotKey}`;
    if (downloading) return;
    setDownloading(id);
    try {
      const { blob } = await media.grantedFile(grant(detail.historyId, file.slotKey), alive.current.signal);
      saveBlobWithBrowser(blob, file.filename || `${beat.name || "Beat"} ${FILE_TITLES[file.role] ?? file.role}`);
    } catch { if (!alive.current.signal.aborted) setNotice("Couldn't download that file. Try again."); }
    finally { setDownloading(null); }
  };

  const askRestore = async (detail: HistoryDetail) => {
    if (dirty && !(await appConfirm({ title: "Discard your changes?", message: "Edit has changes you haven't saved. Restoring an earlier version discards them.", confirmLabel: "Discard and continue", danger: true }))) return;
    setConfirm(detail);
  };
  const restore = async (detail: HistoryDetail, keepCurrentName = false) => {
    if (!page || !api.restore) return;
    const attempt = `${detail.historyId}|${page.currentVersion}|${keepCurrentName}`;
    const key = keys.current.get(attempt) ?? newKey();
    keys.current.set(attempt, key); // a retry after a lost answer repeats the key
    setRestoring(true);
    try {
      const result = await api.restore(beat.id, detail.historyId, { currentVersion: page.currentVersion, idempotencyKey: key, keepCurrentName });
      player.stop();
      setConfirm(null);
      onRestored?.(beat.id, result);
    } catch (error) {
      const code = error instanceof CatalogApiError ? error.code : null;
      if (code === "NAME_TAKEN" && !keepCurrentName) {
        setRestoring(false);
        if (await appConfirm({ title: "That name is taken", message: `Another beat is already called “${detail.metadata.name}”. Restore everything else and keep the name “${beat.name}”?`, confirmLabel: "Keep name and restore" })) await restore(detail, true);
        return;
      }
      setConfirm(null);
      if (code === "VERSION_CONFLICT") { setNotice(`${beat.name} changed meanwhile. Here is its history again.`); setOpen(null); setReads((n) => n + 1); }
      else setNotice("Couldn't restore that version. Try again.");
    } finally { setRestoring(false); }
  };

  const items = page?.items ?? [];
  const noteOf = (index: number) => {
    const older = items[index + 1];
    const what = older ? describeChange(older.changed) : !page?.next ? "First version" : "";
    return [who(items[index].actor), what].filter(Boolean).join(" · ");
  };
  // My own rows wear my own face (my @'s initial), as friends see it on my beats; the label stays «You».
  const face = (actor: string | null) => {
    const name = actor === viewerId ? viewerName?.replace(/^@/, "") || who(actor) : who(actor);
    return name ? userAvatar({ userId: actor ?? "", handle: name, displayName: name }) : null;
  };
  const playing = player.playing;
  const opened = (entry: Entry) => {
    const detail = details[entry.historyId];
    if (!detail) return <div className="bgo-history-open"><small>Loading…</small></div>;
    if (detail === "failed") return <div className="bgo-history-open"><small>Couldn't read this version. Try again.</small></div>;
    return (
      <div className="bgo-history-open">
        {playing?.id === entry.historyId && <div className="bgo-history-seek" aria-label="Listening progress"><i><i style={{ width: `${playing.length ? Math.min(100, (playing.at / playing.length) * 100) : 0}%` }} /></i><span>{mmss(playing.at)} / {mmss(playing.length)}</span></div>}
        <div className="bgo-history-data">{metaText(detail.metadata) || "No details"}</div>
        {detail.files.map((file) => {
          const title = FILE_TITLES[file.role] ?? file.role;
          return <div className="bgo-history-file" key={file.slotKey}><b>{title}</b><span>{file.filename ?? "—"}</span>
            <Button variant="bare" size={36} icon="download" label={`Download this ${title}`} disabled={downloading !== null} onClick={() => void download(detail, file)} /></div>;
        })}
        {api.restore && <Button className="bgo-history-restore" disabled={restoring} onClick={() => void askRestore(detail)}>Restore this version</Button>}
      </div>
    );
  };

  const count = `${items.length + 1}${page?.next ? "+" : ""} ${items.length || page?.next ? "versions" : "version"}`;
  const summary = failed ? "Couldn't load" : !page ? "Loading…" : items.length === 0 ? "No earlier versions yet"
    : [`Last change ${whenLabel(items[0].archivedAt)}`, who(page.currentActor ?? null)].filter(Boolean).join(" · ");
  const cover = beat.image_preview_base64 || beat.image_base64 || null;
  // While the restore confirmation is up, Escape closes that one, not the window under it.
  const closeWindow = () => { if (confirm) return; player.stop(); setWindowOpen(false); };

  return (
    <section className="bgo-history" aria-label="Version history">
      <List>
        <button type="button" className="bg-row" data-hover="" aria-haspopup="dialog" onClick={() => setWindowOpen(true)}>
          <span className="bg-row-text"><b>Version history{page && items.length > 0 && <span className="bgo-history-count"> · {count}</span>}</b><small>{summary}</small></span>
          <span className="bgo-history-chev" aria-hidden="true">›</span>
        </button>
      </List>
      {windowOpen && (
        <OverLayer onClose={closeWindow}>
          <GlassObject size="medium" title="Version history" tint={cover} onClose={closeWindow}>
            <div className="bgo-history-window">
              <List style={{ marginBottom: 12 }}><Row hover={false} image={cover} title={beat.name} note={[beat.bpm ? `${beat.bpm} BPM` : "", beat.key].filter(Boolean).join(" · ")} meta={page ? count : undefined} /></List>
              {failed ? <p className="bgo-note" data-align="left">Couldn't load the version history. <Button variant="bare" size={36} onClick={() => setReads((n) => n + 1)}>Try again</Button></p>
                : !page ? <p className="bgo-note" data-align="left">Loading…</p>
                : items.length === 0 ? <List><div className="bgo-history-empty"><b>No earlier versions yet</b>They'll appear here when something changes: a file, the cover, the name, BPM, key or tags.</div></List>
                : <List>
                  <Row hover={false} image={face(page.currentActor ?? null)} round title={beat.name} note={[who(page.currentActor ?? null), beat.bpm ? `${beat.bpm} BPM` : "", beat.key, describeChange(items[0].changed)].filter(Boolean).join(" · ")} end={<Chip>Current</Chip>} />
                  {items.map((entry, index) => {
                    const when = whenLabel(entry.archivedAt);
                    const known = details[entry.historyId];
                    const hasMaster = !known || known === "failed" || known.files.some((f) => f.slotKey === "MASTER");
                    return <div key={entry.historyId}>
                      <Row image={face(entry.actor)} round title={when} note={noteOf(index)} current={open === entry.historyId} onClick={() => choose(entry)}
                        end={<Button size={36} variant={playing?.id === entry.historyId ? "primary" : "normal"} icon={playing?.id === entry.historyId ? "pause" : "play"} disabled={!hasMaster}
                          label={playing?.id === entry.historyId ? `Pause the ${when} version` : `Listen to the ${when} version`}
                          onClick={(event) => { event.stopPropagation(); void player.toggle(entry.historyId, grant(entry.historyId, "MASTER")); }} />} />
                      {open === entry.historyId && opened(entry)}
                    </div>;
                  })}
                  {page.next && <Button variant="bare" onClick={() => void more()}>Show earlier versions</Button>}
                </List>}
              {playing && <p className="bgo-note">You're listening to an earlier version. {beat.name} itself hasn't changed.</p>}
              {notice && <p className="bgo-error" role="alert">{notice}</p>}
            </div>
          </GlassObject>
        </OverLayer>
      )}
      {confirm && <RestoreConfirm beat={beat} detail={confirm} who={who(confirm.actor)} shared={shared} busy={restoring} onCancel={() => setConfirm(null)} onRestore={() => void restore(confirm)} />}
    </section>
  );
}

function RestoreConfirm({ beat, detail, who, shared, busy, onCancel, onRestore }: { beat: Beat; detail: HistoryDetail; who: string | null; shared: boolean; busy: boolean; onCancel: () => void; onRestore: () => void }) {
  const m = detail.metadata;
  const when = whenLabel(detail.archivedAt);
  return (
    <OverLayer onClose={busy ? () => {} : onCancel}>
      <GlassObject size="small" title="Restore this version?" onClose={busy ? undefined : onCancel}>
        <List style={{ marginBottom: 14 }}><Row hover={false} title={when} note={[who, metaText(m)].filter(Boolean).join(" · ")} /></List>
        {/* What a restore brings back (cloud-server/catalog/history.js restoreInTx): every field of that state (name, BPM, key, tags,
            rating, colours, cover crop) and the files it had, the cover included. Through a grant, all of it but the owner's rating
            (history.DELEGATED_KEEPS): the collaborator's stars are their own. */}
        {shared ? <>
          <p className="bgo-text"><b>{beat.name}</b> goes back to that version: its name, BPM, key, tags and colours, and the files and cover it had.</p>
          <p className="bgo-text">Everyone it's shared with will hear this version.</p>
        </> : <>
          <p className="bgo-text"><b>{beat.name}</b> goes back to that version: its name, BPM, key, tags, rating and colours, and the files and cover it had.</p>
          <p className="bgo-text">Your links and your profile will play this version.</p>
        </>}
        <p className="bgo-text">The current version stays in the history, so you can come back to it.</p>
        <div className="bgo-pair"><Button size={48} disabled={busy} onClick={onCancel}>Cancel</Button><Button variant="primary" size={48} disabled={busy} onClick={onRestore}>{busy ? "Restoring…" : "Restore"}</Button></div>
      </GlassObject>
    </OverLayer>
  );
}
