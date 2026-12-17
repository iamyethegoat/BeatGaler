import { useCallback, useRef } from "react";
import type { Beat } from "../../../types";
import { appConfirm } from "../../../lib/dialog";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { profileAddress } from "../../profile/myProfileApi";
import type { MyProfileScope } from "../../profile/useMyProfile";
import type { CatalogBeatSharing } from "./catalogCommandsApi";
import type { CatalogMutations } from "./catalogMutations";

type Privacy = CatalogBeatSharing["privacy"];

export function useCatalogBeatVisibility({ enabled, beatDownload, mutations, profile, rejectOffline, notify, refresh, onSaved }: {
  enabled: boolean;
  beatDownload: boolean;
  mutations: Pick<CatalogMutations, "getBeat" | "patchBeat">;
  profile: MyProfileScope;
  rejectOffline: (action: string) => boolean;
  notify: (notice: Notice) => void;
  refresh: () => void;
  onSaved: (id: string, change: Pick<Beat, "visibility" | "downloadable">) => void;
}) {
  const pending = useRef(new Set<string>());
  const update = useCallback(async (beat: Beat, sharing: CatalogBeatSharing | { downloadable: boolean }) => {
    const privacy = "privacy" in sharing ? sharing.privacy : undefined;
    const failure = privacy ? "Couldn't change visibility. Try again." : "Couldn't change downloads. Try again.";
    if (beat.copy || pending.current.has(beat.id) || rejectOffline(privacy ? "Changing visibility" : "Changing downloads")) return false;
    pending.current.add(beat.id);
    try {
      const detail = await mutations.getBeat(beat.id);
      if (detail.copy) return false;
      const result = await mutations.patchBeat({ beatId: beat.id, expectedVersion: detail.version, etag: detail.etag, sharing });
      if (result.status !== "ok") {
        const code = (result.error as { code?: string }).code;
        notify(errorNotice(code === "FOLDER_CONTROLS_VISIBILITY" ? "This beat takes its visibility from its folder. Change it in the folder."
          : result.status === "conflict" ? "This beat changed on another device. Try again."
          : failure));
        if (result.status === "conflict" || code === "FOLDER_CONTROLS_VISIBILITY") refresh();
        return false;
      }
      onSaved(beat.id, "privacy" in sharing ? { visibility: sharing.privacy } : sharing);
      refresh();
      if (!privacy) return true;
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
  }, [mutations, profile.handle, profile.refresh, rejectOffline, notify, refresh, onSaved]);

  const save = useCallback((beat: Beat, privacy: Privacy) => update(beat, { privacy }), [update]);
  const saveDownload = useCallback((beat: Beat, downloadable: boolean) => update(beat, { downloadable }), [update]);
  const fromMenu = useCallback(async (beat: Beat, privacy: Privacy) => {
    if (privacy === "PUBLIC") {
      const where = profile.handle ? ` on ${profileAddress(profile.handle)}` : " on your public profile";
      const first = profile.handle && !profile.current ? " This is your first public beat, so it also opens your public profile." : "";
      if (!await appConfirm({ title: `Make ${beat.name} public?`, message: `It will show${where}.${first}`, confirmLabel: "Save", danger: true })) return;
    }
    await save(beat, privacy);
  }, [profile.handle, profile.current, save]);

  return { saveDownload: beatDownload ? saveDownload : undefined, save: enabled ? save : undefined, fromMenu: enabled ? fromMenu : undefined };
}
