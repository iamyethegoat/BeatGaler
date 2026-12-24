// Ola 6 · Conflict B (owner's decision, 2026-12-19): when saving in Edit meets 409 VERSION_CONFLICT (someone else saved that beat
// first: the owner on another device, or a collaborator), a window of its own over Edit lists my unsaved changes and asks:
//  - «See current version»: Edit shows the beat as it is now and keeps nothing of mine;
//  - «Save mine»: my changes go again on top of the current version, with its version as If-Match. Never retried by itself, never merged
//    field by field with theirs: what I changed replaces what they changed, the rest stays theirs.
// The same window serves the owner's own beats and a collaborator's edit through a grant: whoever mounts Edit gives the port that reads
// the beat as it is now (EditConflictPort) and a save that throws `markEditConflict(error)` (lib/editConflict) on 409 VERSION_CONFLICT.
import type { Beat } from "../types";
import type { PlatformBeatEditFiles } from "../platform/contracts";
import { Button, GlassObject, List, Row } from "../design-system/components";
import { OverLayer } from "./ObjectLayer";

export interface EditConflictPort {
  /** The beat as it is now. `version`: what the next save must match. `savedBy`: whoever saved it, when known. */
  readCurrent(shown: Beat): Promise<{ beat: Beat; version: string; savedBy?: string | null }>;
  /** The version replaced by «Save mine» stays in the beat's history (the server keeps one). */
  historyKept?: boolean;
}

export interface EditChange { field: string; note: string }
const FILE_TITLES = { MASTER: "MP3", WAV: "WAV", STEMS: "Stems", PROJECT: "Project" } as const;
const or = (value: string) => value || "—";
const sameTags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((tag, i) => tag === b[i]);

/** What I changed in Edit and haven't saved: fields, cover and the files waiting on this device. */
export function editChanges(original: Beat, updated: Beat, files: PlatformBeatEditFiles): EditChange[] {
  const out: EditChange[] = [];
  const name = updated.name.trim();
  if (name !== original.name) out.push({ field: "Name", note: `${or(original.name)} → ${or(name)}` });
  if (updated.bpm !== original.bpm) out.push({ field: "BPM", note: `${or(original.bpm)} → ${or(updated.bpm)}` });
  if (updated.key !== original.key) out.push({ field: "Key", note: `${or(original.key)} → ${or(updated.key)}` });
  if (updated.rating !== original.rating) out.push({ field: "Rating", note: `${original.rating} → ${updated.rating} stars` });
  if (!sameTags(original.tags, updated.tags)) {
    const added = updated.tags.filter((tag) => !original.tags.includes(tag));
    const removed = original.tags.filter((tag) => !updated.tags.includes(tag));
    out.push({ field: "Tags", note: [added.length ? `${added.join(", ")} added` : "", removed.length ? `${removed.join(", ")} removed` : ""].filter(Boolean).join(" · ") || "New order" });
  }
  if ((updated.image_base64 ?? null) !== (original.image_base64 ?? null)) out.push({ field: "Cover", note: updated.image_base64 ? "New cover" : "Removed" });
  for (const kind of ["MASTER", "WAV", "STEMS", "PROJECT"] as const) {
    const file = files[kind];
    if (file) out.push({ field: FILE_TITLES[kind], note: `${file.name} · still on this device` });
  }
  return out;
}

/** My changes (original → updated) put on top of the beat as it is now; everything I didn't touch stays as they left it. */
export function reapplyEdits(original: Beat, updated: Beat, current: Beat): Beat {
  const next: Beat = { ...current };
  if (updated.name.trim() !== original.name) next.name = updated.name.trim();
  if (updated.bpm !== original.bpm) next.bpm = updated.bpm;
  if (updated.key !== original.key) next.key = updated.key;
  if (updated.rating !== original.rating) next.rating = updated.rating;
  if (updated.color !== original.color) next.color = updated.color;
  if (updated.color2 !== original.color2) next.color2 = updated.color2;
  if (!sameTags(original.tags, updated.tags)) next.tags = [...updated.tags];
  if ((updated.image_base64 ?? null) !== (original.image_base64 ?? null)) {
    next.image_base64 = updated.image_base64;
    next.image_preview_base64 = updated.image_preview_base64;
    next.image_crop = updated.image_crop;
  }
  return next;
}

export function EditConflictWindow({ beatName, savedBy, historyKept, changes, busy, onSeeCurrent, onSaveMine, onClose }: {
  beatName: string; savedBy: string | null; historyKept: boolean; changes: readonly EditChange[]; busy: boolean;
  onSeeCurrent: () => void; onSaveMine: () => void; onClose: () => void;
}) {
  return (
    <OverLayer onClose={busy ? () => {} : onClose}>
      <GlassObject size="small" title={`${savedBy || "Someone"} saved first`} onClose={busy ? undefined : onClose}>
        <p className="bgo-text"><b>{beatName}</b> changed while you were editing. Your changes are not saved yet, and nothing is lost.</p>
        <span className="bgo-label">Your changes</span>
        <List>{changes.map((change) => <Row key={change.field} hover={false} title={change.field} note={change.note} />)}</List>
        <div className="bgo-pair">
          <Button size={48} disabled={busy} onClick={onSeeCurrent}>See current version</Button>
          <Button variant="primary" size={48} disabled={busy} onClick={onSaveMine}>{busy ? "Saving…" : "Save mine"}</Button>
        </div>
        <p className="bgo-note">Saving yours replaces what {savedBy || "they"} changed.{historyKept && <><br />Their version stays in the history.</>}</p>
      </GlassObject>
    </OverLayer>
  );
}
