// Ola 4 · W5: the owner's profile where the Gallery needs it: the row in Settings → Account, the «My profile» window and
// the @ of what is about to be public (a folder). Without the server's profile capability (`api` null) there is none of
// it and nothing is asked.
import { useCallback, useEffect, useRef, useState } from "react";
import { later } from "../../components/later";
import { ObjectLayer } from "../../components/ObjectLayer";
import { successNotice, type Notice } from "../../lib/notice";
import type { MyProfileLook } from "./MyProfile";
import type { MyProfileApi, MyProfileRead } from "./myProfileApi";
import type { PlanTag } from "./PlanTags";

export const MyProfile = later(() => import("./MyProfile").then((module) => module.MyProfile));

export function useMyProfile({ api, notify, readXConnected, onConnectX, onOpenGallery, look = null, plan = null }: {
  api: MyProfileApi | null; notify: (notice: Notice) => void;
  /** Whether the account signs in with X, asked when the window opens. */ readXConnected: () => Promise<boolean>;
  /** Where X is connected (Settings → Account). */ onConnectX: () => void;
  onOpenGallery: (handle: string) => void;
  /** Ola 8: the account's BeatGaler picture, with the server's pictures; `refresh` reads its invites again as the window opens. */
  look?: (MyProfileLook & { refresh: () => void }) | null;
  /** The account's plan, for its tag by the name. */ plan?: PlanTag | null;
}) {
  const [read, setRead] = useState<MyProfileRead | null>(null);
  const [showing, setShowing] = useState<{ xConnected: boolean } | null>(null);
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

  const close = useCallback(() => setShowing(null), []);
  const refreshLook = look?.refresh;
  const open = useCallback(() => {
    refreshLook?.();
    void readXConnected().catch(() => false).then((xConnected) => setShowing({ xConnected }));
  }, [readXConnected, refreshLook]);
  const layer = api && read && showing && (
    <ObjectLayer kind="share" onClose={close}>
      <MyProfile api={api} read={read} look={look} plan={plan} xConnected={showing.xConnected || Boolean(read.profile?.xVerified)} onClose={close} onStale={() => { void refresh(); }}
        onConnectX={() => { close(); onConnectX(); }} onOpenGallery={onOpenGallery}
        onProfileSaved={(profile, etag) => { latest.current++; setRead({ profile, suggestion: read.suggestion, etag }); }}
        onSaved={() => notify(successNotice("Saved"))} />
    </ObjectLayer>
  );
  return {
    /** The @ as it is today (the suggested one while there is no profile); null while unknown or without the capability. */
    handle: api && read ? read.profile?.handle ?? read.suggestion : null,
    /** «My profile»; present with the capability and once the profile is read. */
    open: api && read ? open : undefined,
    current: api ? read?.profile ?? null : null,
    refresh,
    layer,
  };
}
export type MyProfileScope = ReturnType<typeof useMyProfile>;
