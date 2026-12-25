// The chosen beats at the side of the last three steps. In «Publish» they are in the order they go out, with their date, and can be dragged.
import { beatsOf } from "../../../lib/words";
import { dateLabel, SCHEDULE_STEP, tempo, timeLabel, type PublisherViewBeat } from "./publisherParts";
import { Icon } from "./PublisherV3Controls";
import type { PublishPlan } from "./usePublishPlan";
import type { ScheduleDrag } from "./useScheduleDrag";

export function BeatList({ beats, plan, sorting, step, choose }: {
  beats: readonly PublisherViewBeat[]; plan: PublishPlan; sorting: ScheduleDrag; step: number; choose: (i: number) => void;
}) {
  const { ids, jobs, active, images } = plan;
  const { view, drag } = sorting;
  const scheduling = step === SCHEDULE_STEP;
  const sortable = scheduling && ids.length > 1;
  return <aside className="pv3-beat-list" aria-label="Selected beats">
    <div className="pv3-list-heading">
      {beatsOf(ids.length)}
      {sortable && <small>Drag to reorder</small>}
    </div>
    <div className="pv3-list-scroll" data-single={ids.length === 1} data-sortable={sortable || undefined}
      data-dragging={drag ? true : undefined} ref={sorting.listRef}>
      {(scheduling ? view.ids : ids).map(i => {
        const job = scheduling ? view.jobs[i] : jobs[i];
        const moved = scheduling && drag && (job.date !== jobs[i].date || job.time !== jobs[i].time);
        const source = images[i] ? "Custom image" : beats[i].hasCover ? "Original artwork" : "Needs an image";
        return <button key={i} type="button" data-beat={i} data-dragging={drag?.id === i || undefined}
          aria-current={i === active ? "true" : undefined} className="pv3-beat-row"
          onClick={() => { if (!sorting.dropped()) choose(i); }} onPointerDown={e => sorting.rowDown(e, i)}
          onContextMenu={e => { if (sorting.pressing()) e.preventDefault(); }}>
          <img src={beats[i].cover} alt="" draggable={false} />
          <span>
            <strong>{beats[i].title}</strong>
            <small data-changed={moved || undefined}>
              {scheduling ? dateLabel(job.date) + " · " + timeLabel(job.time) : tempo(beats[i])}
            </small>
          </span>
          <span className="pv3-source-icon" data-custom={images[i] ? true : undefined} data-missing={plan.visual(i) === null || undefined}
            title={source} aria-label={source}>
            <Icon name="image" size={16} />
          </span>
        </button>;
      })}
    </div>
  </aside>;
}
