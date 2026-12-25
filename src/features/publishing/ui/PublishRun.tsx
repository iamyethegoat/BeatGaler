// «Publishing»: how each video is going, and what can be done when it ends or stops.
import { publishTiming, type BeatJob } from "../publishPlan";
import type { PublishQueueSnapshot } from "../publishQueue";
import { dateLabel, timeLabel, type PublisherViewBeat } from "./publisherParts";
import type { PublishPlan } from "./usePublishPlan";

function publishedText(job: BeatJob, now: Date): string {
  if (publishTiming(job, now) === "scheduled") return "Scheduled for " + dateLabel(job.date) + " · " + timeLabel(job.time);
  return job.visibility === "Public" ? "Published" : "Uploaded as " + job.visibility.toLowerCase();
}
function stageText(item: PublishQueueSnapshot["items"][number], job: BeatJob, now: Date) {
  switch (item.stage) {
    case "waiting": return "Waiting";
    case "generating": return "Generating video · " + item.progress + "%";
    case "uploading": return "Uploading · " + item.progress + "%";
    case "published": return publishedText(job, now);
    default: return item.error;
  }
}

export function PublishRun({ beats, plan, queue, now, planRefusal, problem, onCancel, onConnect, onRetry, onSeePlans, onHide, onDone }: {
  beats: readonly PublisherViewBeat[]; plan: PublishPlan; queue: PublishQueueSnapshot; now: Date;
  planRefusal: string | null; /** What stops publishing again. */ problem: string | null;
  onCancel: () => void; onConnect: () => void; onRetry: () => void; onSeePlans: () => void;
  /** Back to the plan. */ onHide: () => void; /** Everything is up: out of the Publisher. */ onDone: () => void;
}) {
  const connected = queue.channel !== null;
  const allPublished = queue.items.length > 0 && queue.items.every(item => item.stage === "published");
  const failure = planRefusal ?? queue.error;
  const actions = () => {
    if (queue.running) return <button type="button" onClick={onCancel}>Cancel</button>;
    if (allPublished) return <button type="button" className="pv3-primary" onClick={onDone}>Done</button>;
    if (planRefusal) return <>
      <button type="button" onClick={onHide}>Close</button>
      <button type="button" className="pv3-primary" onClick={() => { onHide(); onSeePlans(); }}>See plans</button>
    </>;
    return <>
      {!connected && (
        <button type="button" disabled={queue.connecting} onClick={onConnect}>
          {queue.remembered ? "Reconnect YouTube" : "Connect YouTube"}
        </button>
      )}
      <button type="button" className="pv3-primary" disabled={!connected || problem !== null} onClick={onRetry}>Try again</button>
    </>;
  };
  return <>
    <div className="pv3-run-list">
      {queue.items.map(item => {
        const i = beats.findIndex(b => b.id === item.beatId);
        if (i < 0) return null;
        const working = item.stage === "generating" || item.stage === "uploading";
        return <div className="pv3-run-row" key={item.beatId} data-stage={item.stage}>
          <img src={plan.visual(i) ?? beats[i].cover} alt="" />
          <span>
            <strong>{beats[i].title}</strong>
            <small>{stageText(item, plan.jobs[i], now)}</small>
            {working && <span className="pv3-run-bar" aria-hidden="true"><span style={{ width: item.progress + "%" }} /></span>}
          </span>
          {item.url && <a href={item.url} target="_blank" rel="noreferrer">Open</a>}
        </div>;
      })}
    </div>
    {failure && <p className="pv3-run-error" role="alert">{failure}</p>}
    <div className="pv3-run-actions">{actions()}</div>
  </>;
}
