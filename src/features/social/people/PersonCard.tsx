// Ola 5 · W3 — a person's card (Studio, Gallery2 Visual: the People card; «Requested», variant A). Friends only, no followers:
// Add friend → Requested (pressing it again cancels) → Friends; a request from them is accepted here or in the Inbox.
import { useId, useRef, useState } from "react";
import { Button, GlassObject } from "../../../design-system/components";
import { successNotice, errorNotice } from "../../../lib/notice";
import type { Notice } from "../../../lib/notice";
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import { Soon } from "../../comingSoon";
import { actionKeys, socialErrorText } from "../socialApi";
import type { PersonItem, Relationship, SocialApi } from "../socialApi";
import { userAvatar } from "../userAvatar";

export function PersonCard({ item, api, onClose, onRelationship, onNotice }: {
  item: PersonItem; api: SocialApi; onClose: () => void; onRelationship: (relationship: Relationship) => void; onNotice: (notice: Notice) => void;
}) {
  const heading = useId();
  const [busy, setBusy] = useState(false);
  const requestId = useRef<string | null>(null);
  const keys = useRef(actionKeys()).current;
  const { user, relationship, status, counts } = item;

  // The request a cancel or an accept answers: the one this card sent, or the one Galer Cloud knows (with where things stand now).
  const pending = async (): Promise<{ relationship?: Relationship; requestId?: string }> => (requestId.current ? { requestId: requestId.current } : api.relationship(user.userId));
  const act = async (name: string, work: (key: string) => Promise<{ next: Relationship; said?: string }>) => {
    if (busy) return;
    setBusy(true);
    const id = `${name}:${user.userId}`;
    try {
      const { next, said } = await work(keys.key(id));
      keys.done(id);
      onRelationship(next);
      if (said) onNotice(successNotice(said));
    } catch (error) {
      if (error instanceof CatalogApiError && error.code === "ALREADY_FRIENDS") { keys.done(id); onRelationship("FRIEND"); }
      else onNotice(errorNotice(socialErrorText(error)));
    } finally { setBusy(false); }
  };
  const add = () => act("add", async (key) => {
    const result = await api.requestFriend(user.userId, key);
    if (result.state === "ACCEPTED") return { next: "FRIEND", said: `You and ${user.handle} are friends` };
    requestId.current = result.requestId;
    return { next: "OUTGOING", said: "Request sent" };
  });
  const cancel = () => act("cancel", async (key) => {
    const now = await pending();
    requestId.current = null;
    if (!now.requestId) return { next: now.relationship ?? "NONE" };
    await api.cancel(now.requestId, key);
    return { next: "NONE", said: "Request canceled" };
  });
  const accept = () => act("accept", async (key) => {
    const now = await pending();
    if (!now.requestId) return { next: now.relationship ?? "NONE" };
    await api.accept(now.requestId, key);
    return { next: "FRIEND", said: `You and ${user.handle} are friends` };
  });

  return (
    <GlassObject size="small" labelledBy={heading} onClose={onClose}>
      <div className="bgs-person">
        <img src={userAvatar(user)} alt="" /><h2 id={heading}>{user.handle}</h2>
        {user.line && <p>{user.line}</p>}
        {status && <p>{status.text}</p>}
        <div className="bgs-counts"><div><b>{counts.friends}</b><span>Friends</span></div>{counts.beats !== undefined && <div><b>{counts.beats}</b><span>Beats</span></div>}</div>
        {/* profile (COMING_SOON): View gallery opens the person's public gallery, which comes with the Ola 4. */}
        <Soon><Button variant="primary" size={48} disabled>View gallery</Button></Soon>
        {relationship === "NONE" && <Button size={48} disabled={busy} onClick={() => void add()}>Add friend</Button>}
        {relationship === "OUTGOING" && <Button size={48} icon="check" disabled={busy} onClick={() => void cancel()}>Requested</Button>}
        {relationship === "INCOMING" && <Button size={48} disabled={busy} onClick={() => void accept()}>Accept request</Button>}
      </div>
    </GlassObject>
  );
}
