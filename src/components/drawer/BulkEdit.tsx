// «Edit N beats»: tags to add or remove, stars and visibility for the whole selection (no BPM or key in bulk — owner's decision).
import { useCallback, useMemo, useState } from "react";
import { Button, GlassObject, List, Row, Segmented } from "../../design-system/components";
import { getReviewFooterState, reviewHeaderLabel } from "../../features/components/componentLogic";
import { normalizeTag, validateTag } from "../../lib/metadataValidation";
import { sanitizeUserVisibleText } from "../../lib/userVisibleError";
import type { Beat } from "../../types";
import { ObjectLayer } from "../ObjectLayer";
import { TagField } from "../TagField";
import { messageOf } from "../../lib/errorCode";
import { OFFLINE_SAVE, tagsToSave, useDrawerSave, type BeatPrivacy, type BulkChange, type WebDrawerSave } from "./drawerSave";
import { StarsInput } from "./StarsInput";

type TagsOp = NonNullable<BulkChange["tagsOp"]>["op"];
const TAGS_OPS: readonly { value: TagsOp; label: string }[] = [{ value: "add", label: "Add" }, { value: "remove", label: "Remove" }];
const TAGS_OP_TITLE: Record<TagsOp, string> = { add: "Add tags", remove: "Remove tags" };
const KEEP = { value: "KEEP", label: "Keep" } as const;
const PRIVATE = { value: "PRIVATE", label: "Private" } as const;
const PUBLIC = { value: "PUBLIC", label: "Public" } as const;

/** The tags every selected beat has; null while only part of the selection is loaded, because the rest are not known. */
function sharedTags(beats: readonly Beat[], count: number): string[] | null {
  if (beats.length === 0 || beats.length < count) return null;
  const [first, ...rest] = beats.map((beat) => new Set(beat.tags.map(normalizeTag).filter(Boolean)));
  return [...first].filter((tag) => rest.every((tags) => tags.has(tag)));
}

export function BulkEdit({ beats, count, tagSuggestions, visibility, mutationAllowed, onWebSave, onClose }: {
  /** The selected beats that are loaded; `count` is the whole selection, which can be more. */
  beats: readonly Beat[]; count: number;
  tagSuggestions: string[]; /** Whether the server lets the visibility be changed. */ visibility: boolean;
  mutationAllowed: boolean; onWebSave: WebDrawerSave; onClose: () => void;
}) {
  const [tagsOp, setTagsOp] = useState<TagsOp>("add");
  const [tags, setTags] = useState<string[]>([]);
  const [tagText, setTagText] = useState("");
  const [rating, setRating] = useState<number | null>(null); // null: keep each beat's own rating
  const [privacy, setPrivacy] = useState<BeatPrivacy | "KEEP">("KEEP");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const common = useMemo(() => sharedTags(beats, count), [beats, count]);

  const canPublish = beats.length === count && !beats.some((beat) => beat.copy);
  const newPrivacy = visibility && privacy !== "KEEP" && (privacy !== "PUBLIC" || canPublish) ? privacy : undefined;
  const typedCounts = tagText.trim() !== "" && validateTag(tagText).valid;
  const footer = getReviewFooterState({
    mutationAllowed, saving, isBulk: true, bpmValid: true, keyValid: true, pendingFileCount: 0,
    bulkFieldCount: [tags.length > 0 || typedCounts, rating !== null, newPrivacy].filter(Boolean).length,
  });

  const save = useDrawerSave(async () => {
    if (!mutationAllowed) { setError(OFFLINE_SAVE); return; }
    const written = tagsToSave(tags, tagText);
    if (written.error !== undefined) { setError(written.error); return; }
    const change: BulkChange = {
      ...(written.tags.length > 0 && { tagsOp: { op: tagsOp, tags: written.tags } }),
      ...(rating !== null && { rating }),
      ...(newPrivacy && { privacy: newPrivacy }),
    };
    if (Object.keys(change).length === 0) return;
    setTags(written.tags);
    setTagText("");
    setSaving(true);
    setError(null);
    try {
      await onWebSave({ kind: "bulk", change });
      onClose();
    } catch (cause) { // not accepted: what was written stays here
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }, true);

  const changeTagsOp = useCallback((next: TagsOp) => { setTagsOp(next); setTags([]); setTagText(""); }, []);

  return (
    <ObjectLayer kind="meta" onClose={onClose}>
      <GlassObject size="small" labelledBy="bgo-meta-title" onClose={onClose}>
        <div className="bgo-meta">
          <h2 id="bgo-meta-title">{reviewHeaderLabel({ isBulk: true, selectedBeatsCount: count, isEdit: true })}</h2>
          <List>
            {visibility && <Row hover={false} title="Visibility" end={<Segmented size={36} label="Visibility"
              options={canPublish ? [KEEP, PRIVATE, PUBLIC] : [KEEP, PRIVATE]} value={newPrivacy ?? "KEEP"} onChange={setPrivacy} />} />}
            <Row hover={false} title="Rating" end={<>
              {rating === null ? <span className="bg-row-meta">Keep</span> : <Button variant="ghost" onClick={() => setRating(null)}>Keep</Button>}
              <StarsInput value={rating ?? 0} onChange={setRating} />
            </>} />
            <div className="bgo-meta-tags">
              <header>
                <span>{TAGS_OP_TITLE[tagsOp]}</span>
                <Segmented size={36} label="What to do with the tags" options={TAGS_OPS} value={tagsOp} onChange={changeTagsOp} />
              </header>
              {/* Removing suggests the tags every selected beat has, when the whole selection is known; otherwise the library's. */}
              <TagField autoFocus tags={tags} onChange={setTags} text={tagText} onText={setTagText}
                suggestions={tagsOp === "remove" && common ? common : tagSuggestions} />
            </div>
          </List>
          {error && <p className="bgo-error" role="alert">{sanitizeUserVisibleText(error)}</p>}
          <Button className="bgo-wide" variant="primary" size={48} disabled={footer.disabled} onClick={save}>{footer.label}</Button>
        </div>
      </GlassObject>
    </ObjectLayer>
  );
}
