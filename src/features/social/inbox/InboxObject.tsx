// Ola 5 · W2 — the Inbox: the approved glass object (Studio, Gallery2 Visual), with an internally scrolling list when it fills.
// Each notice has its X (removed at once, put back if Galer Cloud refuses). A friend request answers with Accept / Decline.
// Closing marks everything shown as read. The one Inbox of the product: moderation notices (Ola 4) come first as rows built by their
// owner (`notices`); where friends are off (`social` false) it shows only those.
// Ola 6: a Cowork invitation answers with Accept / Decline on its grant; accepted, it says the item is in your gallery and «Open» goes there.
// Without the server's cowork capability (`cowork` null) invitations are not shown: nothing here could answer them.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, GlassObject, List, Row } from "../../../design-system/components";
import { FloatingNotice } from "../../../components/FloatingNotice";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { errorNotice, successNotice } from "../../../lib/notice";
import type { Notice } from "../../../lib/notice";
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import type { CatalogCopyTarget } from "../../library/catalog/catalogCommandsApi";
import type { SaveCopyResult } from "../../library/catalog/catalogCopies";
import type { CatalogCoworkApi } from "../../library/catalog/catalogCoworkApi";
import { openPurchase } from "../../store/orders/usePurchasesInGallery";
import { openCoworkInGallery } from "../cowork/coworkOpen";
import { coworkErrorText } from "../cowork/coworkText";
import { useCoworkAnswers } from "../cowork/useCoworkAnswers";
import { actionKeys, socialApi, socialErrorText } from "../socialApi";
import type { Notification, SocialApi } from "../socialApi";
import { inboxSummary, useInboxSummary } from "../inboxSummary";
import { socialView, useSocialView } from "../socialView";
import { userAvatar } from "../userAvatar";
import { useInboxPlayer, type AcquireInbox, type InboxFile } from "./useInboxPlayer";
import { openSales } from "../../store/seller/storeReturn";
import { inboxRows } from "./inboxRows";
import type { InboxAction, InboxRowModel, TitlePart } from "./inboxRows";

/** Limit the list so older notices can scroll inside the object. */
const LIST_MAX_HEIGHT = 352;
const LABEL: Record<InboxAction, string> = { ACCEPT: "Accept", DECLINE: "Decline" };
const bySeq = (a: Notification, b: Notification) => b.seq - a.seq;
const Title = ({ parts }: { parts: TitlePart[] }) => <span style={{ fontWeight: 500 }}>{parts.map((part, index) => typeof part === "string" ? part : <b key={index}>{part.bold}</b>)}</span>;

type InboxPorts = {
  acquire?: AcquireInbox;
  /** Downloads a received beat: the MP3 with its tags and cover. */ file?: InboxFile;
  pauseGallery?: () => void;
  onSaveCopy?: (target: CatalogCopyTarget) => Promise<SaveCopyResult>;
  /** Rows that are not social notices (hidden content and its appeal). */ notices?: ReactNode[];
  /** Ola 6: answers Cowork invitations; null or absent without the server's cowork capability. */ cowork?: CatalogCoworkApi | null;
  /** Ola 6: an invitation was accepted here: the Gallery asks again for its beats and tags (the shared item and «Shared» show up now). */
  onCoworkAccepted?: () => void;
};

export function InboxObject({ acquire, file, pauseGallery, onSaveCopy, notices, cowork = null, onCoworkAccepted, social = true, api = socialApi(), onClose, onChanged, now = Date.now }: InboxPorts & {
  /** Friends are on in Galer Cloud; off: only `notices`. */ social?: boolean; api?: SocialApi; onClose: () => void; /** The counts changed (read, removed, answered): ask for the summary again. */ onChanged?: () => void; now?: () => number;
}) {
  const [items, setItems] = useState<Notification[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const saving = useRef(new Set<string>());
  const [copies, setCopies] = useState<Record<string, "saving" | "saved">>({});
  const player = useInboxPlayer(acquire, file, pauseGallery, () => setNotice(errorNotice("Couldn’t play this beat. Try again.")));
  const keys = useRef(actionKeys()).current;
  const invitations = useCoworkAnswers(cowork);
  // What closing marks as read: up to the newest notice shown, if any shown was unread.
  const read = useRef({ through: 0, unread: false });
  const changed = useRef(onChanged); changed.current = onChanged;

  const load = useCallback(async (before: string | null) => {
    try {
      const page = await api.inbox(before);
      for (const item of page.items) { read.current.through = Math.max(read.current.through, item.seq); read.current.unread ||= item.unread; }
      setItems((list) => (before ? [...(list ?? []), ...page.items] : page.items));
      setNext(page.next);
      setFailed(false);
    } catch (error) {
      if (!before) setFailed(true);
      setNotice(errorNotice(socialErrorText(error)));
    }
  }, [api]);
  useEffect(() => { if (social) void load(null); }, [load, social]);
  useEffect(() => () => {
    const { through, unread } = read.current;
    if (!unread) return;
    read.current.unread = false;
    void api.markRead(through).catch(() => undefined).finally(() => changed.current?.());
  }, [api]);

  const take = (seq: number) => {
    const removed = items?.find((item) => item.seq === seq);
    setItems((list) => list?.filter((item) => item.seq !== seq) ?? list);
    return () => { if (removed) setItems((list) => (list ? [...list.filter((item) => item.seq !== seq), removed].sort(bySeq) : list)); };
  };
  const remove = async (seq: number) => {
    if (player.active === seq) player.stop();
    const undo = take(seq);
    try { await api.dismiss(seq); changed.current?.(); }
    catch (error) { undo(); setNotice(errorNotice(socialErrorText(error))); }
  };
  const answerInvitation = async (row: InboxRowModel, action: InboxAction) => {
    if (!row.cowork || busy !== null) return;
    setBusy(row.seq);
    try {
      const outcome = await invitations.answer(row.cowork, row.seq, action);
      if (outcome === "declined") take(row.seq);
      if (outcome === "accepted") { setNotice(successNotice("Added to your gallery")); onCoworkAccepted?.(); }
      changed.current?.();
    } catch (error) { setNotice(errorNotice(coworkErrorText(error))); }
    finally { setBusy(null); }
  };
  const answer = async (row: InboxRowModel, action: InboxAction) => {
    if (row.cowork) return answerInvitation(row, action);
    if (!row.requestId || busy !== null) return;
    const id = `${action}:${row.requestId}`;
    setBusy(row.seq);
    // Answering retracts the request's notice in Galer Cloud: it leaves the list now and comes back only if the answer fails.
    const undo = take(row.seq);
    try {
      if (action === "ACCEPT") await api.accept(row.requestId, keys.key(id));
      else await api.decline(row.requestId, keys.key(id));
      keys.done(id);
      if (action === "ACCEPT" && row.actor) setNotice(successNotice(`You and ${row.actor.handle} are friends`));
      changed.current?.();
    } catch (error) {
      if (error instanceof CatalogApiError && error.status === 404) { keys.done(id); changed.current?.(); }
      else undo();
      setNotice(errorNotice(socialErrorText(error)));
    } finally { setBusy(null); }
  };

  const rows = useMemo(() => inboxRows(items ?? [], now()).filter((row) => !row.cowork || cowork), [items, now, cowork]);
  const open = (seq: number) => {
    const request = invitations.accepted.get(seq);
    if (!request) return;
    socialView.go("gallery");
    onClose();
    openCoworkInGallery(request);
  };
  function beatActions(row: InboxRowModel) {
    if (!row.beatId || !row.actor) return undefined;
    const { beatId, actor: { userId: ownerId } } = row;
    const key = JSON.stringify([ownerId, beatId]);
    const state = row.saved ? "saved" : copies[key];
    const save = row.canSave && onSaveCopy;
    return <>
      {acquire && <Button size={36} variant={save ? "primary" : "normal"}
        onClick={() => void player.play(row.seq, ownerId, beatId)}>{player.active === row.seq ? "Stop" : "Play"}</Button>}
      {player.canDownload && <Button size={36} variant="bare" icon="download" label={'Download ' + (row.beatName || "beat")}
        onClick={() => void player.download(row.seq, ownerId, beatId, { name: row.beatName ?? "", bpm: row.beatBpm ?? null, key: row.beatKey ?? null, artist: row.actor ? row.actor.handle : null },
          () => setNotice(errorNotice("Couldn't download this beat. Try again.")))} />}
      {save && <Button size={36} icon={state === "saved" ? "check" : undefined} disabled={Boolean(state)} onClick={async () => {
        if (saving.current.has(key)) return;
        saving.current.add(key);
        setCopies(old => ({ ...old, [key]: "saving" }));
        try {
          const result = await save({ ownerId, beatId });
          if (result.status === "saved" || result.status === "already") {
            setCopies(old => ({ ...old, [key]: "saved" }));
            if (result.status === "already" && result.beatId) onClose();
            return;
          }
        } catch {
          setNotice(errorNotice("Couldn't save the copy. Try again."));
        } finally {
          saving.current.delete(key);
          setCopies(old => {
            if (old[key] !== "saving") return old;
            const next = { ...old };
            delete next[key];
            return next;
          });
        }
      }}>{state === "saved" ? "Saved" : state === "saving" ? "Saving…" : "Save a copy"}</Button>}
    </>;
  }
  return (
    <>
      <GlassObject size="medium" title="Inbox" onClose={onClose}>
        <List style={{ maxHeight: LIST_MAX_HEIGHT, overflowY: "auto" }}>
          {notices}
          {rows.map((row) => invitations.accepted.has(row.seq) ? (
            <Row key={row.seq} wrap image={row.actor ? userAvatar(row.actor) : null} round title={<Title parts={["You're collaborating on ", { bold: row.cowork!.name }]} />}
              note={`With ${row.actor ? row.actor.displayName || row.actor.handle : "your friend"} · In your gallery`} end={<Button size={36} onClick={() => open(row.seq)}>Open</Button>}
              // Accepting already took the invitation out of the Inbox in Galer Cloud: removing it here is only local.
              onRemove={() => { take(row.seq); }} />
          ) : (
            <Row key={row.seq} wrap={Boolean(row.cowork)} image={row.actor ? userAvatar(row.actor) : row.image ?? null} round title={<Title parts={row.title} />} note={row.note} unread={row.unread} meta={row.meta}
              end={player.gone.has(row.seq) || invitations.gone.has(row.seq) ? <><span>No longer available</span><Button size={36} onClick={() => void remove(row.seq)}>Remove</Button></>
                : row.orderId ? <Button size={36} variant="primary" onClick={() => { socialView.go("gallery"); onClose(); openPurchase(row.orderId!); }}>Open</Button>
                : row.sale ? <Button size={36} onClick={() => { onClose(); openSales(); }}>View</Button>
                : row.beatId ? beatActions(row)
                : row.actions.length ? <>{row.actions.map((action, index) => (
                <Button key={action} size={36} variant={index === 0 && row.actions.length > 1 ? "primary" : "normal"} disabled={busy !== null} onClick={() => void answer(row, action)}>{LABEL[action]}</Button>
              ))}</> : undefined}
              onRemove={() => void remove(row.seq)} />
          ))}
          {(items !== null || !social) && rows.length === 0 && !notices?.length && <Row hover={false} title="Nothing new" note="You're all caught up" />}
          {failed && <Row hover={false} title="Inbox unavailable" note="Could not reach Galer Cloud" end={<Button size={36} onClick={() => void load(null)}>Try again</Button>} />}
          {next && <Row title="Show older" onClick={() => void load(next)} />}
        </List>
      </GlassObject>
      <FloatingNotice notice={notice} onDismiss={() => setNotice(null)} />
    </>
  );
}

/** The Inbox over whatever page is open, while the social view says it is open. */
export function InboxLayer(props: InboxPorts) {
  const { inbox } = useSocialView();
  const social = useInboxSummary().status === "on";
  if (!inbox) return null;
  return (
    <ObjectLayer kind="social" onClose={socialView.closeInbox}>
      <InboxObject {...props} social={social} onClose={socialView.closeInbox} onChanged={() => inboxSummary().refresh()} />
    </ObjectLayer>
  );
}
