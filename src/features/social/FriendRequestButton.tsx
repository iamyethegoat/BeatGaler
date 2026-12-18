import { useRef, useState } from "react";
import { Button } from "../../design-system/components";
import { successNotice, errorNotice, type Notice } from "../../lib/notice";
import { CatalogApiError } from "../library/catalog/catalogHttp";
import { actionKeys, socialErrorText, type UserCard, type Relationship, type SocialApi } from "./socialApi";

export function FriendRequestButton({ user, relationship, api, onRelationship, onNotice, primary, size }: {
  user: UserCard; relationship: Relationship; api: SocialApi;
  onRelationship: (relationship: Relationship) => void; onNotice: (notice: Notice) => void;
  primary?: boolean; size?: 44 | 48;
}) {
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const requestId = useRef<string | null>(null);
  const keys = useRef(actionKeys()).current;

  // The request a cancel or an accept answers: the one this card sent, or the one Galer Cloud knows (with where things stand now).
  const pending = async (): Promise<{ relationship?: Relationship; requestId?: string }> => (requestId.current ? { requestId: requestId.current } : api.relationship(user.userId));
  const act = async (name: string, work: (key: string) => Promise<{ next: Relationship; said?: string }>) => {
    if (acting.current) return;
    acting.current = true;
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
    } finally { acting.current = false; setBusy(false); }
  };
  const add = () => act("add", async (key) => {
    const result = await api.requestFriend(user.userId, key);
    if (result.state === "ACCEPTED") return { next: "FRIEND", said: `You and ${user.handle} are friends` };
    requestId.current = result.requestId;
    return { next: "OUTGOING", said: "Request sent" };
  });
  const cancel = () => act("cancel", async (key) => {
    const now = await pending();
    if (!now.requestId) return { next: now.relationship ?? "NONE" };
    await api.cancel(now.requestId, key);
    requestId.current = null;
    return { next: "NONE", said: "Request canceled" };
  });
  const accept = () => act("accept", async (key) => {
    const now = await pending();
    if (!now.requestId) return { next: now.relationship ?? "NONE" };
    await api.accept(now.requestId, key);
    return { next: "FRIEND", said: `You and ${user.handle} are friends` };
  });

  return <>
    {relationship === "NONE" && <Button variant={primary ? "primary" : "normal"} size={size} disabled={busy} onClick={() => void add()}>Add friend</Button>}
    {relationship === "OUTGOING" && <Button size={size} icon="check" disabled={busy} onClick={() => void cancel()}>Requested</Button>}
    {relationship === "INCOMING" && <Button size={size} disabled={busy} onClick={() => void accept()}>Accept request</Button>}
  </>;
}
