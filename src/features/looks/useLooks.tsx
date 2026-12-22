// Ola 8: the account's BeatGaler picture where the Gallery needs it: the account button and its menu («Create profile» until it is made,
// then the picture; «Invite friends»), «Create profile» (also when something is about to be public without a profile), the picture
// editor from Edit profile, and the invite this device kept from a link. Without the server's `looks` capability (`api` null) there is
// none of it and nothing is asked.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlassObject } from "../../design-system/components";
import { ObjectLayer } from "../../components/ObjectLayer";
import { successNotice, type Notice } from "../../lib/notice";
import type { MyProfileApi } from "../profile/myProfileApi";
import { profileRefusalOf } from "../profile/myProfileApi";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { CreateProfileFlow, type FlowStep } from "./CreateProfileFlow";
import { LookEditor } from "./LookEditor";
import { claimPendingInvite, inviteAddress } from "./inviteLink";
import { UnlockLayer } from "./UnlockLayer";
import { revealGroups } from "./PieceReveal";
import type { LooksApi, LooksMe, LooksPalette } from "./looksApi";

export function useLooks({ api, profileApi, profile, notify, onFinished }: {
  api: LooksApi | null; profileApi: MyProfileApi | null;
  profile: { handle: string | null; current: { line: string } | null; refresh: () => Promise<unknown> };
  notify: (notice: Notice) => void;
  /** «Go to profile»: the public profile page, once it exists. */ onFinished: (handle: string | null) => void;
}) {
  const [me, setMe] = useState<LooksMe | null>(null);
  const [palette, setPalette] = useState<LooksPalette | null>(null);
  const [flow, setFlow] = useState<FlowStep | null>(null);
  const [editing, setEditing] = useState(false);
  const ticket = useRef(0);
  const refresh = useCallback(async () => {
    if (!api) return null;
    const mine = ++ticket.current;
    const next = await api.me().catch(() => null);
    if (next && mine === ticket.current) setMe(next);
    return next;
  }, [api]);
  useEffect(() => {
    if (!api) return;
    // An invite kept from a link counts as soon as this account exists (owner, 19-dic); then the picture is read.
    void claimPendingInvite(api.claimInvite).finally(() => { void refresh(); });
    const again = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", again);
    return () => { ticket.current++; document.removeEventListener("visibilitychange", again); };
  }, [api, refresh]);
  const loadPalette = useCallback(async () => {
    if (!api) return null;
    if (palette) return palette;
    const next = await api.palette().catch(() => ({ tones: [], pieces: [] }));
    setPalette(next);
    return next;
  }, [api, palette]);

  const created = Boolean(me?.created);
  const done = me?.setup === "DONE";
  // A piece unlocked at any time (a goal, the month's piece, a gift) shows its screen over the Gallery once (owner, 19-dic). Before the
  // profile is finished, «Create profile» shows them itself. Seen (or set aside with «Not now»), the server stops calling them new.
  const unlocks = useMemo(() => (me && done ? revealGroups(me.items, (item) => item.isNew) : []), [me, done]);
  const [unlocksOff, setUnlocksOff] = useState(false);
  const closeUnlocks = useCallback(() => {
    setUnlocksOff(true);
    if (!api) return;
    void api.seen().catch(() => undefined).finally(() => { void refresh().then(() => setUnlocksOff(false)); });
  }, [api, refresh]);
  /** «Create profile», or where it left off. */
  const openCreate = useCallback(() => {
    if (!api || !me) return;
    void loadPalette().then(() => setFlow(me.setup === "NONE" ? "wall" : profile.current ? "editor" : "line"));
  }, [api, me, loadPalette, profile.current]);
  const openEditor = useCallback(() => { if (api && me?.created) setEditing(true); }, [api, me]);

  const saveLine = useCallback(async (line: string): Promise<{ handle: string } | { error: string }> => {
    if (!profileApi) return { error: "Couldn't save. Try again." };
    try {
      const read = await profileApi.getMine();
      const current = read.profile;
      if (current && current.line === line) return { handle: current.handle };
      const patch = current ? { line } : { handle: read.suggestion, line };
      const saved = await profileApi.putMine(patch, { idempotencyKey: defaultIdempotencyKey(), expectedVersion: current?.version ?? null, etag: read.etag });
      void profile.refresh();
      return { handle: saved.profile.handle };
    } catch (error) {
      const refusal = profileRefusalOf(error);
      return { error: refusal.kind === "line" ? "That line can't be used." : refusal.kind === "changed" ? "Your profile changed. Try again." : "Couldn't save. Try again." };
    }
  }, [profileApi, profile]);

  const copyInvite = useCallback(() => {
    const handle = me?.invite?.handle ?? profile.handle;
    if (!handle) return;
    void navigator.clipboard?.writeText(`https://${inviteAddress(handle)}`).then(() => notify(successNotice("Invite link copied")), () => undefined);
  }, [me, profile.handle, notify]);

  const layer = api && me && (<>
    {flow && palette && <CreateProfileFlow api={api} me={me} initialStep={flow} handle={profile.handle} line={profile.current?.line ?? null} palette={palette}
      saveLine={saveLine} onLooks={setMe}
      onFinished={() => { setFlow(null); void refresh(); onFinished(profile.handle); }} />}
    {!flow && !editing && !unlocksOff && unlocks.length > 0 && <UnlockLayer api={api} me={me} groups={unlocks} onLooks={setMe} onClose={closeUnlocks} />}
    {editing && me.created && <ObjectLayer kind="share" onClose={() => setEditing(false)}>
      <GlassObject size="large" title={undefined} labelledBy={undefined} onClose={() => setEditing(false)}>
        <LookEditor api={api} me={me} handle={profile.handle} line={profile.current?.line ?? null} onStale={() => { void refresh(); }}
          onCopied={() => notify(successNotice("Invite link copied"))}
          onSaved={(next) => { setMe((now) => (now ? { ...now, ...next } : now)); setEditing(false); notify(successNotice("Saved")); void refresh(); }} />
      </GlassObject>
    </ObjectLayer>}
  </>);

  return {
    /** The server has pictures (the capability) and the account's was read. */
    enabled: Boolean(api && me),
    me,
    /** No profile yet, or «Create profile» left halfway: the account button shows its dot and the menu says «Create profile». */
    needsProfile: Boolean(api && me && !done),
    created,
    openCreate,
    openEditor: created ? openEditor : undefined,
    copyInvite: done && (me?.invite?.handle ?? profile.handle) ? copyInvite : undefined,
    /** Invites this month toward the first prize still to get (for the menu: «1/3»). */
    inviteProgress: me?.invite ? (() => {
      const next = me.invite.tiers.find((tier) => !tier.owned);
      return next ? `${Math.min(me.invite.joinedThisMonth, next.target)}/${next.target}` : `${me.invite.joinedThisMonth}`;
    })() : null,
    refresh,
    layer,
  };
}
export type LooksScope = ReturnType<typeof useLooks>;
