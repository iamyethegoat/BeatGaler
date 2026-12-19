// The beat object of the approved design (Studio: Visual.tsx → BeatObject and Metadata), on the real beat:
//  - one beat, `detail`: cover with its tint, title, stars, BPM and key, tags, files;
//  - one beat, `edit` (also the review of an import): the same object with its fields open;
//  - several selected beats: "Edit N beats" (tags and rating; no BPM or key in bulk — owner's decision);
//  - a saved copy of someone else's beat (`beat.copy`): where it came from under the name, and nothing that shares it or changes its files.
// The name stays `Drawer` because the Gallery shells mount it under that name.
import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import type { Beat } from "../types";
import { Artwork } from "./ui";
import ImageCropModal from "./ImageCropModal";
import { ObjectLayer } from "./ObjectLayer";
import { TagField } from "./TagField";
import { Button, Chip, GlassObject, List, PriceField, Row, Segmented, Stars } from "../design-system/components";
import { COMING_SOON, Soon, type SoonFeature } from "../features/comingSoon";
import { userAvatar } from "../features/social/userAvatar";
import { appConfirm } from "../lib/dialog";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import { platform } from "../platform";
import type { PlatformCloudCommitProgress, PlatformBeatEditFiles, PlatformBeatEditSlotKind, PlatformImportSlotKind } from "../platform/contracts";
import { cleanTags, normalizeTag, validateBpm, validateMusicKey, validateTag } from "../lib/metadataValidation";
import { useTagColors } from "../lib/tagColors";
import { getReviewFooterState, reviewHeaderLabel } from "../features/components/componentLogic";
import { EditConflictWindow, editChanges, reapplyEdits, type EditChange, type EditConflictPort } from "./EditConflict";
import { isEditConflict } from "../lib/editConflict";

type BeatPrivacy = NonNullable<Beat["visibility"]>;
const PRIVACY = [{ value: "PRIVATE", label: "Private" }, { value: "PUBLIC", label: "Public" }] as const;

type TagsMode = "add" | "replace" | "remove";
type SaveProgress = (progress: PlatformCloudCommitProgress) => void;
export type WebDrawerSave = (request:
  | { kind: "edit"; original: Beat; updated: Beat; files: PlatformBeatEditFiles; artworkRemoved: boolean; onProgress: SaveProgress; /** The version the save must match (If-Match), when Edit knows it. */ expectedVersion?: string }
  | { kind: "bulk"; updates: Partial<Beat>; options?: { tagsMode?: TagsMode; privacy?: BeatPrivacy } }
  | { kind: "review"; updated: Beat; onProgress: SaveProgress }
) => Promise<void> | void;

interface Props {
  beat: Beat;
  notice?: ReactNode;
  mode: "detail" | "edit";
  tagSuggestions?: string[];
  onClose: () => void;
  onSaved?: (updated: Beat, onProgress?: SaveProgress) => Promise<void> | void;
  onReleaseAudio: () => void;
  selectedBeats?: Beat[];
  /** Tamaño de la selección global (puede superar a los beats residentes de selectedBeats). */
  selectedCount?: number;
  onBulkSaved?: (updates: Partial<Beat>, options?: { tagsMode?: "add" | "replace" | "remove" }) => void;
  reviewInfo?: { current: number; total: number | null };
  closeAfterSave?: boolean;
  onSkipCurrent?: () => void;
  onSkipAll?: () => void;
  onSaveAll?: (currentUpdated: Beat) => Promise<void> | void;
  isReviewNameTaken?: (name: string, beatId: string) => boolean;
  mutationAllowed?: boolean;
  /** Límite de caracteres Unicode del nombre (catálogo PostgreSQL: 50). Nunca se recorta: se rechaza el guardado. */
  maxNameChars?: number;
  onCloudMutationCommit?: (
    updated: Beat,
    options: { syncMetadata: boolean; reason: string },
  ) => Promise<void>;
  onWebSave?: WebDrawerSave;
  onSaveVisibility?: (beat: Beat, privacy: BeatPrivacy) => Promise<boolean>;
  bulkVisibility?: boolean;
  /** Detail mode: the object's own actions. Each one is switched off while its handler is not given. */
  playing?: boolean;
  onPlay?: (beat: Beat) => void;
  onDownload?: (beat: Beat) => void;
  onPublish?: (beat: Beat) => void;
  /** Present where the server shares: Copy link makes (or turns on) the beat's link and copies it. Absent, "Coming soon". */
  onCopyLink?: (beat: Beat) => void;
  /** Ola 6 · Edit: the version the beat had when Edit opened, when whoever opened it knows it (a collaborator's read of a shared beat). */
  expectedVersion?: string;
  /** Ola 6 · Edit: someone else saved first (409 VERSION_CONFLICT) → the conflict window (EditConflict.tsx). Absent: the error line. */
  conflict?: EditConflictPort;
  /** Ola 6 · Edit: the beat's version history, a row under the cover that opens its own window (the owner's, or a collaborator's through
   *  the grant). `beat`: as Edit last read it; `dirty`: Edit has unsaved changes. */
  renderHistory?: (edit: { beat: Beat; dirty: boolean }) => ReactNode;
  /** Ola 6: false on someone else's beat (shared through Cowork). Owner's decision (2026-12-19): the same Edit, with the stars (MINE, personal)
   *  and the history; only the price and the visibility are the owner's, so they are not there (BPM and Key take the whole line). */
  owned?: boolean;
}

// Features the approved object shows that the product does not have yet (switches in features/comingSoon.tsx): drawn in
// their place, switched off, "Coming soon". To turn one on, wire its control where `soon("<feature>", …)` draws it.
const INERT = { inert: "" } as Record<string, string>;
const Off = ({ children }: { children: ReactNode }) => <Soon><span className="bgo-off" {...INERT}>{children}</span></Soon>;
const soon = (feature: SoonFeature, control: ReactNode) => (COMING_SOON[feature] ? <Off>{control}</Off> : control);
const nothing = () => {};

const TAGS_MODES: readonly { value: TagsMode; label: string }[] = [{ value: "add", label: "Add" }, { value: "replace", label: "Replace" }, { value: "remove", label: "Remove" }];
const TAGS_MODE_TITLE: Record<TagsMode, string> = { add: "Add tags", replace: "Replace tags", remove: "Remove tags" };
/** A file that is there but whose name Galer Cloud didn't give: what it is, in the Download window's words. */
const FILE_PRESENT = { MASTER: "Master audio", WAV: "Original high-quality audio", PROJECT: "Project archive" } as const;
const FILE_SLOTS: readonly { kind: PlatformBeatEditSlotKind & PlatformImportSlotKind; title: string }[] = [{ kind: "MASTER", title: "MP3" }, { kind: "WAV", title: "WAV" }, { kind: "PROJECT", title: "Project" }];
const STAR_PATH = "M12 3.2l2.7 5.6 6.1.8-4.4 4.3 1.1 6.1L12 17.1 6.5 20l1.1-6.1-4.4-4.3 6.1-.8z";

/** The system's stars, one button each, for the fields where the rating is set. */
function StarsInput({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  const shown = hover ?? value;
  return (
    <span className="bgo-stars" role="group" aria-label="Rating" onMouseLeave={() => setHover(null)}>
      {[1, 2, 3, 4, 5].map((star) => (
        <button type="button" key={star} aria-label={`${star} of 5 stars`} aria-pressed={star <= value} data-star-filled={star <= shown ? "true" : "false"}
          onMouseEnter={() => setHover(star)} onClick={() => onChange(star)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={STAR_PATH} /></svg></button>
      ))}
    </span>
  );
}

function BeatVisibilityControl({ beat, onSave }: { beat: Beat; onSave: NonNullable<Props["onSaveVisibility"]> }) {
  const current = beat.visibility ?? "PRIVATE";
  const [pending, setPending] = useState<BeatPrivacy | null>(null);
  const [saving, setSaving] = useState(false);
  const changed = pending !== null && pending !== current;
  const save = async () => {
    if (!changed || saving) return;
    setSaving(true);
    try { if (await onSave(beat, pending)) setPending(null); }
    finally { setSaving(false); }
  };
  return <div className="bgo-visibility" data-privacy={pending}>
    <Segmented label="Visibility" options={PRIVACY} value={pending ?? current} onChange={(value) => { if (!saving) setPending(value === current ? null : value); }} />
    {changed && <Button className="bgo-visibility-save" variant="confirm" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>}
  </div>;
}

export default function Drawer({ beat, notice, mode, tagSuggestions = [], onClose, onSaved, selectedBeats, selectedCount, onBulkSaved, reviewInfo, closeAfterSave = true, onSkipCurrent, onSkipAll, onSaveAll, isReviewNameTaken, mutationAllowed = true, onCloudMutationCommit, onWebSave, onSaveVisibility, bulkVisibility, maxNameChars, playing = false, onPlay, onDownload, onPublish, onCopyLink, expectedVersion, conflict, renderHistory, owned = true }: Props) {
  const [data, setData] = useState<Beat>({ ...beat });
  const [tagText, setTagText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState<PlatformCloudCommitProgress | null>(null);
  const [reviewSlotNames, setReviewSlotNames] = useState<Partial<Record<PlatformImportSlotKind, string>>>(() => {
    const slots = platform.importer.slotFilesForBeat(beat.id);
    return Object.fromEntries(Object.entries(slots).map(([kind, file]) => [kind, file?.name]));
  });
  const [error, setError] = useState<string | null>(null);
  const [duplicateNameError, setDuplicateNameError] = useState(false);
  const [bulkTagsMode, setBulkTagsMode] = useState<TagsMode>("add");
  const [bulkPrivacy, setBulkPrivacy] = useState<BeatPrivacy | "KEEP">("KEEP");
  const [bulkRating, setBulkRating] = useState<number | null>(null); // null: keep each beat's own rating
  const [artworkDrop, setArtworkDrop] = useState(false);
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  // After «See current version»: the beat as it is now becomes what Edit compares and saves against.
  const [fresh, setFresh] = useState<{ beat: Beat; version: string } | null>(null);
  const [clash, setClash] = useState<{ changes: EditChange[]; savedBy: string | null; busy: boolean } | null>(null);
  const original = fresh?.beat ?? beat;
  const baseVersion = fresh?.version ?? expectedVersion;
  const isEdit = mode === "edit";
  const copy = beat.copy ?? null;
  const bulkCount = selectedCount ?? selectedBeats?.length ?? 0;
  const canBulkPublish = selectedBeats?.length === bulkCount && !selectedBeats.some((item) => item.copy);
  const bulkPrivacyChange = bulkVisibility && bulkPrivacy !== "KEEP" && (bulkPrivacy !== "PUBLIC" || canBulkPublish) ? bulkPrivacy : undefined;
  const isBulk = bulkCount > 1;
  const imgRef = useRef<HTMLInputElement>(null);
  const displayedBeatIdRef = useRef(beat.id);
  const ratingEditedRef = useRef(false); // E86: el usuario ya eligió estrellas a mano (la hidratación del ID3 no las pisa)
  const [pendingWebEdit, setPendingWebEdit] = useState<PlatformBeatEditFiles>({});
  const tagColors = useTagColors();
  const bpmValidation = validateBpm(data.bpm);
  const keyValidation = validateMusicKey(data.key);
  const setTags = useCallback((tags: string[]) => setData(d => ({ ...d, tags })), []);

  const commonTags = useMemo(() => {
    // Con selección parcialmente residente no se conocen las etiquetas comunes del total.
    if (!isBulk || !selectedBeats?.length || selectedBeats.length < bulkCount) return null;
    const first = Array.from(new Set(selectedBeats[0].tags.map(t => t.trim().toLowerCase()).filter(Boolean)));
    return first.filter(tag => selectedBeats.slice(1).every(b =>
      b.tags.some(t => t.trim().toLowerCase() === tag)
    ));
  }, [isBulk, selectedBeats, bulkCount]);

  useEffect(() => {
    if (isBulk) {
      setData({ ...beat, tags: [] });
      return;
    }
    const slots = platform.importer.slotFilesForBeat(beat.id);
    setReviewSlotNames(Object.fromEntries(Object.entries(slots).map(([kind, file]) => [kind, file?.name])));
    if (displayedBeatIdRef.current === beat.id) {
      setData(current => ({
        ...current,
        mp3_path: current.mp3_path || beat.mp3_path,
        playback_path: current.playback_path || beat.playback_path,
        bpm: current.bpm || beat.bpm,
        key: current.key || beat.key,
        tags: current.tags.length > 0 ? current.tags : beat.tags,
        image_base64: current.image_base64 || beat.image_base64,
        image_preview_base64: current.image_preview_base64 || beat.image_preview_base64,
        // E86: las estrellas del ID3 llegan al hidratar la revisión; si el usuario ya las tocó, prevalece su elección.
        rating: reviewInfo && !ratingEditedRef.current ? (beat.rating || current.rating) : current.rating,
      }));
      return;
    }
    displayedBeatIdRef.current = beat.id;
    ratingEditedRef.current = false;
    setFresh(null);
    setClash(null);
    setData({ ...beat });
    setTagText("");
    setPendingWebEdit({});
    setDuplicateNameError(false);
  }, [beat, isBulk]);

  const handleReviewSlotPick = useCallback(async (kind: PlatformImportSlotKind) => {
    if (saving) return;
    try {
      const file = await platform.importer.pickSlotFile(beat.id, kind);
      if (file) setReviewSlotNames(current => ({ ...current, [kind]: file.name }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [beat.id, saving]);

  const handleWebEditFilePick = useCallback(async (kind: PlatformBeatEditSlotKind) => {
    if (saving) return;
    try {
      const file = await platform.editor.pickFile(kind);
      if (file) setPendingWebEdit(current => ({ ...current, [kind]: file }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [saving]);

  // One beat's edit: what was opened (or read again after a conflict) → what Edit holds, with the files waiting on this device.
  const submitEdit = useCallback(async (from: Beat, updated: Beat, version: string | undefined) => {
    await onWebSave!({ kind: "edit", original: from, updated, files: pendingWebEdit, artworkRemoved: Boolean(from.image_base64) && !updated.image_base64, onProgress: setSaveProgress,
      ...(version !== undefined && { expectedVersion: version }) });
    setPendingWebEdit({});
    await onSaved?.(updated);
    if (closeAfterSave) onClose();
  }, [onWebSave, pendingWebEdit, onSaved, closeAfterSave, onClose]);

  /** Conflict B: someone else saved first. Edit keeps everything; the window asks what to do and names who saved, once it's known. */
  const openClash = useCallback((cause: unknown, updated: Beat): boolean => {
    if (!conflict || !isEditConflict(cause)) return false;
    setClash({ changes: editChanges(original, updated, pendingWebEdit), savedBy: null, busy: false });
    void conflict.readCurrent(original).then(({ savedBy }) => { if (savedBy) setClash((open) => open && { ...open, savedBy }); }, () => {});
    return true;
  }, [conflict, original, pendingWebEdit]);

  const seeCurrent = async () => {
    if (!conflict || !clash) return;
    setClash({ ...clash, busy: true });
    try {
      const now = await conflict.readCurrent(original);
      setFresh({ beat: now.beat, version: now.version });
      setData({ ...now.beat });
      setTagText("");
      setPendingWebEdit({});
      setError(null);
      setClash(null);
    } catch (cause) {
      setClash(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  // «Save mine»: read the beat as it is now and send my changes on top of it, matching its version. Asked once; never retried by itself.
  const saveMine = async () => {
    if (!conflict || !clash || !onWebSave) return;
    setClash({ ...clash, busy: true });
    setSaving(true);
    setError(null);
    try {
      const now = await conflict.readCurrent(original);
      await submitEdit(now.beat, reapplyEdits(original, data, now.beat), now.version);
      setClash(null);
    } catch (cause) {
      if (isEditConflict(cause)) setClash({ ...clash, busy: false });
      else { setClash(null); setError(String(cause)); }
    } finally {
      setSaving(false);
      setSaveProgress(null);
    }
  };

  const handleSave = useCallback(async (reviewAction: "next" | "all" = "next") => {
    if (!mutationAllowed) {
      setError("Connect to the internet before saving changes. Offline mode is read-only.");
      return;
    }
    // A tag that was written but not confirmed with Enter is saved too.
    let tags = data.tags;
    if (tagText.trim()) {
      const typed = validateTag(tagText);
      if (typed.valid === false) {
        setError(`Invalid tag — ${typed.reason}`);
        return;
      }
      if (!tags.map(normalizeTag).includes(typed.normalized)) tags = [...tags, typed.normalized];
    }
    const cleanedTags = cleanTags(tags);

    if (isBulk) {
      if (!onWebSave && !onBulkSaved) return;
      const tagsInput = Array.from(new Set(cleanedTags.tags.map(t => t.trim().toLowerCase()).filter(Boolean)));
      // "Replace" with no tags written leaves the selected beats without tags: it is asked first.
      const clearsTags = bulkTagsMode === "replace" && tagsInput.length === 0;
      const updates: Partial<Beat> = {};
      if (tagsInput.length || clearsTags) updates.tags = tagsInput;
      if (bulkRating !== null) updates.rating = bulkRating;
      if (updates.tags === undefined && updates.rating === undefined && !bulkPrivacyChange) return;
      if (clearsTags && !(await appConfirm({ title: `Remove all tags from ${bulkCount} beats?`, message: "Replace with no tags written removes every tag of the selected beats.", confirmLabel: "Remove tags", danger: true }))) return;
      const options = updates.tags || bulkPrivacyChange
        ? { ...(updates.tags && { tagsMode: bulkTagsMode }), ...(bulkPrivacyChange && { privacy: bulkPrivacyChange }) }
        : undefined;
      setData(d => ({ ...d, tags: cleanedTags.tags }));
      setTagText("");
      setSaving(true);
      setError(null);
      try {
        if (onWebSave) await onWebSave({ kind: "bulk", updates, options });
        else onBulkSaved?.(updates, options);
        onClose();
      } catch (e: any) {
        setError(String(e));
      } finally {
        setSaving(false);
      }
      return;
    }

    const requestedName = data.name.trim();
    if (maxNameChars !== undefined && Array.from(requestedName).length > maxNameChars) {
      setError(`Maximum ${maxNameChars} characters in the name (this one has ${Array.from(requestedName).length}).`);
      return;
    }
    if (reviewInfo && isReviewNameTaken?.(requestedName, beat.id)) {
      setDuplicateNameError(true);
      setError(`A beat named "${requestedName}" already exists. Change the name to continue.`);
      return;
    }

    const bpmCheck = validateBpm(data.bpm);
    const keyCheck = validateMusicKey(data.key);
    if (bpmCheck.valid === false) {
      setError(`Invalid BPM — ${bpmCheck.reason}`);
      return;
    }
    if (keyCheck.valid === false) {
      setError(`Invalid key — ${keyCheck.reason}`);
      return;
    }
    const validatedData: Beat = {
      ...data,
      tags: cleanedTags.tags,
      bpm: bpmCheck.normalized,
      key: keyCheck.normalized,
    };
    setData(validatedData);
    setTagText("");
    setSaving(true);
    setSaveProgress(null);
    setError(null);
    try {
      if (reviewInfo) {
        const updated = { ...validatedData, cloud_status: "PENDING_UPLOAD" };
        if (reviewAction === "all" && onSaveAll) await onSaveAll(updated);
        else {
          if (onWebSave) await onWebSave({ kind: "review", updated, onProgress: setSaveProgress });
          else await onSaved?.(updated, setSaveProgress);
          if (closeAfterSave) onClose();
        }
        return;
      }
      if (onWebSave && !reviewInfo) {
        try { await submitEdit(original, validatedData, baseVersion); }
        catch (cause) { if (!openClash(cause, validatedData)) throw cause; }
        return;
      }
      if (!reviewInfo && !onCloudMutationCommit) {
        const committed = await platform.editor.commit(
          beat,
          validatedData,
          pendingWebEdit,
          progress => setSaveProgress(progress),
        );
        setPendingWebEdit({});
        await onSaved?.(committed);
        if (closeAfterSave) onClose();
        return;
      }

      const finalUpdated = { ...validatedData, playback_path: validatedData.mp3_path || validatedData.playback_path, other_files: [] };
      const metadataChanged =
        finalUpdated.name !== beat.name ||
        finalUpdated.bpm !== beat.bpm ||
        finalUpdated.key !== beat.key ||
        finalUpdated.rating !== beat.rating ||
        finalUpdated.image_base64 !== beat.image_base64 ||
        JSON.stringify(finalUpdated.tags) !== JSON.stringify(beat.tags);
      if (metadataChanged && finalUpdated.telegram_file_id && onCloudMutationCommit) {
        await onCloudMutationCommit(finalUpdated, { syncMetadata: true, reason: "drawer-metadata-save" });
      }
      await onSaved?.(finalUpdated);
      if (closeAfterSave) onClose();
    } catch (e: any) {
      setError(String(e));
    } finally {
      setSaving(false);
      setSaveProgress(null);
    }
  }, [beat, original, baseVersion, data, tagText, pendingWebEdit, isBulk, bulkCount, bulkTagsMode, bulkRating, bulkPrivacyChange, onBulkSaved, onSaved, onClose, closeAfterSave, reviewInfo, onSaveAll, isReviewNameTaken, mutationAllowed, maxNameChars, onCloudMutationCommit, onWebSave, submitEdit, openClash]);

  useEffect(() => {
    if (!isEdit && !isBulk) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Enter") return;
      const target = e.target as HTMLElement;
      if (target?.closest("[data-prevent-enter-save='true']")) return;
      if ((e.target as HTMLElement).tagName === "TEXTAREA") return;
      e.preventDefault();
      void handleSave("next");
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isEdit, isBulk, handleSave]);

  const handleImageFile = (file: File) => {
    if (copy) return; // a copy keeps the author's cover
    if (file.type && !file.type.startsWith("image/")) {
      setError("Artwork must be an image file.");
      return;
    }
    const reader = new FileReader();
    reader.onload = e => {
      const result = e.target?.result;
      if (typeof result !== "string" || !/^data:image\//i.test(result) || result.length < 32) {
        setError("Could not decode the selected artwork image.");
        return;
      }
      setCropSrc(result);
      setError(null);
    };
    reader.onerror = () => {
      setError(`Could not read artwork: ${String(reader.error ?? "FileReader failed")}`);
    };
    reader.readAsDataURL(file);
  };

  const changeBulkTagsMode = (next: TagsMode) => {
    setBulkTagsMode(next);
    setData(d => ({ ...d, tags: [] }));
    setTagText("");
  };

  const typedTagCounts = tagText.trim() !== "" && validateTag(tagText).valid;
  const tagsCount = data.tags.length + (typedTagCounts ? 1 : 0);
  const footer = getReviewFooterState({
    mutationAllowed, saving, isBulk, bulkFieldCount: (tagsCount > 0 || bulkTagsMode === "replace" ? 1 : 0) + (bulkRating !== null ? 1 : 0) + (bulkPrivacyChange ? 1 : 0),
    bpmValid: bpmValidation.valid, keyValid: keyValidation.valid,
    reviewCurrent: reviewInfo?.current, reviewTotal: reviewInfo?.total, hasOnSaveAll: !!onSaveAll,
    pendingFileCount: Object.keys(pendingWebEdit).length,
  });
  const saveLabel = saving && saveProgress ? `Saving ${Math.round((saveProgress.uploadedBytes / Math.max(1, saveProgress.totalBytes)) * 100)}%…` : footer.label;
  const dirty = Boolean(renderHistory) && (tagText.trim() !== "" || editChanges(original, data, pendingWebEdit).length > 0);
  const errorLine = error && <p className="bgo-error" role="alert">{sanitizeUserVisibleText(error)}</p>;

  if (isBulk) {
    return (
      <ObjectLayer kind="meta" onClose={onClose}>
        <GlassObject size="small" labelledBy="bgo-meta-title" onClose={onClose}>
          <div className="bgo-meta">
            <h2 id="bgo-meta-title">{reviewHeaderLabel({ isBulk, selectedBeatsCount: bulkCount, isEdit })}</h2>
            <List>
              {bulkVisibility && <Row hover={false} title="Visibility" end={<Segmented size={36} label="Visibility"
                options={[{ value: "KEEP", label: "Keep" }, ...(canBulkPublish ? PRIVACY : PRIVACY.slice(0, 1))]}
                value={bulkPrivacyChange ?? "KEEP"} onChange={setBulkPrivacy} />} />}
              <Row hover={false} title="Rating" end={<>
                {bulkRating === null ? <span className="bg-row-meta">Keep</span> : <Button variant="ghost" onClick={() => setBulkRating(null)}>Keep</Button>}
                <StarsInput value={bulkRating ?? 0} onChange={setBulkRating} />
              </>} />
              <div className="bgo-meta-tags">
                <header><span>{TAGS_MODE_TITLE[bulkTagsMode]}</span><Segmented size={36} label="What to do with the tags" options={TAGS_MODES} value={bulkTagsMode} onChange={changeBulkTagsMode} /></header>
                {/* Removing suggests the tags every selected beat has, when the whole selection is known; otherwise the library's. */}
                <TagField autoFocus tags={data.tags} onChange={setTags} text={tagText} onText={setTagText} suggestions={bulkTagsMode === "remove" && commonTags ? commonTags : tagSuggestions} />
              </div>
            </List>
            {errorLine}
            <Button className="bgo-wide" variant="primary" size={48} disabled={footer.disabled} onClick={() => void handleSave("next")}>{saveLabel}</Button>
          </div>
        </GlassObject>
      </ObjectLayer>
    );
  }

  const cover = data.image_preview_base64 || data.image_base64 || null;
  // Edit (not the import review) has its own layout: a bigger cover, BPM · Key · Price on one line, a tight list of files.
  const editLayout = isEdit && !reviewInfo;
  const fileRow = (title: string, note: ReactNode, has: boolean, pick: () => void) => (
    <Row key={title} hover={false} title={title} note={note}
      end={!isEdit || copy ? undefined : has || editLayout ? <Button variant="ghost" disabled={saving} onClick={pick}>{has ? "Replace" : "Add"}</Button>
        : <Button size={36} icon="plus" disabled={saving} onClick={pick}>Add file</Button>} />
  );

  return (
    <>
      <ObjectLayer kind="beat" onClose={onClose} dismissable={!reviewInfo}>
        <GlassObject size="large" labelledBy="bgo-beat-title" tint={cover} onClose={reviewInfo ? undefined : onClose}>
          <div className="bgo-beat" data-beat-object={beat.id} data-mode={mode} data-review={reviewInfo ? "" : undefined}>
            <div className="bgo-beat-left">
              <div className="bgo-beat-cover" data-beatgaler-drop-owner="local" data-artwork-drop data-drop={artworkDrop ? "" : undefined}
                onDragOver={e => { e.preventDefault(); e.stopPropagation(); setArtworkDrop(true); }}
                onDragLeave={e => { e.preventDefault(); setArtworkDrop(false); }}
                onDrop={e => {
                  e.preventDefault(); e.stopPropagation(); setArtworkDrop(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) handleImageFile(file);
                  else {
                    setError("The image drop reached BeatGaler, but macOS provided no readable file. Use Add cover to select it.");
                  }
                }}>
                <Artwork beat={data} size={editLayout ? 380 : 300} />
              </div>
              {isEdit ? !copy && (
                <div className="bgo-acts">
                  <Button size={36} onClick={() => imgRef.current?.click()}>{data.image_base64 ? "Change cover" : "Add cover"}</Button>
                  {data.image_base64 && <>
                    <Button size={36} onClick={() => setCropSrc(data.image_base64 || null)}>Crop</Button>
                    <Button size={36} variant="danger" onClick={() => setData(d => ({ ...d, image_base64: null, image_preview_base64: null, image_crop: null }))}>Remove</Button>
                  </>}
                </div>
              ) : (
                <div className="bgo-acts">
                  <Button variant="primary" icon={playing ? "pause" : "play"} disabled={!onPlay} onClick={() => onPlay?.(beat)}>{playing ? "Pause" : "Play"}</Button>
                  <Button float icon="download" label="Download" disabled={!onDownload} onClick={() => onDownload?.(beat)} />
                  {!copy && <>
                    {onCopyLink ? <Button float icon="link" label="Copy link" onClick={() => onCopyLink(beat)} /> : soon("beatLink", <Button float icon="link" label="Copy link" />)}
                    {/* Publishing to YouTube exists only where the Publisher is mounted; elsewhere it is "Coming soon". */}
                    {onPublish ? <Button float icon="youtube" tone="youtube" label="Publish to YouTube" onClick={() => onPublish(beat)} />
                      : <Off><Button float icon="youtube" tone="youtube" label="Publish to YouTube" /></Off>}
                  </>}
                </div>
              )}
              <input ref={imgRef} type="file" hidden accept="image/jpeg,image/png,image/webp,image/bmp,image/gif,image/avif" onChange={e => { const file = e.target.files?.[0]; if (file) handleImageFile(file); e.currentTarget.value = ""; }} />
              {/* The version history: one row under the cover that opens its own window (Edit doesn't grow with the versions). */}
              {isEdit && !reviewInfo && !copy && renderHistory?.({ beat: original, dirty })}
            </div>

            <div className="bgo-beat-right">
              {reviewInfo && <p className="bgo-kicker">{reviewHeaderLabel({ reviewCurrent: reviewInfo.current, reviewTotal: reviewInfo.total, isBulk, selectedBeatsCount: bulkCount, isEdit })}</p>}
              {isEdit ? <>
                <label className="bg-field bgo-name" data-invalid={duplicateNameError ? "" : undefined}>
                  <input id="bgo-beat-title" value={data.name} aria-label="Beat name" aria-invalid={duplicateNameError} onChange={e => { setData(d => ({ ...d, name: e.target.value })); if (duplicateNameError) { setDuplicateNameError(false); setError(null); } }} />
                </label>
                <StarsInput value={data.rating} onChange={v => { ratingEditedRef.current = true; setData(d => ({ ...d, rating: v })); }} />
                {/* Without the price (a beat shared with me) BPM and Key take the whole line: the grid's edges stay where they are. */}
                <div className="bgo-facts" data-edit="" data-cols={editLayout && !(owned && !copy) ? "2" : undefined}>
                  <label>
                    <small>BPM</small>
                    <span className="bg-field bgo-fact-field" data-invalid={bpmValidation.valid ? undefined : ""}>
                      <input value={data.bpm} inputMode="decimal" aria-invalid={!bpmValidation.valid} onChange={e => setData(d => ({ ...d, bpm: e.target.value }))} onBlur={() => { const checked = validateBpm(data.bpm); if (checked.valid) setData(d => ({ ...d, bpm: checked.normalized })); }} />
                    </span>
                    {bpmValidation.valid === false && <em className="bgo-hint" data-tone="error">{bpmValidation.reason}</em>}
                  </label>
                  <label>
                    <small>Key</small>
                    <span className="bg-field bgo-fact-field" data-invalid={keyValidation.valid ? undefined : ""}>
                      <input value={data.key} aria-invalid={!keyValidation.valid} onChange={e => setData(d => ({ ...d, key: e.target.value }))} onBlur={() => { const checked = validateMusicKey(data.key); if (checked.valid) setData(d => ({ ...d, key: checked.normalized })); }} />
                    </span>
                    {keyValidation.valid === false && <em className="bgo-hint" data-tone="error">{keyValidation.reason}</em>}
                  </label>
                  {/* The price is the owner's: a beat shared with me (not `owned`) has none. */}
                  {editLayout && owned && !copy && (
                    <div className="bgo-fact-price">
                      <small>Price</small>
                      {soon("prices", <PriceField value={0} onChange={nothing} />)}
                    </div>
                  )}
                </div>
                <TagField tags={data.tags} onChange={setTags} text={tagText} onText={setTagText} suggestions={tagSuggestions} />
              </> : <>
                <h2 id="bgo-beat-title">{data.name}</h2>
                <Stars value={data.rating} />
                {/* Until the detail says where it came from, the line keeps its place. */}
                {copy && <div className="bgo-by">{copy.source && <img src={userAvatar({ userId: copy.source.userId, handle: copy.source.handle, displayName: copy.source.handle })} alt="" />}
                  {copy.source ? `Saved from ${copy.source.handle.replace(/^@/, "")}` : copy.source === null ? "Saved from a deleted account" : "Saved copy"}</div>}
                <div className="bgo-facts"><div><small>BPM</small><b>{data.bpm || "—"}</b></div><div><small>Key</small><b>{data.key || "—"}</b></div></div>
                <div className="bgo-chips">{data.tags.length ? data.tags.map(tag => <Chip key={tag} color={tagColors[normalizeTag(tag)]}>{tag.toLowerCase()}</Chip>) : <small>No tags</small>}</div>
                {notice}
              </>}

              {/* Visibility and price are the owner's: a beat shared with me (not `owned`) has neither. */}
              {!isEdit && !copy && owned && (
                <div className="bgo-line">
                  {onSaveVisibility && <BeatVisibilityControl key={beat.id} beat={beat} onSave={onSaveVisibility} />}
                  {soon("prices", <PriceField value={0} onChange={nothing} />)}
                </div>
              )}

              {reviewInfo && <>
                <List>
                  {FILE_SLOTS.map(({ kind, title }) => {
                    const filename = reviewSlotNames[kind];
                    return fileRow(title, filename || (kind === "MASTER" ? <span className="bgo-pending" data-tone="error">Required MP3</span> : "Optional"), !!filename, () => void handleReviewSlotPick(kind));
                  })}
                </List>
                <p className="bgo-note">Each file is stored as one Cloud file. Nothing is uploaded until you save.</p>
              </>}

              {!reviewInfo && (
                <div className="bgo-files">
                  <List>
                    {FILE_SLOTS.map(({ kind, title }) => {
                      const queued = pendingWebEdit[kind];
                      const current = kind === "MASTER" ? data.assets?.master : kind === "WAV" ? data.assets?.wav : data.assets?.project;
                      if (copy && !current) return null; // a copy lists the files it came with
                      return fileRow(title, queued ? <span className="bgo-pending">Pending: {queued.name}</span> : current?.filename || (current ? FILE_PRESENT[kind] : "Not added"), !!(current || queued), () => void handleWebEditFilePick(kind));
                    })}
                  </List>
                </div>
              )}

              {errorLine}

              {isEdit && (
                <div className="bgo-foot">
                  {reviewInfo && <>
                    <Button variant="bare" title="Skip only this beat" onClick={onSkipCurrent ?? onClose}>Skip beat</Button>
                    <Button variant="bare" title="Cancel the remaining import" onClick={onSkipAll ?? onClose}>Cancel import</Button>
                    <i />
                  </>}
                  {footer.canSaveAll && <Button size={48} disabled={footer.disabled} onClick={() => void handleSave("all")}>Save all</Button>}
                  <Button variant="primary" size={48} disabled={footer.disabled} onClick={() => void handleSave("next")}>{saveLabel}</Button>
                </div>
              )}
            </div>
          </div>
        </GlassObject>
      </ObjectLayer>

      {clash && <EditConflictWindow beatName={original.name} savedBy={clash.savedBy} historyKept={conflict?.historyKept === true} changes={clash.changes} busy={clash.busy}
        onSeeCurrent={() => void seeCurrent()} onSaveMine={() => void saveMine()} onClose={() => setClash(null)} />}

      {cropSrc && <ImageCropModal imageSrc={cropSrc} onCancel={() => setCropSrc(null)} onConfirm={(croppedDataUrl, crop) => {
        setData(d => ({ ...d, image_base64: croppedDataUrl, image_preview_base64: croppedDataUrl, image_crop: crop }));
        setCropSrc(null);
      }} />}
    </>
  );
}
