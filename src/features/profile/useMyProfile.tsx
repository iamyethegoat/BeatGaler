// Ola 4 · W5: the owner's profile where the Gallery needs it: the row in Settings → Account, the Edit profile object and
// the @ of what is about to be public (a folder). Without the server's profile capability (`api` null) there is none of
// it and nothing is asked.
import { useCallback, useEffect, useRef, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { successNotice, type Notice } from "../../lib/notice";
import { EditProfileObject } from "./EditProfileObject";
import type { MyProfileApi, MyProfileRead } from "./myProfileApi";
import type { LookLayer } from "../looks/looksApi";

export function useMyProfile({ api, notify, readXConnected, onConnectX, picture = null }: {
  api: MyProfileApi | null; notify: (notice: Notice) => void;
  /** Whether the account signs in with X, asked when the object opens. */ readXConnected: () => Promise<boolean>;
  /** Where X is connected (Settings → Account). */ onConnectX: () => void;
  /** Ola 8: the account's BeatGaler picture and its editor, with the server's pictures. */
  picture?: { layers: readonly LookLayer[]; onEdit: () => void } | null;
}) {
  const [read, setRead] = useState<MyProfileRead | null>(null);
  const [editing, setEditing] = useState<{ xConnected: boolean } | null>(null);
  const latest = useRef(0);
  const refresh = useCallback(async (): Promise<MyProfileRead | null> => {
    if (!api) return null;
    const ticket = ++latest.current;
    // A failed read keeps what was known.
    const next = await api.getMine().catch(() => null);
    if (next && ticket === latest.current) setRead(next);
    return next;
  }, [api]);
  useEffect(() => { void refresh(); return () => { latest.current++; }; }, [refresh]);

  const close = useCallback(() => setEditing(null), []);
  const edit = () => { void readXConnected().catch(() => false).then((xConnected) => setEditing({ xConnected })); };
  const layer = api && read && editing && (
    <ObjectLayer kind="share" onClose={close}>
      <EditProfileObject api={api} read={read} picture={picture && { layers: picture.layers, onEdit: () => { close(); picture.onEdit(); } }} xConnected={editing.xConnected || Boolean(read.profile?.xVerified)} onClose={close} onStale={() => { void refresh(); }}
        onConnectX={() => { close(); onConnectX(); }}
        onSaved={(profile, etag) => { latest.current++; setRead({ profile, suggestion: read.suggestion, etag }); close(); notify(successNotice("Saved")); }} />
    </ObjectLayer>
  );
  return {
    /** The @ as it is today (the suggested one while there is no profile); null while unknown or without the capability. */
    handle: api && read ? read.profile?.handle ?? read.suggestion : null,
    /** Present with the capability and once the profile is read. */
    edit: api && read ? edit : undefined,
    current: api ? read?.profile ?? null : null,
    refresh,
    layer,
  };
}
export type MyProfileScope = ReturnType<typeof useMyProfile>;
