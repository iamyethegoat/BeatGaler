// What a beat says, on the right of the beat object: its fields open (Edit and review), or read as they are (a saved copy).
import { Chip, PriceField, Stars } from "../../design-system/components";
import { COMING_SOON, Soon } from "../../features/comingSoon";
import { userAvatar } from "../../features/social/userAvatar";
import { PurchasedLicense } from "../../features/store/orders/Purchased";
import { normalizeTag, validateBpm, validateMusicKey } from "../../lib/metadataValidation";
import { useTagColors } from "../../lib/tagColors";
import type { Beat } from "../../types";
import { TagField } from "../TagField";
import { StarsInput } from "./StarsInput";
import type { BeatEdit } from "./useBeatEdit";

const INERT = { inert: "" } as Record<string, string>;
const PRICE = <PriceField value={0} onChange={() => {}} />;

/** BPM or Key: what is written, tidied when leaving the field, with why it is not valid under it. */
function FactField({ label, value, check, decimal, onWrite, onTidy }: {
  label: string; value: string; check: ReturnType<typeof validateBpm>; decimal?: boolean; onWrite: (value: string) => void; onTidy: (value: string) => void;
}) {
  return (
    <label>
      <small>{label}</small>
      <span className="bg-field bgo-fact-field" data-invalid={check.valid ? undefined : ""}>
        <input value={value} inputMode={decimal ? "decimal" : undefined} aria-invalid={!check.valid}
          onChange={(event) => onWrite(event.target.value)} onBlur={() => { if (check.valid) onTidy(check.normalized); }} />
      </span>
      {check.valid === false && <em className="bgo-hint" data-tone="error">{check.reason}</em>}
    </label>
  );
}

export function EditFields({ edit, tagSuggestions, price }: {
  edit: BeatEdit; tagSuggestions: string[];
  /** Beside BPM and Key: true shows the price; false leaves them the whole line (a beat shared with me, a copy, or «For sale» in its
   *  place), so the grid's edges stay where they are. A review has no price at all. */ price?: boolean;
}) {
  const { data, change, setByHand } = edit;
  return <>
    <label className="bg-field bgo-name">
      <input id="bgo-beat-title" value={data.name} aria-label="Beat name" onChange={(event) => change({ name: event.target.value })} />
    </label>
    <StarsInput value={data.rating} onChange={(rating) => setByHand("rating", rating)} />
    <div className="bgo-facts" data-edit="" data-cols={price === false ? "2" : undefined}>
      <FactField label="BPM" decimal value={data.bpm} check={validateBpm(data.bpm)}
        onWrite={(bpm) => setByHand("bpm", bpm)} onTidy={(bpm) => change({ bpm })} />
      <FactField label="Key" value={data.key} check={validateMusicKey(data.key)}
        onWrite={(key) => setByHand("key", key)} onTidy={(key) => change({ key })} />
      {price && (
        <div className="bgo-fact-price">
          <small>Price</small>
          {COMING_SOON.prices ? <Soon><span className="bgo-off" {...INERT}>{PRICE}</span></Soon> : PRICE}
        </div>
      )}
    </div>
    <TagField tags={data.tags} onChange={edit.setTags} text={edit.tagText} onText={edit.setTagText} suggestions={tagSuggestions} />
  </>;
}

/** Where a saved copy came from. Until the detail says it, the line keeps its place. */
function CopySource({ copy }: { copy: NonNullable<Beat["copy"]> }) {
  const { source } = copy;
  return <div className="bgo-by">
    {source && <img src={userAvatar({ userId: source.userId, handle: source.handle, displayName: source.handle })} alt="" />}
    {source ? `Saved from ${source.handle.replace(/^@/, "")}` : source === null ? "Saved from a deleted account" : "Saved copy"}
  </div>;
}

/** `copy` comes from the beat as it was given, not from `data`: the detail that says who the author is arrives with the window open. */
export function ReadFields({ data, copy }: { data: Beat; copy: Beat["copy"] }) {
  const tagColors = useTagColors();
  return <>
    <h2 id="bgo-beat-title">{data.name}</h2>
    <Stars value={data.rating} />
    {copy && <CopySource copy={copy} />}
    {copy && <PurchasedLicense beatId={data.id} />}
    <div className="bgo-facts"><div><small>BPM</small><b>{data.bpm || "—"}</b></div><div><small>Key</small><b>{data.key || "—"}</b></div></div>
    <div className="bgo-chips">
      {data.tags.length ? data.tags.map((tag) => <Chip key={tag} color={tagColors[normalizeTag(tag)]}>{tag.toLowerCase()}</Chip>) : <small>No tags</small>}
    </div>
  </>;
}
