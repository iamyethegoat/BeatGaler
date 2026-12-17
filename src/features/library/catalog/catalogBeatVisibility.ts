import { useCallback, useRef } from "react";
import type { Beat } from "../../../types";
import { appConfirm } from "../../../lib/dialog";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { profileAddress } from "../../profile/myProfileApi";
import type { MyProfileScope } from "../../profile/useMyProfile";
import type { CatalogBeatSharing } from "./catalogCommandsApi";
import type { CatalogMutations } from "./catalogMutations";

type Privacy = CatalogBeatSharing["privacy"];

export function useCatalogBeatVisibility({ enabled, mutations, profile, rejectOffline, notify, refresh, onSaved }: {
  enabled: boolean;
  mutations: Pick<CatalogMutations, "getBeat" | "patchBeat">;
  profile: MyProfileScope;
  rejectOffline: (action: string) => boolean;
  notify: (notice: Notice) => void;
  refresh: () => void;
  onSaved: (id: string, privacy: Privacy) => void;
}) {
  const pending = useRef(new Set<string>());
  const save = useCallback(async (beat: Beat, privacy: Privacy) => {
    if (!enabled || beat.copy || pending.current.has(beat.id) || rejectOffline("Changing visibility")) return false;
    pending.current.add(beat.id);
    try {
      const detail = await mutations.getBeat(beat.id);
      if (detail.copy) return false;
      const result = await mutations.patchBeat({ beatId: beat.id, expectedVersion: detail.version, etag: detail.etag, sharing: { privacy } });
      if (result.status !== "ok") {
        const code = (result.error as { code?: string }).code;
        notify(errorNotice(code === "FOLDER_CONTROLS_VISIBILITY" ? "This beat takes its visibility from its folder. Change it in the folder."
          : result.status === "conflict" ? "This beat changed on another device. Try again."
          : "Couldn't change visibility. Try again."));
        if (result.status === "conflict" || code === "FOLDER_CONTROLS_VISIBILITY") refresh();
        return false;
      }
      onSaved(beat.id, privacy);
      refresh();
      void profile.refresh();
      const handle = result.profile?.handle ?? profile.handle;
      notify(successNotice(privacy === "PRIVATE" ? "Now private" : handle ? `Now public on ${profileAddress(handle)}` : "Now public"));
      return true;
    } catch {
      notify(errorNotice("Couldn't change visibility. Try again."));
      return false;
    } finally {
      pending.current.delete(beat.id);
    }
  }, [enabled, mutations, profile.handle, profile.refresh, rejectOffline, notify, refresh, onSaved]);

  const fromMenu = useCallback(async (beat: Beat, privacy: Privacy) => {
    if (privacy === "PUBLIC") {
      const where = profile.handle ? ` on ${profileAddress(profile.handle)}` : " on your public profile";
      const first = profile.handle && !profile.current ? " This is your first public beat, so it also opens your public profile." : "";
      if (!await appConfirm({ title: `Make ${beat.name} public?`, message: `It will show${where}.${first}`, confirmLabel: "Save", danger: true })) return;
    }
    await save(beat, privacy);
  }, [profile.handle, profile.current, save]);

  return { save: enabled ? save : undefined, fromMenu: enabled ? fromMenu : undefined };
}
