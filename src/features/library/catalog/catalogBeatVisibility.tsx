import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Beat } from "../../../types";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { MakePublicObject } from "./folderPicker";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { codeOf, messageOf } from "../../../lib/errorCode";
import { beatsOf } from "../../../lib/words";
import { profileAddress } from "../../profile/myProfileApi";
import type { MyProfileScope } from "../../profile/useMyProfile";
import type { CatalogBeatSharing } from "./catalogCommandsApi";
import type { CatalogMutations } from "./catalogMutations";

type Privacy = CatalogBeatSharing["privacy"];

export function useCatalogBeatVisibility({ enabled, mutations, profile, rejectOffline, notify, refresh, onSaved, requireProfile, selection, saveSelection }: {
  enabled: boolean;
  mutations: Pick<CatalogMutations, "getBeat" | "patchBeat">;
  profile: MyProfileScope;
  rejectOffline: (action: string) => boolean;
  notify: (notice: Notice) => void;
  refresh: () => void;
  onSaved: (id: string, change: Pick<Beat, "visibility">) => void;
  /** Nothing is public without a profile; true when it opened «Create profile» instead. */
  requireProfile?: () => boolean;
  /** The selected beats that are loaded; `count` is the whole selection, which can be more. */
  selection: { beats: readonly Beat[]; count: number };
  /** Resolves when the server accepts the change; its result leaves its own notice. */
  saveSelection: (privacy: Privacy) => Promise<void>;
}) {
  /** What is about to be public: a beat, or how many of the selection. */
  const [confirming, setConfirming] = useState<Beat | number | null>(null);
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
  const latest = useRef({ selection, saveSelection });
  useLayoutEffect(() => { latest.current = { selection, saveSelection }; });
  const saveBulk = useCallback(async (privacy: Privacy) => {
    try { await latest.current.saveSelection(privacy); return true; }
    catch (error) { notify(errorNotice(messageOf(error))); return false; }
  }, [notify]);
  const bulkPublic = useCallback(() => {
    const { beats, count } = latest.current.selection;
    if (rejectOffline("Changing visibility") || requireProfile?.()) return;
    // One saved copy makes the server refuse them all, and only the loaded beats are known not to be one.
    if (beats.some((beat) => beat.copy)) notify(errorNotice("Saved copies can't be public. Deselect them first."));
    else if (beats.length !== count) notify(errorNotice("Choose the beats one by one to make them public."));
    else if (count) setConfirming(count);
  }, [rejectOffline, requireProfile, notify]);
  const bulkPrivate = useCallback(() => {
    if (!rejectOffline("Changing visibility")) void saveBulk("PRIVATE");
  }, [rejectOffline, saveBulk]);
  const partly = selection.beats.length < selection.count;

  const close = () => { if (!busy) setConfirming(null); };
  const several = typeof confirming === "number" && confirming > 1;
  const layer = enabled && confirming && <ObjectLayer kind="share" onClose={close} dismissable={!busy}>
    <MakePublicObject name={typeof confirming === "number" ? beatsOf(confirming) : confirming.name} handle={profile.handle} busy={busy}
      intro={several ? "They will show" : "It will show"} onClose={close}
      first={Boolean(profile.handle && !profile.current?.publicBeats && !profile.current?.publicFolders)
        && (several ? "They're your first public beats" : "It's your first public beat")}
      onSave={async () => {
        setBusy(true);
        try { if (await (typeof confirming === "number" ? saveBulk("PUBLIC") : save(confirming, "PUBLIC"))) setConfirming(null); }
        finally { setBusy(false); }
      }} />
  </ObjectLayer>;

  return {
    fromMenu: enabled ? fromMenu : undefined, save, layer,
    onBulkPublic: enabled && (partly || selection.beats.some((beat) => beat.visibility !== "PUBLIC")) ? bulkPublic : undefined,
    onBulkPrivate: enabled && (partly || selection.beats.some((beat) => beat.visibility === "PUBLIC")) ? bulkPrivate : undefined,
  };
}
