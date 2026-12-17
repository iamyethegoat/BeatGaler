import { useEffect, useMemo, useState } from "react";
import { Button, Field, GlassObject, Icon, List, Row, shortKey, Switch } from "../../../design-system/components";
import type { Beat } from "../../../types";
import { socialApi, socialErrorText, type UserCard } from "../socialApi";
import { userAvatar } from "../userAvatar";
import { loadFriends, sender, sendError, type Send } from "./sendToFriend.ts";
import "./send.css";

type SendableBeat = Pick<Beat, "id" | "name" | "bpm" | "key" | "downloadable"> &
  Partial<Pick<Beat, "image_preview_base64" | "image_base64">>;

export function SendToFriend({ beats, send, onClose, onSent, recipient }: {
  beats: readonly SendableBeat[]; recipient?: UserCard; send: Send; onClose: () => void; onSent: () => void;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>(() => recipient ? [recipient.userId] : []);
  const [friends, setFriends] = useState<UserCard[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const downloadable = beats.some(beat => beat.downloadable);
  const [download, setDownload] = useState(downloadable);
  const submit = useMemo(() => sender(send), [send]);
  useEffect(() => {
    if (recipient) return;
    const controller = new AbortController();
    void loadFriends(socialApi(), controller.signal).then(setFriends, e => {
      if (!controller.signal.aborted) setError(socialErrorText(e));
    });
    return () => controller.abort();
  }, [recipient]);
  const pick = (id: string) => {
    if (busy) return;
    setError("");
    if (picked.includes(id)) setPicked(picked.filter(item => item !== id));
    else if (picked.length < 10) setPicked([...picked, id]);
    else setError("Choose up to 10 friends.");
  };
  const deliver = async () => {
    setBusy(true);
    setError("");
    try {
      await submit({ beatIds: beats.map(b => b.id), toUserIds: [...picked].sort(), allowDownload: download && downloadable });
      onSent();
    } catch (e) { setError(sendError(e)); setBusy(false); }
  };
  const matches = friends?.filter(user => `${user.handle} ${user.displayName}`.toLowerCase().includes(query.trim().toLowerCase()));
  const first = beats[0];
  return (
    <GlassObject size="small" title="Send to friend" onClose={onClose}>
      <List style={{ marginBottom: 12 }}><Row hover={false} image={first.image_preview_base64 || first.image_base64}
        title={beats.length === 1 ? first.name : `${beats.length} beats`}
        note={beats.length === 1 ? [first.bpm && `${first.bpm} BPM`, shortKey(first.key), !downloadable && "listen only"].filter(Boolean).join(" · ") : beats.map(b => b.name).join(", ")} /></List>
      {recipient ? <List><Row hover={false} image={userAvatar(recipient)} round title={recipient.displayName || recipient.handle} end={<Icon name="check" />} /></List> : <>
        <Field label="Search friends" icon="search" clearable placeholder="Search friends" value={query} onChange={setQuery} style={{ width: "100%", marginBottom: 12 }} />
        <List style={{ height: 268, overflow: "auto" }}>
          {matches?.map(user => <Row key={user.userId} image={userAvatar(user)} round title={user.displayName || user.handle} note={user.line?.trim() || undefined}
            current={picked.includes(user.userId)} end={picked.includes(user.userId) ? <Icon name="check" /> : undefined} onClick={() => pick(user.userId)} />)}
          {!matches?.length && !error && <Row hover={false} title={friends ? "No friends found" : "Loading friends…"} />}
        </List>
      </>}
      <List style={{ marginTop: 12 }}>
        <Row hover={false} title="Allow download" note={downloadable ? "They can download it and save a copy" : "This beat can't be downloaded or saved"}
          end={<span className={downloadable ? undefined : "o45-off"}><Switch label="Allow download" disabled={!downloadable || busy} checked={download && downloadable} onChange={setDownload} /></span>} />
      </List>
      {error && <div role="alert">{error}</div>}
      <Button className="bgo-wide" variant="primary" size={48} disabled={!picked.length || busy} onClick={() => void deliver()}>
        {busy ? "Sending…" : picked.length ? `Send to ${picked.length} ${picked.length === 1 ? "friend" : "friends"}` : "Send"}
      </Button>
    </GlassObject>
  );
}
