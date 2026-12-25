// «Metadata»: the title, the description and the tags of the active beat's video, written by hand or from a preset.
import type { BeatMetadata } from "../publishPlan";
import { Menu } from "./publisherParts";
import { TagEditor, TokenEditor } from "./PublisherV3Controls";
import type { PublishPlan } from "./usePublishPlan";

export type VariableExamples = Parameters<typeof TokenEditor>[0]["examples"];
const EMPTY = "Empty preset";

export function MetadataStep({ plan, presets, examples, onSavePreset, onRenamePreset, onApplyToAll, onExpandDescription }: {
  plan: PublishPlan; presets: Readonly<Record<string, BeatMetadata>>; examples: VariableExamples;
  onSavePreset: () => void; onRenamePreset: () => void; onApplyToAll: () => void; onExpandDescription: () => void;
}) {
  const { active, current, patch } = plan;
  const usePreset = (name: string) => {
    if (name === EMPTY) patch({ title: "", description: "", tags: "", preset: "" });
    else if (presets[name]) patch(presets[name]);
  };
  const rename = current.preset && presets[current.preset] ? [{ label: `Rename “${current.preset}”…`, run: onRenamePreset }] : [];
  return <div className="pv3-metadata">
    <div className="pv3-preset-row">
      <Menu label="Select preset" value={current.preset || "Select preset"} options={[EMPTY, ...Object.keys(presets)]} onChange={usePreset}
        actions={[{ label: "Save as preset…", run: onSavePreset }, ...rename]} />
      <button type="button" onClick={onApplyToAll}>Apply to all</button>
    </div>
    <TokenEditor examples={examples} key={"title-" + active} label="Title" value={current.title} onChange={title => patch({ title })} />
    <TokenEditor examples={examples} key={"description-" + active} label="Description" value={current.description}
      onChange={description => patch({ description })} multiline expand={onExpandDescription} />
    <TagEditor key={"tags-" + active} value={current.tags} onChange={tags => patch({ tags })} />
  </div>;
}
