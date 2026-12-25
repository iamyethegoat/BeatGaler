import { useCallback, useRef, useState } from "react";
import type { Beat } from "../../../types";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { MakePublicObject } from "./folderPicker";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { codeOf } from "../../../lib/errorCode";
import { profileAddress } from "../../profile/myProfileApi";
import type { MyProfileScope } from "../../profile/useMyProfile";
import type { CatalogBeatSharing } from "./catalogCommandsApi";
import type { CatalogMutations } from "./catalogMutations";

type Privacy = CatalogBeatSharing["privacy"];

export function useCatalogBeatVisibility({ enabled, mutations, profile, rejectOffline, notify, refresh, onSaved, requireProfile }: {
  enabled: boolean;
  mutations: Pick<CatalogMutations, "getBeat" | "patchBeat">;
  profile: MyProfileScope;
  rejectOffline: (action: string) => boolean;
  notify: (notice: Notice) => void;
  refresh: () => void;
  onSaved: (id: string, change: Pick<Beat, "visibility">) => void;
  /** Ola 8: nothing is public without a profile; true when it opened «Create profile» instead. */
  requireProfile?: () => boolean;
}) {
  const [confirming, setConfirming] = useState<Beat | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(new Set<string>());
  const save = useCallback(async (beat: Beat, privacy: Privacy) => {
    const failure = "Couldn't change visibility. Try again.";
    if (beat.copy || pending.current.has(beat.id) || rejectOffline("Changing visibility")) return false;
    if (privacy === "PUBLIC" && requireProfile?.()) return false;
    pending.current.add(beat.id);
    try {
      const detail = await mutations.getBeat(beat.id);
      if (detail.copy) return false;
      const result = await mutations.patchBeat({ beatId: beat.id, expectedVersion: detail.version, etag: detail.etag, sharing: { privacy } });
      if (result.status !== "ok") {
        const code = codeOf(result.error);
        if (code === "LOOK_PROFILE_REQUIRED" && requireProfile?.()) return false;
        notify(errorNotice(code === "FOLDER_CONTROLS_VISIBILITY" ? "This beat takes its visibility from its folder. Change it in the folder."
          : result.status === "conflict" ? "This beat changed on another device. Try again."
          : failure));
        if (result.status === "conflict" || code === "FOLDER_CONTROLS_VISIBILITY") refresh();
        return false;
      }
      onSaved(beat.id, { visibility: privacy });
      refresh();
      void profile.refresh();
      const handle = result.profile?.handle ?? profile.handle;
      notify(successNotice(privacy === "PRIVATE" ? "Now private" : handle ? `Now public on ${profileAddress(handle)}` : "Now public"));
      return true;
    } catch {
      notify(errorNotice(failure));
      return false;
    } finally {
      pending.current.delete(beat.id);
    }
  }, [mutations, profile.handle, profile.refresh, rejectOffline, notify, refresh, onSaved, requireProfile]);

  const fromMenu = useCallback((beat: Beat, privacy: Privacy) => {
    if (privacy === "PUBLIC") { if (!requireProfile?.()) setConfirming(beat); }
    else void save(beat, privacy);
  }, [save, requireProfile]);
  const close = () => { if (!busy) setConfirming(null); };
  const layer = enabled && confirming && <ObjectLayer kind="share" onClose={close} dismissable={!busy}>
    <MakePublicObject name={confirming.name} handle={profile.handle} intro="It will show" busy={busy}
      firstBeat={Boolean(profile.handle && !profile.current?.publicBeats && !profile.current?.publicFolders)} onClose={close}
      onSave={async () => {
        setBusy(true);
        try { if (await save(confirming, "PUBLIC")) setConfirming(null); }
        finally { setBusy(false); }
      }} />
  </ObjectLayer>;

  return { fromMenu: enabled ? fromMenu : undefined, save, layer };
}
