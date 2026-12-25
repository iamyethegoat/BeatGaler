// «Edit selection»: which of the beats brought from the Gallery are published.
import { useState } from "react";
import { tempo, type PublisherViewBeat } from "./publisherParts";
import { Icon } from "./PublisherV3Controls";
import type { PublishPlan } from "./usePublishPlan";

export function BeatPicker({ beats, plan, choose }: {
  beats: readonly PublisherViewBeat[]; plan: PublishPlan; choose: (i: number) => void;
}) {
  const { ids, setIds, active } = plan;
  const [search, setSearch] = useState("");
  const toggle = (i: number) => {
    const next = ids.includes(i) ? ids.filter(x => x !== i) : [...ids, i];
    setIds(next);
    if (!next.includes(active) && next.length) choose(next[0]);
  };
  const found = beats.map((beat, i) => ({ beat, i })).filter(({ beat }) => beat.title.toLowerCase().includes(search.toLowerCase()));
  return <div className="pv3-picker">
    <div className="pv3-picker-toolbar">
      <input aria-label="Search beats" placeholder="Search beats…" value={search} onChange={e => setSearch(e.target.value)} />
      <button type="button" onClick={() => setIds(beats.map((_, i) => i))}>Select all</button>
      <button type="button" onClick={() => setIds([])}>Clear</button>
    </div>
    <div className="pv3-picker-grid">
      {found.map(({ beat, i }) => (
        <button type="button" key={beat.id} className="pv3-pick-beat" aria-pressed={ids.includes(i)} onClick={() => toggle(i)}>
          <img src={beat.cover} alt="" />
          <span>{beat.title}<small>{tempo(beat)}</small></span>
          {ids.includes(i) && <Icon name="check" size={16} />}
        </button>
      ))}
    </div>
  </div>;
}
