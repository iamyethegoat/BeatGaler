// «Publish»: the channel, who sees the active beat's video, when it goes out and every how many days the rest follow, beside the calendar.
import { beatsOf } from "../../../lib/words";
import { useRef, useState } from "react";
import { zoneLabel } from "../publishPlan";
import type { PublishQueueSnapshot } from "../publishQueue";
import type { PublisherViewBeat } from "./publisherParts";
import { DateParts, FloatingMenu, Icon, TimeParts, WheelPart } from "./PublisherV3Controls";
import { ReleaseCalendar } from "./ReleaseCalendar";
import type { PublishPlan } from "./usePublishPlan";
import type { ScheduleDrag } from "./useScheduleDrag";

const VISIBILITIES = ["Public", "Unlisted", "Private"] as const;
const DAYS = Array.from({ length: 365 }, (_, i) => String(i + 1));

function Channel({ queue, onConnect, onDisconnect }: { queue: PublishQueueSnapshot; onConnect: () => void; onDisconnect: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const connected = queue.channel !== null;
  // While none is connected, the channel of the last visit is the one offered.
  const shown = queue.channel ?? queue.remembered;
  const offer = queue.connecting ? "Connecting…" : queue.remembered ? "Reconnect " + queue.remembered.name : "Add channel";
  return <div className="pv3-input-label">
    Channel
    <button ref={button} className="pv3-channel" type="button" disabled={queue.connecting} aria-expanded={connected ? menu : undefined}
      onClick={() => { if (connected) setMenu(open => !open); else onConnect(); }}>
      <span className="pv3-channel-avatar">
        {shown?.avatarUrl ? <img src={shown.avatarUrl} alt="" referrerPolicy="no-referrer" />
          : shown ? <span aria-hidden="true">{shown.name.slice(0, 1).toUpperCase()}</span> : <Icon name="plus" size={16} />}
      </span>
      <span>{queue.channel?.name ?? offer}</span>
    </button>
    {menu && button.current && (
      <FloatingMenu anchor={button.current} close={() => setMenu(false)} label="Channel">
        <button type="button" className="is-action" onClick={() => { setMenu(false); onDisconnect(); }}>Disconnect</button>
      </FloatingMenu>
    )}
  </div>;
}

export function ScheduleStep({ beats, plan, view, today, queue, onConnect, onDisconnect, choose, onExpandCalendar }: {
  beats: readonly PublisherViewBeat[]; plan: PublishPlan; view: ScheduleDrag["view"]; today: string; queue: PublishQueueSnapshot;
  onConnect: () => void; onDisconnect: () => void; choose: (i: number) => void; onExpandCalendar: () => void;
}) {
  const { ids, active, current, interval, moveTo } = plan;
  const job = view.jobs[active];
  return <div className="pv3-publish-grid">
    <div className="pv3-schedule-controls">
      <Channel queue={queue} onConnect={onConnect} onDisconnect={onDisconnect} />
      <div className="pv3-input-label">
        Visibility
        <div className="pv3-segment pv3-visibility" role="group" aria-label="Visibility">
          <span aria-hidden="true" className="pv3-visibility-indicator"
            style={{ transform: `translateX(${VISIBILITIES.indexOf(current.visibility) * 100}%)` }} />
          {VISIBILITIES.map(v => (
            <button type="button" key={v} aria-pressed={current.visibility === v} onClick={() => plan.patch({ visibility: v })}>{v}</button>
          ))}
        </div>
      </div>
      <div className="pv3-when">
        <div className="pv3-input-label">
          Publish date
          <DateParts value={job.date} onChange={date => moveTo({ date })} />
        </div>
        <div className="pv3-input-label">
          <span>Time <small>· {zoneLabel(job)}</small></span>
          <TimeParts value={job.time} onChange={time => moveTo({ time })} />
        </div>
      </div>
      <div className="pv3-input-label pv3-scope-all">
        <span>Interval <small>· all {beatsOf(ids.length)}</small></span>
        <div className="pv3-interval-mode" role="group" aria-label="Interval mode">
          <span className="pv3-interval-indicator" aria-hidden="true" style={{ transform: `translateX(${interval === null ? 0 : 100}%)` }} />
          <button type="button" aria-pressed={interval === null} onClick={plan.useOwnDates}>Custom</button>
          <div className="pv3-interval-every" data-on={interval !== null || undefined}>
            {interval === null ? <button type="button" onClick={plan.repeatAgain}>Set interval</button> : <>
              <span>Every</span>
              <WheelPart label="Interval days" value={String(interval)} options={DAYS} onChange={plan.repeatEvery} wrap={false} />
              <span className="pv3-interval-unit">{interval === 1 ? "day" : "days"}</span>
            </>}
          </div>
        </div>
      </div>
    </div>
    <div className="pv3-calendar-area">
      <ReleaseCalendar beats={beats} ids={view.ids} jobs={view.jobs} active={active} today={today} assign={date => moveTo({ date })} select={choose} />
      <div className="pv3-calendar-foot">
        <span className="pv3-calendar-hint">Click moves the active beat · Right-click selects</span>
        <button type="button" className="pv3-ghost pv3-expand-calendar" onClick={onExpandCalendar}>
          Expand calendar
          <Icon name="expand" size={16} />
        </button>
      </div>
    </div>
  </div>;
}
