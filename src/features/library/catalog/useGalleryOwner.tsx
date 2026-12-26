// The owner of the Gallery, as the others see them, and what they sell: the BeatGaler picture, «My profile», who sees each beat, the store,
// moderation's word, and the account's corner of every header.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Beat } from "../../../types";
import { getBeatGalerAccountInfo } from "../../auth/accountApi";
import { canUpgrade } from "../../billing/billingPresentation";
import { setOwnerLooksSource } from "../../looks/ownerLooks";
import { useLooks } from "../../looks/useLooks";
import { useOwnerModeration } from "../../moderation/useOwnerModeration";
import { takeMyProfileRequest } from "../../profile/galleryIntent";
import { publicProfilePath } from "../../profile/publicProfileApi";
import { useMyProfile } from "../../profile/useMyProfile";
import { useSelling } from "../../store/seller/useSelling";
import { AccountMenu, type AccountLook } from "../shell/HeaderMenus";
import { useCatalogBeatVisibility } from "./catalogBeatVisibility";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogGalleryScope } from "./useCatalogGalleryScope";

const openPublicProfile = (handle: string) => window.location.assign(publicProfilePath({ handle }));
/** Whether the account signs in with X («My profile»: its @ is its X username). */
const readXConnected = () => getBeatGalerAccountInfo().then((account) => Boolean(account.providers?.x?.connected));

type LooksProfile = { handle: string | null; current: { line: string } | null; refresh: () => Promise<unknown> };

export function useGalleryOwner({ services, accountId, scope, phone, sharedOpen }: {
  services: CatalogServices; accountId: string; scope: CatalogGalleryScope; phone: boolean; /** The open window is a friend's beat. */ sharedOpen: boolean;
}) {
  const { actions } = scope;
  const { drawer, setDrawer } = scope.editor;
  const plan = scope.settings.plans.current;

  // The picture and the profile need each other: the picture reads the profile as it is now, through this ref.
  const latestProfile = useRef<LooksProfile>({ handle: null, current: null, refresh: async () => null });
  const looks = useLooks({
    api: services.looks ?? null, profileApi: services.profile ?? null, notify: actions.notify,
    profile: {
      get handle() { return latestProfile.current.handle; }, get current() { return latestProfile.current.current; },
      refresh: () => latestProfile.current.refresh(),
    },
    onFinished: (handle) => { if (handle) openPublicProfile(handle); },
  });
  useEffect(() => { setOwnerLooksSource(services.looks ?? null); }, [services.looks]);
  const profile = useMyProfile({
    api: services.profile ?? null, notify: actions.notify, readXConnected, onConnectX: () => actions.setShowSettings(true),
    onOpenGallery: openPublicProfile, look: looks.picture,
    plan: plan && {
      label: plan.effective_plan_id === "free" ? null : plan.label, betaTester: Boolean(plan.beta && Date.now() <= plan.beta.ends_at),
    },
  });
  latestProfile.current = { handle: profile.handle, current: profile.current, refresh: profile.refresh };

  // «My profile» pressed on your own public page opens here, once, as soon as it can.
  const [pageAsked] = useState(takeMyProfileRequest);
  const pageRequest = useRef(pageAsked);
  useEffect(() => {
    if (!pageRequest.current || !profile.open) return;
    pageRequest.current = false;
    profile.open();
  }, [profile.open]);

  /** Opens «Create profile» where one is needed first, and says so. */
  const requireProfile = useMemo(() => looks.needsProfile ? () => { looks.openCreate(); return true; } : undefined,
    [looks.needsProfile, looks.openCreate]);
  // «Public gallery»: your gallery as others see it; while there is none to see (no profile yet, or hidden after a report), «My profile».
  const openPublicGallery = useMemo(() => {
    if (looks.needsProfile) return looks.openCreate;
    const current = profile.current;
    return current && !current.held ? () => openPublicProfile(current.handle) : profile.open;
  }, [profile.current, profile.open, looks.needsProfile, looks.openCreate]);

  const visibility = useCatalogBeatVisibility({
    enabled: services.visibility === true, mutations: services.mutations, profile, requireProfile,
    rejectOffline: actions.rejectOfflineMutation, notify: actions.notify, refresh: actions.refreshAfterMutation,
    selection: { beats: scope.selection.selectedBeats, count: scope.selection.selectedCount },
    saveSelection: async (privacy) => scope.editor.saveWebDrawer({ kind: "bulk", change: { privacy } }),
    onSaved: useCallback((id: string, change: Pick<Beat, "visibility">) => {
      setDrawer((open) => open?.beat.id === id ? { ...open, beat: { ...open.beat, ...change } } : open);
    }, [setDrawer]),
  });
  // Selling beats (Settings → Selling, «For sale» in Edit, «Sell» on a selection), where the store is on.
  const selling = useSelling({
    service: services.selling ?? null, selectedBeats: services.selectedBeats, accountId, mutations: services.mutations, handle: profile.handle, requireProfile,
    makePublic: useCallback((beat: Beat) => visibility.save(beat, "PUBLIC"), [visibility.save]),
    rejectOffline: actions.rejectOfflineMutation, settings: { open: Boolean(scope.settings.entry), show: actions.setShowSettings },
    closeEdit: useCallback(() => setDrawer(null), [setDrawer]),
    startSelecting: () => { if (!scope.selection.selectMode) actions.toggleSelection(null, false); },
    finishSelection: actions.finishSelection, refresh: actions.refreshAfterMutation, notify: actions.notify,
  });
  const moderation = useOwnerModeration({
    accountId, api: services.moderation,
    // Its notice shows in Edit, where the owner opens a beat (a copy or a friend's beat is never held as mine).
    beat: drawer && !drawer.beat.copy && !sharedOpen ? drawer.beat : undefined,
    getBeat: useMemo(() => async (id: string) => {
      const beat = await services.mutations.getBeat(id);
      return { title: beat.name, image: beat.artwork ? await services.media.loadArtwork(beat.artwork, id).catch(() => null) : undefined };
    }, [services]),
  });

  const look = useMemo<AccountLook | null>(() => looks.enabled && looks.me ? {
    layers: looks.me.layers, needsProfile: looks.needsProfile, fresh: looks.me.newCount > 0, onCreate: looks.openCreate,
    onInvite: looks.copyInvite, inviteTrail: looks.inviteProgress,
  } : null, [looks.enabled, looks.me, looks.needsProfile, looks.openCreate, looks.copyInvite, looks.inviteProgress]);
  const upgradable = canUpgrade(plan);
  // The account's corner of every header (Gallery, People, a pack page): «Upgrade» while a higher plan exists, the picture and its menu.
  const accountMenu = useMemo(() => (
    <AccountMenu onUpgrade={upgradable ? actions.openUpgrade : undefined} notices={Boolean(moderation.inboxNotices)}
      moderationUnread={moderation.unread} onProfile={profile.open} look={look} onOpen={phone ? () => actions.setShowSettings(true) : undefined}
      onAction={(action) => { if (action === "settings") actions.setShowSettings(true); else void actions.logOut(); }} />
  ), [upgradable, actions, moderation.inboxNotices, moderation.unread, profile.open, look, phone]);

  return { looks, profile, requireProfile, openPublicGallery, visibility, selling, moderation, look, upgradable, accountMenu };
}
export type GalleryOwner = ReturnType<typeof useGalleryOwner>;
