// The beat object of the approved design (Studio: Visual.tsx → BeatObject and Metadata), on the real beat:
//  - one beat, `detail`: cover with its tint, title, stars, BPM and key, tags, files. Only a saved copy opens like this (owner's
//    decision, 2026-12-19: a beat of one's own opens in Edit; its sharing lives in the card's menu);
//  - one beat, `edit` (also the review of an import): the same object with its fields open;
//  - a saved copy of someone else's beat (`beat.copy`): where it came from under the name, and nothing that shares it or changes its files;
//  - several selected beats: «Edit N beats» (drawer/BulkEdit).
// Its pieces are in drawer/: what one beat's edit holds and saves (useBeatEdit), the cover, the fields and the files.
import { useState, type ReactNode } from "react";
import { Button, GlassObject } from "../design-system/components";
import { getReviewFooterState, reviewHeaderLabel } from "../features/components/componentLogic";
import type { BeatSaleEdit } from "../features/store/seller/BeatSale";
import { validateBpm, validateMusicKey } from "../lib/metadataValidation";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import type { Beat } from "../types";
import { BeatCover } from "./drawer/BeatCover";
import { EditFields, ReadFields } from "./drawer/BeatFields";
import { EditFiles, ReviewFiles } from "./drawer/BeatFiles";
import { BulkEdit } from "./drawer/BulkEdit";
import type { WebDrawerSave } from "./drawer/drawerSave";
import { useBeatEdit } from "./drawer/useBeatEdit";
import { EditConflictWindow, type EditConflictPort } from "./EditConflict";
import ImageCropModal from "./ImageCropModal";
import { ObjectLayer } from "./ObjectLayer";

interface BeatObjectProps {
  beat: Beat;
  /** Moderation's word on this beat (hidden, and how to appeal), where the owner opens it. */
  notice?: ReactNode;
  mode: "detail" | "edit";
  tagSuggestions?: string[];
  onClose: () => void;
  /** The review of an import: whoever opened it closes it once the beat is on its way (every other save closes this window). */
  reviewInfo?: { current: number; total: number | null };
  onSkipCurrent?: () => void;
  onSkipAll?: () => void;
  mutationAllowed?: boolean;
  /** The most Unicode characters a name can have (PostgreSQL catalog: 50). A longer one is never cut: the save is refused. */
  maxNameChars?: number;
  onWebSave: WebDrawerSave;
  /** Detail mode (a saved copy): the object's own actions. Each one is switched off while its handler is not given. */
  playing?: boolean;
  onPlay?: (beat: Beat) => void;
  onDownload?: (beat: Beat) => void;
  /** Edit: the version the beat had when Edit opened, when whoever opened it knows it (a collaborator's read of a shared beat). */
  expectedVersion?: string;
  /** Edit: someone else saved first (409 VERSION_CONFLICT) → the conflict window (EditConflict.tsx). Absent: the error line. */
  conflict?: EditConflictPort;
  /** Edit: the beat's version history, a row under the cover that opens its own window (the owner's, or a collaborator's through the
   *  grant). `beat`: as Edit last read it; `dirty`: Edit has unsaved changes. */
  renderHistory?: (edit: { beat: Beat; dirty: boolean }) => ReactNode;
  /** Edit: «For sale», a row under the cover (features/store/seller/BeatSale), where the store is on. It takes the price's place. */
  renderSale?: (edit: BeatSaleEdit) => ReactNode;
  /** False on someone else's beat (shared through Cowork). Owner's decision (2026-12-19): the same Edit, with the stars (MINE, personal)
   *  and the history; only the price and the visibility are the owner's, so they are not there. */
  owned?: boolean;
}

interface Props extends BeatObjectProps {
  selectedBeats?: Beat[];
  /** The size of the whole selection, which can be more than the beats loaded in `selectedBeats`. */
  selectedCount?: number;
  /** Whether the visibility of several beats can be changed at once. */
  bulkVisibility?: boolean;
}

export default function Drawer({ selectedBeats = [], selectedCount = selectedBeats.length, bulkVisibility = false, ...one }: Props) {
  if (selectedCount <= 1) return <BeatObject {...one} />;
  return <BulkEdit beats={selectedBeats} count={selectedCount} tagSuggestions={one.tagSuggestions ?? []} visibility={bulkVisibility}
    mutationAllowed={one.mutationAllowed ?? true} onWebSave={one.onWebSave} onClose={one.onClose} />;
}

function BeatObject({
  beat, notice, mode, tagSuggestions = [], onClose, reviewInfo, onSkipCurrent, onSkipAll, mutationAllowed = true, maxNameChars, onWebSave,
  playing = false, onPlay, onDownload, expectedVersion, conflict, renderHistory, renderSale, owned = true,
}: BeatObjectProps) {
  const isEdit = mode === "edit";
  const copy = Boolean(beat.copy);
  const edit = useBeatEdit({
    beat, editable: isEdit, review: Boolean(reviewInfo), mutationAllowed, maxNameChars, expectedVersion, conflict, onWebSave, onClose,
  });
  const { data, files, saving, progress, clash } = edit;
  const [cropping, setCropping] = useState<string | null>(null);
  // Edit (not the import review) has its own layout: a bigger cover, BPM · Key · Price on one line, a tight list of files.
  const editLayout = isEdit && !reviewInfo;

  const dirty = Boolean(renderHistory || renderSale) && edit.isDirty();
  const pickFile = (kind: Parameters<typeof edit.pickFile>[0]) => void edit.pickFile(kind);
  const sale = editLayout && owned && !copy && renderSale?.({ beat: edit.original, dirty, pending: files, onPickFile: pickFile });
  const footer = getReviewFooterState({
    mutationAllowed, saving, isBulk: false, bulkFieldCount: 0, bpmValid: validateBpm(data.bpm).valid, keyValid: validateMusicKey(data.key).valid,
    reviewCurrent: reviewInfo?.current, reviewTotal: reviewInfo?.total, pendingFileCount: Object.keys(files).length,
  });
  const saved = progress && Math.round((progress.uploadedBytes / Math.max(1, progress.totalBytes)) * 100);

  return (
    <>
      <ObjectLayer kind="beat" onClose={onClose} dismissable={!reviewInfo}>
        <GlassObject size="large" labelledBy="bgo-beat-title" tint={data.image_preview_base64 || data.image_base64 || null}
          onClose={reviewInfo ? undefined : onClose}>
          <div className="bgo-beat" data-beat-object={beat.id} data-mode={mode} data-review={reviewInfo ? "" : undefined}>
            <div className="bgo-beat-left">
              <BeatCover data={data} size={editLayout ? 380 : 300} fixed={copy} onError={edit.setError}
                onCrop={(image) => { setCropping(image); edit.setError(null); }}
                onRemove={() => edit.change({ image_base64: null, image_preview_base64: null, image_crop: null })}>
                {isEdit ? null : (
                  <div className="bgo-acts">
                    <Button variant="primary" icon={playing ? "pause" : "play"} disabled={!onPlay} onClick={() => onPlay?.(beat)}>
                      {playing ? "Pause" : "Play"}
                    </Button>
                    <Button float icon="download" label="Download" disabled={!onDownload} onClick={() => onDownload?.(beat)} />
                  </div>
                )}
              </BeatCover>
              {editLayout && !copy && renderHistory?.({ beat: edit.original, dirty })}
              {sale}
            </div>

            <div className="bgo-beat-right">
              {reviewInfo && <p className="bgo-kicker">
                {reviewHeaderLabel({ reviewCurrent: reviewInfo.current, reviewTotal: reviewInfo.total, isBulk: false, selectedBeatsCount: 0, isEdit })}
              </p>}
              {isEdit
                ? <EditFields edit={edit} tagSuggestions={tagSuggestions} price={editLayout ? owned && !copy && !sale : undefined} />
                : <ReadFields data={data} copy={beat.copy} />}
              {notice}
              {reviewInfo
                ? <ReviewFiles beatId={beat.id} fixed={!isEdit || copy} disabled={saving} onError={edit.setError} />
                : <EditFiles beat={data} pending={files} fixed={copy ? "copy" : isEdit ? null : "read"} stems={Boolean(sale)}
                  disabled={saving} onPick={pickFile} />}
              {edit.error && <p className="bgo-error" role="alert">{sanitizeUserVisibleText(edit.error)}</p>}
              {isEdit && (
                <div className="bgo-foot">
                  {reviewInfo && <>
                    <Button variant="bare" title="Skip only this beat" onClick={onSkipCurrent ?? onClose}>Skip beat</Button>
                    <Button variant="bare" title="Cancel the remaining import" onClick={onSkipAll ?? onClose}>Cancel import</Button>
                    <i />
                  </>}
                  <Button variant="primary" size={48} disabled={footer.disabled} onClick={edit.save}>
                    {saving && saved !== null ? `Saving ${saved}%…` : footer.label}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </GlassObject>
      </ObjectLayer>

      {clash && <EditConflictWindow beatName={edit.original.name} historyKept={conflict?.historyKept === true} {...clash} />}

      {cropping && <ImageCropModal imageSrc={cropping} onCancel={() => setCropping(null)} onConfirm={(image, crop) => {
        edit.change({ image_base64: image, image_preview_base64: image, image_crop: crop });
        setCropping(null);
      }} />}
    </>
  );
}
