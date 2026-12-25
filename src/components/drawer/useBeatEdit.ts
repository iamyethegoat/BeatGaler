// One beat being edited, or reviewed before its import: what the fields hold, the files waiting on this device, saving, and what
// happens when someone else saved first. The Drawer only draws it.
import { useCallback, useEffect, useRef, useState } from "react";
import { validateBpm, validateMusicKey } from "../../lib/metadataValidation";
import { isEditConflict } from "../../lib/editConflict";
import { platform } from "../../platform";
import type { PlatformBeatEditFiles, PlatformBeatEditSlotKind, PlatformCloudCommitProgress } from "../../platform/contracts";
import type { Beat } from "../../types";
import { editChanges, reapplyEdits, type EditChange, type EditConflictPort } from "../EditConflict";
import { messageOf } from "../../lib/errorCode";
import { OFFLINE_SAVE, tagsToSave, useDrawerSave, type WebDrawerSave } from "./drawerSave";

/** What the file of an import brings after the review is open, and the person may have set by hand before it arrives. */
type FromFile = "rating" | "bpm" | "key";

export function useBeatEdit({ beat, editable, review, mutationAllowed, maxNameChars, expectedVersion, conflict, onWebSave, onClose }: {
  beat: Beat; /** The fields are open (Edit or review). */ editable: boolean; review: boolean; mutationAllowed: boolean; maxNameChars?: number;
  expectedVersion?: string; conflict?: EditConflictPort; onWebSave: WebDrawerSave; onClose: () => void;
}) {
  const [data, setData] = useState<Beat>({ ...beat });
  const [tagText, setTagText] = useState("");
  const [files, setFiles] = useState<PlatformBeatEditFiles>({});
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<PlatformCloudCommitProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  // After «See current version»: the beat as it is now becomes what Edit compares and saves against.
  const [fresh, setFresh] = useState<{ beat: Beat; version: string } | null>(null);
  const [clash, setClash] = useState<{ changes: EditChange[]; savedBy: string | null; busy: boolean } | null>(null);
  const original = fresh?.beat ?? beat;
  const shownBeatId = useRef(beat.id);
  // What the person already set by hand in a review: what is read from the file later does not overwrite it, not even if they left it empty.
  const byHand = useRef(new Set<FromFile>());

  const change = useCallback((patch: Partial<Beat>) => setData((now) => ({ ...now, ...patch })), []);
  const setTags = useCallback((tags: string[]) => change({ tags }), [change]);
  const setByHand = useCallback((field: FromFile, value: string | number) => { byHand.current.add(field); change({ [field]: value }); }, [change]);

  useEffect(() => {
    if (shownBeatId.current === beat.id) {
      // The same beat with more in it (its cover, what its file says): only what is still empty here is filled in.
      const arriving = <K extends FromFile>(field: K, now: Beat): Beat[K] =>
        !review ? now[field] || beat[field] : byHand.current.has(field) ? now[field] : beat[field] || now[field];
      setData((now) => ({
        ...now,
        bpm: arriving("bpm", now),
        key: arriving("key", now),
        tags: now.tags.length > 0 ? now.tags : beat.tags,
        image_base64: now.image_base64 || beat.image_base64,
        image_preview_base64: now.image_preview_base64 || beat.image_preview_base64,
        rating: review ? arriving("rating", now) : now.rating,
      }));
      return;
    }
    shownBeatId.current = beat.id;
    byHand.current.clear();
    setFresh(null);
    setClash(null);
    setData({ ...beat });
    setTagText("");
    setFiles({});
  }, [beat]);

  const pickFile = async (kind: PlatformBeatEditSlotKind) => {
    if (saving) return;
    try {
      const file = await platform.editor.pickFile(kind);
      if (file && kind === "STEMS" && !/\.zip$/i.test(file.name)) throw new Error("Stems go in one ZIP file.");
      if (file) setFiles((now) => ({ ...now, [kind]: file }));
    } catch (cause) {
      setError(messageOf(cause));
    }
  };

  /** What was opened (or read again after a conflict) → what Edit holds, with the files waiting on this device. */
  const submit = async (from: Beat, updated: Beat, version: string | undefined) => {
    await onWebSave({
      kind: "edit", original: from, updated, files, onProgress: setProgress,
      artworkRemoved: Boolean(from.image_base64) && !updated.image_base64,
      ...(version !== undefined && { expectedVersion: version }),
    });
    setFiles({});
    onClose();
  };

  const save = useDrawerSave(async () => {
    if (!mutationAllowed) { setError(OFFLINE_SAVE); return; }
    const written = tagsToSave(data.tags, tagText);
    if (written.error !== undefined) { setError(written.error); return; }
    const nameLength = Array.from(data.name.trim()).length;
    if (maxNameChars !== undefined && nameLength > maxNameChars) {
      setError(`Maximum ${maxNameChars} characters in the name (this one has ${nameLength}).`);
      return;
    }
    const bpm = validateBpm(data.bpm);
    if (bpm.valid === false) { setError(`Invalid BPM — ${bpm.reason}`); return; }
    const key = validateMusicKey(data.key);
    if (key.valid === false) { setError(`Invalid key — ${key.reason}`); return; }

    const updated: Beat = { ...data, tags: written.tags, bpm: bpm.normalized, key: key.normalized };
    setData(updated);
    setTagText("");
    setSaving(true);
    setProgress(null);
    setError(null);
    try {
      if (review) await onWebSave({ kind: "review", updated, onProgress: setProgress });
      else await submit(original, updated, fresh?.version ?? expectedVersion);
    } catch (cause) {
      if (review || !conflict || !isEditConflict(cause)) setError(String(cause));
      else {
        // Someone else saved first. Edit keeps everything; the window asks what to do and names who saved, once it's known.
        setClash({ changes: editChanges(original, updated, files), savedBy: null, busy: false });
        void conflict.readCurrent(original).then(({ savedBy }) => { if (savedBy) setClash((open) => open && { ...open, savedBy }); }, () => {});
      }
    } finally {
      setSaving(false);
      setProgress(null);
    }
  }, editable);

  const seeCurrent = async () => {
    if (!conflict || !clash) return;
    setClash({ ...clash, busy: true });
    try {
      const now = await conflict.readCurrent(original);
      setFresh({ beat: now.beat, version: now.version });
      setData({ ...now.beat });
      setTagText("");
      setFiles({});
      setError(null);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setClash(null);
    }
  };

  // «Save mine»: read the beat as it is now and send my changes on top of it, matching its version. Asked once; never retried by itself.
  const saveMine = async () => {
    if (!conflict || !clash) return;
    setClash({ ...clash, busy: true });
    setSaving(true);
    setError(null);
    try {
      const now = await conflict.readCurrent(original);
      await submit(now.beat, reapplyEdits(original, data, now.beat), now.version);
      setClash(null);
    } catch (cause) {
      if (isEditConflict(cause)) setClash({ ...clash, busy: false });
      else { setClash(null); setError(String(cause)); }
    } finally {
      setSaving(false);
      setProgress(null);
    }
  };

  return {
    /** The beat as it was opened, or as it was read again after a conflict. */ original,
    data, change, setTags, setByHand, tagText, setTagText, files, pickFile, save, saving, progress, error, setError,
    isDirty: () => tagText.trim() !== "" || editChanges(original, data, files).length > 0,
    clash: clash && { ...clash, onSeeCurrent: () => void seeCurrent(), onSaveMine: () => void saveMine(), onClose: () => setClash(null) },
  };
}
export type BeatEdit = ReturnType<typeof useBeatEdit>;
