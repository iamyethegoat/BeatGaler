// The BPM and key of a beat being added, one or a whole folder: what its file or its name says and, for what is still missing, what the
// audio says. Nothing doubtful is written: that field stays empty.
import { validateBpm, validateMusicKey } from "../../lib/metadataValidation";
import { readFilenameHints } from "../analysis/filenameHints";
import { suggestBeatFacts } from "../analysis/suggestBeatFacts";
import type { CatalogMutations } from "../library/catalog/catalogMutations";

export interface Facts { bpm: string; key: string }

const first = (check: typeof validateBpm, ...values: string[]) => { for (const value of values) { const r = check(value); if (r.valid && r.normalized) return r.normalized; } return ""; };

/** What someone already wrote: the file's own tags, then its name, then the BPM of its project. */
export function writtenFacts(name: string, tags: Facts = { bpm: "", key: "" }, projectBpm = ""): Facts {
  const hints = readFilenameHints(name);
  return { bpm: first(validateBpm, tags.bpm, hints.bpm, projectBpm), key: first(validateMusicKey, tags.key, hints.key) };
}

/** Only what `known` lacks and the audio says for sure. */
export async function heardFacts(file: Blob, known: Facts, signal?: AbortSignal, listen = suggestBeatFacts): Promise<Facts> {
  if (known.bpm && known.key) return { bpm: "", key: "" };
  const { bpm, key } = await listen({ file, fileName: "", tags: { bpm: known.bpm, key: known.key }, signal });
  const sure = (fact: typeof bpm) => fact?.source === "audio" && !fact.review ? fact.value : "";
  return { bpm: sure(bpm), key: sure(key) };
}

/** The same beat with what was heard, only where it still has nothing. */
export const withHeard = <T extends Facts>(beat: T, heard: Facts): T => ({ ...beat, bpm: beat.bpm || heard.bpm, key: beat.key || heard.key });

/** What was heard only fills what is still empty; a beat the owner changed meanwhile is left as it is. */
export async function fillDetails({ getBeat, patchBeat }: Pick<CatalogMutations, "getBeat" | "patchBeat">, beatId: string, found: Facts): Promise<void> {
  if (!found.bpm && !found.key) return;
  const beat = await getBeat(beatId);
  if (beat.state !== "ACTIVE") return;
  const patch = { ...(found.bpm && !beat.bpm && { bpm: found.bpm }), ...(found.key && !beat.key && { key: found.key }) };
  if (Object.keys(patch).length) await patchBeat({ beatId, expectedVersion: beat.version, patch });
}
