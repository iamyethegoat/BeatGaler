// Ola 4 · W5: the owner's profile where the Gallery needs it: the row in Settings → Account, the Edit profile object and
// the @ of what is about to be public (a folder). Without the server's profile capability (`api` null) there is none of
// it and nothing is asked.
import { useCallback, useEffect, useRef, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { defaultIdempotencyKey } from "../library/catalog/catalogIdempotencyKey";
import { successNotice, type Notice } from "../../lib/notice";
import { EditProfileObject } from "./EditProfileObject";
import type { MyProfileApi, MyProfileRead } from "./myProfileApi";
import type { ProfileImageUpload } from "./profileImageUpload";

export function useMyProfile({ api, photos, notify, readXConnected, onConnectX }: {
  api: MyProfileApi | null; notify: (notice: Notice) => void;
  photos?: ProfileImageUpload | null;
  /** Whether the account signs in with X, asked when the object opens. */ readXConnected: () => Promise<boolean>;
  /** Where X is connected (Settings → Account). */ onConnectX: () => void;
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
  /** The @ under which something is about to be public: the profile's own, made now (with the suggested @) if there was none. */
  const ensureHandle = async (): Promise<string> => {
    const now = read?.profile ? read : await refresh();
    if (!api || !now) throw new Error("profile unavailable");
    if (now.profile) return now.profile.handle;
    const { profile } = await api.putMine({ handle: now.suggestion }, { idempotencyKey: defaultIdempotencyKey(), expectedVersion: null });
    setRead({ profile, suggestion: now.suggestion });
    return profile.handle;
  };

  const layer = api && read && editing && (
    <ObjectLayer kind="share" onClose={close}>
      <EditProfileObject api={api} read={read} xConnected={editing.xConnected || Boolean(read.profile?.xVerified)} onClose={close} onStale={() => { void refresh(); }}
        photos={photos} onPhotoSaved={() => { void refresh(); }}
        onConnectX={() => { close(); onConnectX(); }}
        onSaved={(profile) => { setRead({ profile, suggestion: read.suggestion }); close(); notify(successNotice("Saved")); }} />
    </ObjectLayer>
  );
  return {
    /** The @ as it is today (the suggested one while there is no profile); null while unknown or without the capability. */
    handle: read ? read.profile?.handle ?? read.suggestion : null,
    /** Present with the capability and once the profile is read. */
    edit: api && read ? edit : undefined,
    ensureHandle: api ? ensureHandle : undefined,
    layer,
  };
}
export type MyProfileScope = ReturnType<typeof useMyProfile>;
