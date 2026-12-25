// Ola 6 · Cowork — «Invite to collaborate» on one of my own folders (Studio sketch o6-invite-folder, DISENO-OLA6 §3 and §7; owner's decision
// 19-dic-2026: only folders are shared, never a single beat). One object invites and shows who is already in, so removing someone needs no other screen:
//  - «Copy invite link» on top: a one-time link (/collab#…) for one person, seven days, needs signing in; accepting makes you friends.
//  - pick one friend (search) and «Invite <name>»; it waits in their Inbox for seven days.
//  - who is in: Remove (collaborating) or Cancel (invited, or the open link).
// Every write carries its own idempotency key (one per action until it succeeds) and, on a grant, If-Match of the version read.
import "./cowork.css";
import "../../../components/objects.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Field, GlassObject, Icon, List, Row } from "../../../design-system/components";
import { successNotice, type Notice } from "../../../lib/notice";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import type { CatalogCoworkApi, CoworkGrant, CoworkScope } from "../../library/catalog/catalogCoworkApi";
import { actionKeys, socialApi, type SocialApi, type UserCard } from "../socialApi";
import { loadFriends } from "../send/sendToFriend";
import { userAvatar } from "../userAvatar";
import { codeOf } from "../../../lib/errorCode";
import { COWORK_CAN, COWORK_FOLDER_LATER, COWORK_OWNER_ONLY, coworkErrorText, type CoworkTargetKind } from "./coworkText";

/** What is shared: one of my folders, as the object's first row shows it (only folders are shared). */
export interface InviteSubject { kind: Extract<CoworkTargetKind, "FOLDER">; id: string; name: string; image: string | null; note: string }

const scopeOf = (subject: InviteSubject): CoworkScope => ({ folderId: subject.id });
const nameOf = (user: UserCard) => user.displayName || user.handle;

/** The grants I gave on this target (pending ones and the open link included), every page. */
async function grantsOn(api: CatalogCoworkApi, subject: InviteSubject, signal: AbortSignal) {
  const found: CoworkGrant[] = [];
  let cursor: string | null = null;
  do {
    const page = await api.list("mine", { cursor, limit: 50 }, signal);
    found.push(...page.items.filter((grant) => grant.target === subject.kind && grant.targetId === subject.id));
    cursor = page.next;
  } while (cursor && !signal.aborted);
  return found;
}

export function InviteToCollaborate({ api, subject, social = socialApi(), notify, onClose, writeText = (text) => navigator.clipboard.writeText(text) }: {
  api: CatalogCoworkApi; subject: InviteSubject; social?: Pick<SocialApi, "friends">; notify: (notice: Notice) => void; onClose: () => void;
  writeText?: (text: string) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<UserCard | null>(null);
  const [friends, setFriends] = useState<UserCard[] | null>(null);
  const [grants, setGrants] = useState<CoworkGrant[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const keys = useMemo(() => actionKeys(), []);
  const reload = useCallback(() => setReads((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    void loadFriends(social, controller.signal).then(setFriends, (e) => { if (!controller.signal.aborted) setError(coworkErrorText(e)); });
    return () => controller.abort();
  }, [social]);
  useEffect(() => {
    const controller = new AbortController();
    void grantsOn(api, subject, controller.signal).then(setGrants, (e) => { if (!controller.signal.aborted) setError(coworkErrorText(e)); });
    return () => controller.abort();
  }, [api, subject, reads]);

  /** One write: busy while it runs, its key kept for a retry until it succeeds; a stale or gone grant is read again. */
  const write = async (action: string, run: (key: string) => Promise<void>, refusal: (error: unknown) => string) => {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      await run(keys.key(action));
      keys.done(action);
    } catch (e) {
      const code = codeOf(e);
      if (code === "VERSION_CONFLICT" || code === "NOT_FOUND" || code === "COWORK_EXISTS") { keys.done(action); reload(); }
      setError(refusal(e));
    } finally { setBusy(null); }
  };

  const copyLink = () => write(`link:${subject.kind}:${subject.id}`, async (key) => {
    let link = await api.inviteLink(scopeOf(subject), key);
    // A repeat of a request whose answer was lost describes the link as it is now: used or cancelled, ask for the open one.
    if (!link.path) link = await api.inviteLink(scopeOf(subject), defaultIdempotencyKey());
    if (!link.path) throw new Error("no link");
    await writeText(new URL(link.path, window.location.origin).href);
    notify(successNotice("Invite link copied"));
    reload();
  }, (e) => (e instanceof Error && e.name === "NotAllowedError" ? "Couldn't copy the link." : coworkErrorText(e)));

  const invite = (friend: UserCard) => write(`invite:${friend.userId}:${subject.kind}:${subject.id}`, async (key) => {
    await api.invite(friend.userId, scopeOf(subject), key);
    notify(successNotice(`Invitation sent to ${nameOf(friend)}`));
    onClose();
  }, (e) => coworkErrorText(e, nameOf(friend)));

  const close = (grant: CoworkGrant, who: string | null) => {
    const op = grant.state === "ACTIVE" ? "revoke" : "cancel";
    return write(`${op}:${grant.grantId}:${grant.version}`, async (key) => {
      await api[op](grant, key);
      notify(successNotice(op === "revoke" ? `${who ?? "They"} no longer ${who ? "has" : "have"} access` : who ? "Invitation cancelled" : "Invite link cancelled"));
      if (picked?.userId === grant.guestId) setPicked(null);
      reload();
    }, (e) => coworkErrorText(e));
  };

  const byGuest = new Map((grants ?? []).filter((grant) => grant.guestId).map((grant) => [grant.guestId!, grant]));
  const openLink = grants?.find((grant) => grant.guestId === null && grant.state === "PENDING");
  const needle = query.trim().toLowerCase();
  const matches = friends?.filter((user) => `${user.handle} ${user.displayName}`.toLowerCase().includes(needle));
  const who = picked ? nameOf(picked) : "Your friend";

  return (
    <GlassObject size="small" title="Invite to collaborate" onClose={onClose}>
      <List style={{ marginBottom: 12 }}><Row hover={false} image={subject.image} title={subject.name} note={subject.note} /></List>
      <List style={{ marginBottom: 12 }}>
        <Row hover={false} title="Copy invite link" note="One person · 7 days · you become friends"
          end={<Button size={36} icon="link" disabled={Boolean(busy)} onClick={() => void copyLink()}>Copy</Button>} />
        {openLink && <Row hover={false} title="Invite link" note="Not used yet" end={<Button size={36} disabled={Boolean(busy)} onClick={() => void close(openLink, null)}>Cancel</Button>} />}
      </List>
      <Field label="Search friends" icon="search" clearable placeholder="Search friends" value={query} onChange={setQuery} style={{ width: "100%", marginBottom: 12 }} />
      <List style={{ maxHeight: 268, overflow: "auto" }}>
        {matches?.map((user) => {
          const grant = byGuest.get(user.userId);
          if (grant) return <Row key={user.userId} hover={false} image={userAvatar(user)} round title={nameOf(user)} note={grant.state === "ACTIVE" ? "Collaborating" : "Invited · waiting for an answer"}
            end={<Button size={36} disabled={Boolean(busy)} onClick={() => void close(grant, nameOf(user))}>{grant.state === "ACTIVE" ? "Remove" : "Cancel"}</Button>} />;
          const current = picked?.userId === user.userId;
          return <Row key={user.userId} image={userAvatar(user)} round title={nameOf(user)} note={user.line?.trim() || undefined} current={current}
            end={current ? <Icon name="check" /> : undefined} onClick={() => { if (!busy) { setError(""); setPicked(current ? null : user); } }} />;
        })}
        {!matches?.length && <Row hover={false} title={friends ? (friends.length ? "No friends found" : "Add friends in People to invite them") : "Loading friends…"} />}
      </List>
      <div className="bgc-can">
        <span>{who} will be able to</span>
        <ul>
          {COWORK_CAN.map((line) => <li key={line}><Icon name="check" />{line}</li>)}
          {subject.kind === "FOLDER" && <li><Icon name="check" /><b>{COWORK_FOLDER_LATER}</b></li>}
        </ul>
      </div>
      {error && <div className="bgc-alert" role="alert">{error}</div>}
      <Button className="bgo-wide" variant="primary" size={48} disabled={!picked || Boolean(busy)} onClick={() => { if (picked) void invite(picked); }}>
        {busy?.startsWith("invite:") ? "Inviting…" : picked ? `Invite ${nameOf(picked)}` : "Invite"}
      </Button>
      <p className="bgo-note">What they change is what your links play.<br />{COWORK_OWNER_ONLY}</p>
    </GlassObject>
  );
}
