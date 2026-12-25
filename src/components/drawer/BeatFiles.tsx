// The files of a beat, one row each: the ones it has and the ones waiting on this device (Edit), or the ones an import brings (review).
import { useState, type ReactNode } from "react";
import { Button, List, Row } from "../../design-system/components";
import { platform } from "../../platform";
import type { PlatformBeatEditFiles, PlatformBeatEditSlotKind, PlatformImportSlotKind } from "../../platform/contracts";
import type { Beat } from "../../types";
import { messageOf } from "../../lib/errorCode";

const EDIT_SLOTS = [
  // `present`: the file is there but Galer Cloud didn't give its name; what it is, in the Download window's words.
  { kind: "MASTER", asset: "master", title: "MP3", present: "Master audio" },
  { kind: "WAV", asset: "wav", title: "WAV", present: "Original high-quality audio" },
  { kind: "STEMS", asset: "stems", title: "Stems", present: "Stems archive" },
  { kind: "PROJECT", asset: "project", title: "Project", present: "Project archive" },
] as const;
const REVIEW_SLOTS = [{ kind: "MASTER", title: "MP3" }, { kind: "WAV", title: "WAV" }, { kind: "PROJECT", title: "Project" }] as const;

/** Edit's files, and the ones a saved copy came with (`fixed`: they can't be changed, and only what it has is listed). */
export function EditFiles({ beat, pending, fixed, stems, disabled, onPick }: {
  beat: Beat; pending: PlatformBeatEditFiles; fixed: "copy" | "read" | null;
  /** Lists the stems even if there are none: the store's bigger licenses sell them. */ stems: boolean;
  disabled: boolean; onPick: (kind: PlatformBeatEditSlotKind) => void;
}) {
  return (
    <div className="bgo-files">
      <List>
        {EDIT_SLOTS.map(({ kind, asset, title, present }) => {
          const waiting = pending[kind];
          const current = beat.assets?.[asset];
          if (!current && (fixed === "copy" || (kind === "STEMS" && !stems))) return null;
          const saved = current?.filename || (current ? present : "Not added");
          const note = waiting ? <span className="bgo-pending">Pending: {waiting.name}</span> : saved;
          return <Row key={kind} hover={false} title={title} note={note}
            end={fixed ? undefined : (
              <Button variant="ghost" disabled={disabled} onClick={() => onPick(kind)}>{current || waiting ? "Replace" : "Add"}</Button>
            )} />;
        })}
      </List>
    </div>
  );
}

/** The review of an import: its files are kept by the importer until the beat is saved. */
export function ReviewFiles({ beatId, fixed, disabled, onError }: { beatId: string; fixed: boolean; disabled: boolean; onError: (text: string) => void }) {
  const [, setPicked] = useState(0); // the importer keeps the files; this draws them again after choosing one
  const files = platform.importer.slotFilesForBeat(beatId);
  const pick = async (kind: PlatformImportSlotKind) => {
    try {
      if (await platform.importer.pickSlotFile(beatId, kind)) setPicked((count) => count + 1);
    } catch (cause) {
      onError(messageOf(cause));
    }
  };
  const missing = (kind: PlatformImportSlotKind): ReactNode => {
    if (kind !== "MASTER") return "Optional";
    // A WAV brings its own MP3: while it is being made nothing is missing.
    if (files.WAV && !platform.importer.preparationFailure(beatId)) return "Making the MP3…";
    return <span className="bgo-pending" data-tone="error">Required MP3</span>;
  };
  return <>
    <List>
      {REVIEW_SLOTS.map(({ kind, title }) => {
        const name = files[kind]?.name;
        return <Row key={kind} hover={false} title={title} note={name || missing(kind)} end={fixed ? undefined : name
          ? <Button variant="ghost" disabled={disabled} onClick={() => void pick(kind)}>Replace</Button>
          : <Button size={36} icon="plus" disabled={disabled} onClick={() => void pick(kind)}>Add file</Button>} />;
      })}
    </List>
    <p className="bgo-note">Each file is stored as one Cloud file. Nothing is uploaded until you save.</p>
  </>;
}
